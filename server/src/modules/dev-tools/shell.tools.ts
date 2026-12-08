import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { rootLogger, type Logger } from '../../core/logger.js';
import { createProcessReaper, killProcessTree } from '../../core/process.util.js';
import {
  errorResult,
  formatZodError,
  sliceUtf8Bytes,
  sliceUtf8BytesFromEnd,
  stripAnsi,
  textResult,
  truncateHeadTailUtf8,
  type DevToolsRuntime,
  type RegisteredTool,
} from './tool.util.js';
import { assertInWorkspace } from './workspace.guard.js';

export const DEFAULT_JOB_GC_TTL_MS = 30 * 60 * 1000;
export const MAX_EXEC_START_WAIT_SEC = 25;
export const MAX_EXEC_POLL_WAIT_SEC = 5;

const BUFFER_HEAD_LIMIT = 16 * 1024;
const BUFFER_TAIL_LIMIT = 64 * 1024;

export type ShellJobStatus = 'running' | 'completed' | 'failed' | 'killed';

export interface ShellJobSnapshot {
  jobId: string;
  pid: number;
  command: string;
  cwd: string;
  status: ShellJobStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number;
  output: string;
}

class BoundedOutputBuffer {
  private head = '';
  private tail = '';
  private omittedBytes = 0;
  private totalBytes = 0;
  private overflowed = false;

  append(chunk: string): void {
    if (!chunk) return;
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    this.totalBytes += chunkBytes;

    if (!this.overflowed) {
      const combined = this.head + chunk;
      if (Buffer.byteLength(combined, 'utf8') <= BUFFER_HEAD_LIMIT + BUFFER_TAIL_LIMIT) {
        this.head = combined;
        return;
      }
      this.overflowed = true;
      this.head = sliceUtf8Bytes(combined, BUFFER_HEAD_LIMIT);
      const remainder = combined.slice(this.head.length);
      this.tail = sliceUtf8BytesFromEnd(remainder, BUFFER_TAIL_LIMIT);
      const keptBytes = Buffer.byteLength(this.head, 'utf8') + Buffer.byteLength(this.tail, 'utf8');
      this.omittedBytes = Math.max(0, this.totalBytes - keptBytes);
      return;
    }

    const nextTailCombined = this.tail + chunk;
    const nextTail = sliceUtf8BytesFromEnd(nextTailCombined, BUFFER_TAIL_LIMIT);
    const dropped =
      Buffer.byteLength(nextTailCombined, 'utf8') - Buffer.byteLength(nextTail, 'utf8');
    this.tail = nextTail;
    this.omittedBytes += Math.max(0, dropped);
  }

  readFormatted(): string {
    const raw = this.overflowed
      ? `${this.head}\n...[omitted ${this.omittedBytes} bytes during capture]...\n${this.tail}`
      : this.head;
    const cleaned = stripAnsi(raw);
    return truncateHeadTailUtf8(cleaned, 8 * 1024, 24 * 1024);
  }
}

interface InternalShellJob {
  jobId: string;
  pid: number;
  command: string;
  cwd: string;
  status: ShellJobStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt: number | null;
  killRequested: boolean;
  child: ChildProcess;
  outputBuffer: BoundedOutputBuffer;
  donePromise: Promise<void>;
  gcTimer?: NodeJS.Timeout;
}

export interface ShellJobManagerOptions {
  gcTtlMs?: number;
  now?: () => number;
  logger?: Logger;
}

export class ShellJobManager {
  private readonly jobs = new Map<string, InternalShellJob>();
  private reaper: ReturnType<typeof createProcessReaper> | undefined;
  private readonly gcTtlMs: number;
  private readonly now: () => number;
  private readonly logger: Logger;
  private disposed = false;

  constructor(options: ShellJobManagerOptions = {}) {
    this.gcTtlMs = options.gcTtlMs ?? DEFAULT_JOB_GC_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? rootLogger.child('shell');
  }

  private ensureReaper(): ReturnType<typeof createProcessReaper> {
    if (!this.reaper) {
      this.reaper = createProcessReaper();
    }
    return this.reaper;
  }

  start(command: string, cwd: string): ShellJobSnapshot & { donePromise: Promise<void> } {
    if (this.disposed) {
      throw new Error('ShellJobManager has been disposed');
    }

    const jobId = `job_${crypto.randomBytes(6).toString('hex')}`;
    const startedAt = this.now();
    const isWin = process.platform === 'win32';
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: !isWin,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const pid = child.pid ?? -1;
    if (pid > 0) {
      this.ensureReaper().track(pid);
    }

    const outputBuffer = new BoundedOutputBuffer();
    child.stdout?.on('data', (chunk: Buffer) => {
      outputBuffer.append(chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      outputBuffer.append(chunk.toString('utf8'));
    });

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const job: InternalShellJob = {
      jobId,
      pid,
      command,
      cwd,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt,
      endedAt: null,
      killRequested: false,
      child,
      outputBuffer,
      donePromise,
    };

    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (job.endedAt !== null) return;
      job.endedAt = this.now();
      job.exitCode = exitCode;
      job.signal = signal;
      if (job.killRequested) {
        job.status = 'killed';
      } else if (exitCode === 0) {
        job.status = 'completed';
      } else {
        job.status = 'failed';
      }
      if (pid > 0) {
        this.reaper?.untrack(pid);
      }
      this.scheduleGc(job);
      resolveDone();
    };

    child.once('error', (error) => {
      outputBuffer.append(`\n[spawn error] ${error.message}\n`);
      finalize(-1, null);
    });

    child.once('close', (code, signal) => {
      finalize(code, signal);
    });

    this.jobs.set(jobId, job);
    return {
      ...this.toSnapshot(job),
      donePromise,
    };
  }

  async waitForCompletion(jobId: string, waitMs: number): Promise<ShellJobSnapshot | undefined> {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;

    if (job.status === 'running' && waitMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        job.donePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }

    return this.toSnapshot(job);
  }

  getSnapshot(jobId: string): ShellJobSnapshot | undefined {
    const job = this.jobs.get(jobId);
    return job ? this.toSnapshot(job) : undefined;
  }

  async kill(
    jobId: string,
  ): Promise<{
    found: boolean;
    alreadyFinished?: boolean;
    ok?: boolean;
    method?: string;
    detail?: string;
    snapshot?: ShellJobSnapshot;
  }> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return { found: false };
    }

    if (job.status !== 'running') {
      return {
        found: true,
        alreadyFinished: true,
        ok: true,
        method: 'none',
        snapshot: this.toSnapshot(job),
      };
    }

    job.killRequested = true;
    const result = await killProcessTree(job.pid);

    if (job.pid > 0) {
      this.reaper?.untrack(job.pid);
    }

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      job.donePromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3_000);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (job.endedAt === null) {
      job.endedAt = this.now();
      job.status = 'killed';
      this.scheduleGc(job);
    } else {
      job.status = 'killed';
    }

    return {
      found: true,
      alreadyFinished: false,
      ok: result.ok,
      method: result.method,
      ...(result.detail ? { detail: result.detail } : {}),
      snapshot: this.toSnapshot(job),
    };
  }

  listJobIds(): string[] {
    return [...this.jobs.keys()];
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    for (const job of this.jobs.values()) {
      if (job.gcTimer) {
        clearTimeout(job.gcTimer);
        job.gcTimer = undefined;
      }
      if (job.status === 'running') {
        job.killRequested = true;
      }
    }

    if (this.reaper) {
      await this.reaper.killAll();
      this.reaper.dispose();
      this.reaper = undefined;
    }
    this.jobs.clear();
  }

  private scheduleGc(job: InternalShellJob): void {
    if (job.gcTimer || this.disposed) return;
    job.gcTimer = setTimeout(() => {
      this.jobs.delete(job.jobId);
      this.logger.debug('garbage-collected finished shell job', { jobId: job.jobId });
    }, this.gcTtlMs);
    job.gcTimer.unref?.();
  }

  private toSnapshot(job: InternalShellJob): ShellJobSnapshot {
    const end = job.endedAt ?? this.now();
    return {
      jobId: job.jobId,
      pid: job.pid,
      command: job.command,
      cwd: job.cwd,
      status: job.status,
      exitCode: job.exitCode,
      signal: job.signal,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      durationMs: Math.max(0, end - job.startedAt),
      output: job.outputBuffer.readFormatted(),
    };
  }
}

function formatJobSnapshot(snapshot: ShellJobSnapshot): string {
  const lines = [
    `jobId: ${snapshot.jobId}`,
    `pid: ${snapshot.pid}`,
    `status: ${snapshot.status}`,
    `exitCode: ${snapshot.exitCode === null ? 'null' : String(snapshot.exitCode)}`,
    `durationMs: ${snapshot.durationMs}`,
    `cwd: ${snapshot.cwd}`,
    '--- output ---',
    snapshot.output || '(no output)',
  ];
  return lines.join('\n');
}

function findMatchedBlockedPattern(
  command: string,
  patterns: readonly string[],
): string | undefined {
  for (const pattern of patterns) {
    if (!pattern) continue;
    try {
      const regex = new RegExp(pattern, 'i');
      if (regex.test(command)) {
        return pattern;
      }
    } catch {
      /* ignore malformed regex pattern */
    }
  }
  return undefined;
}

/* -------------------------------------------------------------------------- */
/* Schemas                                                                    */
/* -------------------------------------------------------------------------- */

const execStartSchema = z.object({
  command: z.string().trim().min(1),
  cwd: z.string().min(1),
  waitSec: z.number().min(0).max(60).default(15),
});

const execPollSchema = z.object({
  jobId: z.string().trim().min(1),
  waitSec: z.number().min(0).max(30).default(5),
});

const execKillSchema = z.object({
  jobId: z.string().trim().min(1),
});

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

export function createShellTools(
  runtime: DevToolsRuntime,
  providedJobManager?: ShellJobManager,
): { tools: RegisteredTool[]; jobManager: ShellJobManager } {
  const jobManager = providedJobManager ?? new ShellJobManager({ logger: runtime.logger });

  const execStartTool: RegisteredTool = {
    name: 'exec_start',
    description:
      'Execute a shell command inside a workspace directory. Checks blockedCommandPatterns, waits up to min(waitSec, 25) seconds for synchronous completion, and transitions longer commands to background with a jobId.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        waitSec: { type: 'number', minimum: 0, maximum: 60, default: 15 },
      },
      required: ['command', 'cwd'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Execute Command',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    handler: async (args) => {
      const parsed = execStartSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { command, cwd, waitSec } = parsed.data;
      const config = runtime.getConfig();

      const blockedPattern = findMatchedBlockedPattern(command, config.blockedCommandPatterns);
      if (blockedPattern) {
        return errorResult(
          `Blocked command: matched forbidden pattern "${blockedPattern}" in blockedCommandPatterns`,
        );
      }

      let realCwd: string;
      try {
        realCwd = assertInWorkspace(cwd, config.workspaceRoots, {
          extraBlockedDirs: runtime.extraBlockedDirs,
          homeDir: runtime.homeDir,
          repoRoot: runtime.repoRoot,
          configPath: runtime.env.configPath,
          dataDir: runtime.env.dataDir,
        });
        if (!fs.statSync(realCwd).isDirectory()) {
          return errorResult(`cwd is not a directory: ${cwd}`);
        }
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }

      const cappedWaitSec = Math.min(Math.max(waitSec, 0), MAX_EXEC_START_WAIT_SEC);
      const started = jobManager.start(command, realCwd);
      const snapshot =
        (await jobManager.waitForCompletion(started.jobId, Math.round(cappedWaitSec * 1000))) ??
        started;

      return textResult(formatJobSnapshot(snapshot));
    },
  };

  const execPollTool: RegisteredTool = {
    name: 'exec_poll',
    description:
      'Poll a running or finished shell job (waiting up to min(waitSec, 5) seconds), stripping ANSI colors and keeping head 8KB + tail 24KB.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        waitSec: { type: 'number', minimum: 0, maximum: 30, default: 5 },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Poll Command Job',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = execPollSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const { jobId, waitSec } = parsed.data;
      const cappedWaitSec = Math.min(Math.max(waitSec, 0), MAX_EXEC_POLL_WAIT_SEC);
      const snapshot = await jobManager.waitForCompletion(jobId, Math.round(cappedWaitSec * 1000));
      if (!snapshot) {
        return errorResult(`Unknown or expired jobId: ${jobId}`);
      }

      return textResult(formatJobSnapshot(snapshot));
    },
  };

  const execKillTool: RegisteredTool = {
    name: 'exec_kill',
    description:
      'Terminate a background shell job and its entire process tree (taskkill /T /F on Windows).',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Kill Command Job',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    handler: async (args) => {
      const parsed = execKillSchema.safeParse(args);
      if (!parsed.success) return errorResult(formatZodError(parsed.error));

      const res = await jobManager.kill(parsed.data.jobId);
      if (!res.found || !res.snapshot) {
        return errorResult(`Unknown or expired jobId: ${parsed.data.jobId}`);
      }

      if (res.alreadyFinished) {
        return textResult(
          `Job ${res.snapshot.jobId} (pid ${res.snapshot.pid}) had already finished with status=${res.snapshot.status}.\n\n${formatJobSnapshot(res.snapshot)}`,
        );
      }

      const header = `Killed job ${res.snapshot.jobId} (pid ${res.snapshot.pid}, ok=${String(res.ok)}, method=${res.method}${res.detail ? `, detail=${res.detail}` : ''})`;
      return textResult(`${header}\n\n${formatJobSnapshot(res.snapshot)}`);
    },
  };

  return {
    tools: [execStartTool, execPollTool, execKillTool],
    jobManager,
  };
}

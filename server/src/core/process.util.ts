import { spawn, spawnSync } from 'node:child_process';
import { rootLogger } from './logger.js';

export type Platform = NodeJS.Platform | string;

/**
 * Cross-platform process-tree termination.
 *
 * On Windows `child.kill()` only kills the direct child, leaving grand-children
 * (npm -> node -> vitest, shell wrappers, MCP stdio servers) alive as zombies.
 * `taskkill /T` walks the tree instead, so it is mandatory on win32.
 */
export async function killProcessTree(
  pid: number,
  options: { platform?: Platform; signal?: NodeJS.Signals; graceMs?: number } = {},
): Promise<{ ok: boolean; method: 'taskkill' | 'sigkill' | 'none'; detail?: string }> {
  const platform = options.platform ?? process.platform;
  const logger = rootLogger.child('process');

  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, method: 'none', detail: `invalid pid: ${String(pid)}` };
  }

  if (platform === 'win32') {
    return new Promise((resolve) => {
      const child = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }, options.graceMs ?? 15_000);
      timer.unref?.();

      child.once('error', (error) => {
        clearTimeout(timer);
        logger.warn('taskkill spawn failed', { pid, error: error.message });
        resolve({ ok: false, method: 'taskkill', detail: error.message });
      });

      child.once('close', (code) => {
        clearTimeout(timer);
        // taskkill exits 128 when the process already terminated — treat as success.
        const ok = code === 0 || code === 128;
        const detail = (stderr.trim() || stdout.trim() || undefined)?.slice(0, 500);
        if (!ok) logger.warn('taskkill returned non-zero exit', { pid, code, detail });
        resolve({ ok, method: 'taskkill', ...(detail ? { detail } : {}) });
      });
    });
  }

  // POSIX: kill the whole process group when possible, then fall back to the pid.
  const signal = options.signal ?? 'SIGKILL';
  try {
    process.kill(-pid, signal);
    return { ok: true, method: 'sigkill' };
  } catch (groupError) {
    try {
      process.kill(pid, signal);
      return { ok: true, method: 'sigkill', detail: groupError instanceof Error ? groupError.message : undefined };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/ESRCH/.test(message)) return { ok: true, method: 'sigkill', detail: 'process already exited' };
      logger.warn('process kill failed', { pid, error: message });
      return { ok: false, method: 'sigkill', detail: message };
    }
  }
}

/** Returns true when the pid is alive (Windows-safe, no signal delivered). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Registers a shutdown hook that kills every tracked child tree once the host
 * process exits — required so `npm run dev` never leaves MCP servers running.
 *
 * All reapers share a single `process` 'exit' listener: spawning one reaper per
 * pool/shell service must not trip Node's MaxListeners warning.
 */
const activeReapers = new Set<() => void>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const onExit of [...activeReapers]) {
      try {
        onExit();
      } catch {
        /* best effort during process exit */
      }
    }
  });
}

export function createProcessReaper(): {
  track(pid: number): void;
  untrack(pid: number): void;
  list(): number[];
  killAll(): Promise<void>;
  dispose(): void;
} {
  const pids = new Set<number>();
  const logger = rootLogger.child('reaper');

  const killAll = async (): Promise<void> => {
    const snapshot = [...pids];
    pids.clear();
    await Promise.all(
      snapshot.map(async (pid) => {
        const result = await killProcessTree(pid);
        if (!result.ok) logger.debug('reaper could not kill pid', { pid, detail: result.detail });
      }),
    );
  };

  const onExit = (): void => {
    for (const pid of pids) {
      if (!isProcessAlive(pid)) continue;
      try {
        if (process.platform === 'win32') {
          // Async spawn is impossible during 'exit'; the sync variant is required.
          spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            process.kill(pid, 'SIGKILL');
          }
        }
      } catch {
        /* best effort */
      }
    }
    pids.clear();
  };

  activeReapers.add(onExit);
  installExitHook();

  return {
    track: (pid: number) => {
      if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    },
    untrack: (pid: number) => {
      pids.delete(pid);
    },
    list: () => [...pids],
    killAll,
    dispose: () => {
      activeReapers.delete(onExit);
      pids.clear();
    },
  };
}
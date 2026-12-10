/**
 * Runtime management of the bundled `frpc` executables.
 *
 * The Hub ships one `frpc` per supported `<platform>-<arch>` target, but the
 * binaries are NOT committed to Git (~13 MB each). Instead the console checks
 * which target the host needs, offers a download button when it is missing, and
 * installs it straight into `server/vendor/frpc/<target>/`.
 *
 * Two deliberate choices, both learned from a real antivirus interference:
 *   1. Downloads land in `<DATA_DIR>/frpc-download/` — inside the project, easy
 *      to whitelist — instead of the OS temp directory, which AV scanners purge
 *      aggressively and silently mid-extraction.
 *   2. Every installed binary is smoke-tested with `frpc -v`. A signature match
 *      is not enough: an AV-truncated file keeps the right magic bytes but
 *      cannot execute.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

import type { HubEnv } from '../../core/env.js';
import { redactText, type Logger } from '../../core/logger.js';
import { BUNDLED_FRPC_ROOT, bundledFrpcPath, bundledTargetDir, findBundledFrpc } from './frpc.config.js';

/** Node platform → frp release OS token. */
const PLATFORM_TOKENS: Record<string, string> = {
  win32: 'windows',
  linux: 'linux',
  darwin: 'darwin',
  freebsd: 'freebsd',
};

/** Node arch → frp release arch token. */
const ARCH_TOKENS: Record<string, string> = {
  x64: 'amd64',
  arm64: 'arm64',
  arm: 'arm',
  ia32: '386',
};

/** Every target the Hub is willing to fetch, in display order. */
export const SUPPORTED_TARGETS: ReadonlyArray<{ platform: string; arch: string }> = [
  { platform: 'win32', arch: 'x64' },
  { platform: 'win32', arch: 'arm64' },
  { platform: 'linux', arch: 'x64' },
  { platform: 'linux', arch: 'arm64' },
  { platform: 'darwin', arch: 'arm64' },
  { platform: 'darwin', arch: 'x64' },
];

/** frp release that the bundled builds track. */
export const BUNDLED_FRPC_VERSION = '0.61.1';

const FRP_REPO = 'fatedier/frp';
const DOWNLOAD_TIMEOUT_MS = 180_000;

export interface BundledTargetStatus {
  platform: string;
  arch: string;
  /** `<platform>-<arch>`, matches the vendor directory name. */
  target: string;
  /** True when this target can run on the current host. */
  isCurrent: boolean;
  installed: boolean;
  binaryPath: string;
  sizeBytes: number | null;
  /** Version reported by `frpc -v`, or null when not installed/unreadable. */
  version: string | null;
}

export interface BundledSummary {
  current: { platform: string; arch: string; target: string; installed: boolean };
  version: string;
  vendorRoot: string;
  /** Where in-flight downloads are unpacked (inside the project, AV-friendly). */
  downloadDir: string;
  targets: BundledTargetStatus[];
}

export interface DownloadResult {
  ok: boolean;
  target: string;
  message: string;
  version: string | null;
  binaryPath: string | null;
  /** Set when the failure smells like an antivirus interception. */
  antivirusSuspect: boolean;
}

async function probeVersion(binaryPath: string, timeoutMs = 8_000): Promise<string | null> {
  return new Promise((resolve) => {
    // A non-executable / truncated file can make spawn() fail synchronously on
    // Windows ("spawn UNKNOWN"), so both the call and the callback are guarded.
    let settled = false;
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      execFile(binaryPath, ['-v'], { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
        if (error) {
          done(null);
          return;
        }
        const text = `${stdout ?? ''}${stderr ?? ''}`;
        done(/(\d+\.\d+\.\d+)/.exec(text)?.[1] ?? null);
      });
    } catch {
      done(null);
    }
  });
}

function runTar(args: string[], cwd: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile('tar', args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const output = `${stdout ?? ''}${stderr ?? ''}`.trim();
      resolve({ ok: !error, output: output || (error ? error.message : '') });
    });
  });
}

/** True when a message looks like an AV/sandbox block rather than a network error. */
function looksLikeAntivirus(text: string): boolean {
  return /virus|threat|quarantin|blocked by|access is denied|operation did not complete|could not be completed|解压|无法打开|Failed to open|Permission denied|EPERM|EBUSY/i.test(
    text,
  );
}

export class FrpcVendorService {
  private readonly env: HubEnv;
  private readonly logger: Logger;
  private readonly vendorRoot: string;
  private readonly downloadRoot: string;
  private inflight = new Map<string, Promise<DownloadResult>>();

  constructor(options: { env: HubEnv; logger?: Logger; vendorRoot?: string; downloadRoot?: string }) {
    this.env = options.env;
    this.logger = options.logger ?? ({ info() {}, warn() {}, error() {} } as unknown as Logger);
    this.vendorRoot = options.vendorRoot ?? BUNDLED_FRPC_ROOT;
    this.downloadRoot = options.downloadRoot ?? path.join(this.env.dataDir, 'frpc-download');
  }

  /** Absolute install path for a target (whether or not it exists). */
  private targetBinaryPath(platform: string, arch: string): string {
    if (this.vendorRoot === BUNDLED_FRPC_ROOT) return bundledFrpcPath(platform, arch);
    const name = platform === 'win32' ? 'frpc.exe' : 'frpc';
    return path.join(this.vendorRoot, bundledTargetDir(platform, arch), name);
  }

  /** Lists every supported target with its install state. */
  async summarize(): Promise<BundledSummary> {
    const currentPlatform = process.platform;
    const currentArch = process.arch;
    const currentTarget = bundledTargetDir(currentPlatform, currentArch);

    const targets: BundledTargetStatus[] = [];
    for (const { platform, arch } of SUPPORTED_TARGETS) {
      const binaryPath = this.targetBinaryPath(platform, arch);
      const installed = fs.existsSync(binaryPath);
      let sizeBytes: number | null = null;
      let version: string | null = null;
      if (installed) {
        try {
          sizeBytes = fs.statSync(binaryPath).size;
        } catch {
          sizeBytes = null;
        }
        // Only the current target is executable on this host; other platforms
        // cannot be probed without a matching kernel/loader.
        if (platform === currentPlatform && arch === currentArch) {
          version = await probeVersion(binaryPath);
        }
      }
      targets.push({
        platform,
        arch,
        target: bundledTargetDir(platform, arch),
        isCurrent: platform === currentPlatform && arch === currentArch,
        installed,
        binaryPath,
        sizeBytes,
        version,
      });
    }

    // Surface a target the host needs but that is not in SUPPORTED_TARGETS
    // (e.g. an exotic arch) so the console can explain the gap instead of
    // silently showing nothing.
    const known = SUPPORTED_TARGETS.some(
      (item) => item.platform === currentPlatform && item.arch === currentArch,
    );
    if (!known) {
      targets.unshift({
        platform: currentPlatform,
        arch: currentArch,
        target: currentTarget,
        isCurrent: true,
        installed: findBundledFrpc({ platform: currentPlatform, arch: currentArch }) !== undefined,
        binaryPath: this.targetBinaryPath(currentPlatform, currentArch),
        sizeBytes: null,
        version: null,
      });
    }

    return {
      current: {
        platform: currentPlatform,
        arch: currentArch,
        target: currentTarget,
        installed: targets.find((item) => item.isCurrent)?.installed ?? false,
      },
      version: BUNDLED_FRPC_VERSION,
      vendorRoot: this.vendorRoot,
      downloadDir: this.downloadRoot,
      targets,
    };
  }

  /** True when the host's own target is present and executable. */
  async currentTargetReady(): Promise<boolean> {
    const located = findBundledFrpc({
      platform: process.platform,
      arch: process.arch,
      ...(this.vendorRoot !== BUNDLED_FRPC_ROOT ? { vendorRoot: this.vendorRoot } : {}),
    });
    if (!located) return false;
    return (await probeVersion(located)) !== null;
  }

  /**
   * Downloads and installs one target.
   *
   * Concurrent calls for the same target share a single download so a
   * double-click cannot produce two half-written binaries.
   */
  async download(platform: string, arch: string): Promise<DownloadResult> {
    const target = bundledTargetDir(platform, arch);
    const existing = this.inflight.get(target);
    if (existing) return existing;

    const task = this.downloadInternal(platform, arch).finally(() => {
      this.inflight.delete(target);
    });
    this.inflight.set(target, task);
    return task;
  }

  private async downloadInternal(platform: string, arch: string): Promise<DownloadResult> {
    const target = bundledTargetDir(platform, arch);
    const osToken = PLATFORM_TOKENS[platform];
    const archToken = ARCH_TOKENS[arch];

    if (!osToken || !archToken) {
      return {
        ok: false,
        target,
        message: `不支持的平台组合：${platform}/${arch}`,
        version: null,
        binaryPath: null,
        antivirusSuspect: false,
      };
    }

    const extension = platform === 'win32' ? 'zip' : 'tar.gz';
    const assetName = `frp_${BUNDLED_FRPC_VERSION}_${osToken}_${archToken}.${extension}`;
    const url = `https://github.com/${FRP_REPO}/releases/download/v${BUNDLED_FRPC_VERSION}/${assetName}`;
    const workDir = path.join(this.downloadRoot, target);
    const archivePath = path.join(workDir, assetName);
    const destPath = this.targetBinaryPath(platform, arch);

    try {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.mkdirSync(workDir, { recursive: true });
    } catch (error) {
      return {
        ok: false,
        target,
        message: `无法创建下载目录 ${workDir}：${error instanceof Error ? error.message : String(error)}`,
        version: null,
        binaryPath: null,
        antivirusSuspect: looksLikeAntivirus(String(error)),
      };
    }

    this.logger.info('downloading bundled frpc', { target, url });

    // 1. Fetch the archive into the project (not the OS temp dir, which AV
    //    scanners purge aggressively).
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
      try {
        const res = await fetch(url, { redirect: 'follow', signal: controller.signal });
        if (!res.ok || !res.body) {
          return {
            ok: false,
            target,
            message: `下载失败：HTTP ${res.status} ${res.statusText}（${assetName}）`,
            version: null,
            binaryPath: null,
            antivirusSuspect: false,
          };
        }
        const buffer = Buffer.from(await res.arrayBuffer());
        fs.writeFileSync(archivePath, buffer);
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fs.rmSync(workDir, { recursive: true, force: true });
      return {
        ok: false,
        target,
        message: /abort/i.test(message)
          ? `下载超时（${DOWNLOAD_TIMEOUT_MS / 1000}s）：请检查网络或代理。`
          : `下载失败：${message}`,
        version: null,
        binaryPath: null,
        antivirusSuspect: looksLikeAntivirus(message),
      };
    }

    // 2. Extract — `tar` handles both .zip and .tar.gz on Win10+/macOS/Linux.
    const extracted = await runTar(['-xf', archivePath, '-C', workDir, '--strip-components=1'], workDir);
    if (!extracted.ok) {
      fs.rmSync(workDir, { recursive: true, force: true });
      const suspect = looksLikeAntivirus(extracted.output);
      return {
        ok: false,
        target,
        message: suspect
          ? `解压失败：文件可能已被杀毒软件隔离（${extracted.output.slice(0, 200)}）。请把 ${this.downloadRoot} 与 ${this.vendorRoot} 加入杀毒白名单后重试。`
          : `解压失败：${extracted.output.slice(0, 300)}`,
        version: null,
        binaryPath: null,
        antivirusSuspect: suspect,
      };
    }

    const extractedName = platform === 'win32' ? 'frpc.exe' : 'frpc';
    const extractedPath = path.join(workDir, extractedName);
    if (!fs.existsSync(extractedPath)) {
      fs.rmSync(workDir, { recursive: true, force: true });
      return {
        ok: false,
        target,
        message: `压缩包中没有找到 ${extractedName}，可能被安全软件移除。`,
        version: null,
        binaryPath: null,
        antivirusSuspect: true,
      };
    }

    // 3. Install.
    try {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(extractedPath, destPath);
      if (platform !== 'win32') fs.chmodSync(destPath, 0o755);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fs.rmSync(workDir, { recursive: true, force: true });
      return {
        ok: false,
        target,
        message: `写入 ${destPath} 失败：${message}`,
        version: null,
        binaryPath: null,
        antivirusSuspect: looksLikeAntivirus(message),
      };
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }

    // 4. Smoke-test. A truncated/quarantined copy keeps valid magic bytes but
    //    cannot execute, so running `-v` is the only trustworthy check.
    if (platform === process.platform && arch === process.arch) {
      const version = await probeVersion(destPath);
      if (version === null) {
        fs.rmSync(destPath, { force: true });
        return {
          ok: false,
          target,
          message:
            '下载完成但 frpc 无法执行 —— 极可能被杀毒软件拦截或截断。请把 vendor 目录加入白名单后重试。',
          version: null,
          binaryPath: null,
          antivirusSuspect: true,
        };
      }
      this.logger.info('bundled frpc installed', { target, version });
      return {
        ok: true,
        target,
        message: `已安装内置 frpc ${version}（${target}）`,
        version,
        binaryPath: destPath,
        antivirusSuspect: false,
      };
    }

    return {
      ok: true,
      target,
      message: `已安装 ${target}（跨平台构建，无法在当前系统上执行验证）`,
      version: null,
      binaryPath: destPath,
      antivirusSuspect: false,
    };
  }

  /** Removes an installed target (used to re-download a suspicious copy). */
  remove(platform: string, arch: string): { ok: boolean; message: string } {
    const destPath = this.targetBinaryPath(platform, arch);
    try {
      fs.rmSync(destPath, { force: true });
      return { ok: true, message: `已删除 ${bundledTargetDir(platform, arch)}` };
    } catch (error) {
      return {
        ok: false,
        message: redactText(error instanceof Error ? error.message : String(error)),
      };
    }
  }
}
#!/usr/bin/env node
/**
 * Downloads the `frpc` executable for a given platform/arch into
 * `server/vendor/frpc/<platform>-<arch>/` so the Hub can carry its own FRP
 * client instead of depending on a machine-wide installation.
 *
 * Only the `frpc` binary is extracted — `frps` and the docs are dropped, which
 * keeps each vendored target around 13 MB instead of the full release archive.
 *
 * Usage:
 *   node scripts/fetch-frpc.mjs                     # current platform/arch
 *   node scripts/fetch-frpc.mjs --platform linux --arch x64
 *   node scripts/fetch-frpc.mjs --all               # every common target
 *   node scripts/fetch-frpc.mjs --if-missing        # no-op when already vendored
 *   node scripts/fetch-frpc.mjs --version 0.61.1    # pin a release
 *
 * Exit codes: 0 on success (including a soft skip), 1 only with --strict.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR_ROOT = path.join(REPO_ROOT, 'server', 'vendor', 'frpc');
const FRP_REPO = 'fatedier/frp';
const DEFAULT_VERSION = '0.61.1';

/** Node platform → frp release OS token. */
const PLATFORM_MAP = {
  win32: 'windows',
  linux: 'linux',
  darwin: 'darwin',
  freebsd: 'freebsd',
};

/** Node arch → frp release arch token. */
const ARCH_MAP = {
  x64: 'amd64',
  arm64: 'arm64',
  arm: 'arm',
  ia32: '386',
};

const COMMON_TARGETS = [
  ['win32', 'x64'],
  ['win32', 'arm64'],
  ['linux', 'x64'],
  ['linux', 'arm64'],
  ['darwin', 'arm64'],
  ['darwin', 'x64'],
];

function parseArgs(argv) {
  const options = {
    platform: process.platform,
    arch: process.arch,
    version: DEFAULT_VERSION,
    all: false,
    ifMissing: false,
    strict: false,
    quiet: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--platform':
        options.platform = argv[++i];
        break;
      case '--arch':
        options.arch = argv[++i];
        break;
      case '--version':
        options.version = String(argv[++i] ?? '').replace(/^v/, '');
        break;
      case '--all':
        options.all = true;
        break;
      case '--if-missing':
        options.ifMissing = true;
        break;
      case '--strict':
        options.strict = true;
        break;
      case '--quiet':
        options.quiet = true;
        break;
      case '--force':
        options.force = true;
        break;
      default:
        if (arg.startsWith('-')) {
          log(options, `unknown flag: ${arg}`);
        }
    }
  }
  return options;
}

function log(options, message) {
  if (!options.quiet) process.stdout.write(`${message}\n`);
}

/** Target directory name, e.g. `win32-x64`. Matches the runtime lookup. */
export function vendorDirName(platform, arch) {
  return `${platform}-${arch}`;
}

/** Absolute path of the vendored executable for a target. */
export function vendoredBinaryPath(platform, arch) {
  const name = platform === 'win32' ? 'frpc.exe' : 'frpc';
  return path.join(VENDOR_ROOT, vendorDirName(platform, arch), name);
}

function releaseAssetName(platform, arch, version) {
  const osToken = PLATFORM_MAP[platform];
  const archToken = ARCH_MAP[arch];
  if (!osToken) throw new Error(`unsupported platform: ${platform}`);
  if (!archToken) throw new Error(`unsupported arch: ${arch}`);
  const ext = platform === 'win32' ? 'zip' : 'tar.gz';
  return {
    osToken,
    archToken,
    file: `frp_${version}_${osToken}_${archToken}.${ext}`,
    ext,
  };
}

function download(url, destination) {
  return fetch(url, { redirect: 'follow' }).then(async (res) => {
    if (!res.ok || !res.body) {
      throw new Error(`GET ${url} -> ${res.status} ${res.statusText}`);
    }
    await pipeline(res.body, fs.createWriteStream(destination));
  });
}

/** Runs a command and resolves with its raw stdout+stderr. */
function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { output: `${stdout ?? ''}${stderr ?? ''}` }));
        return;
      }
      resolve(`${stdout ?? ''}${stderr ?? ''}`);
    });
  });
}

/**
 * Extracts the `frpc` binary out of a release archive.
 *
 * `tar` handles both `.tar.gz` and `.zip` and ships with Windows 10 1803+,
 * macOS and every mainstream Linux — so no extra npm dependency is needed.
 */
async function extractFrpc(archive, extractDir, platform) {
  fs.mkdirSync(extractDir, { recursive: true });
  // --strip-components=1 drops the `frp_0.x.y_os_arch/` prefix.
  await run('tar', ['-xf', archive, '-C', extractDir, '--strip-components=1'], REPO_ROOT);
  const name = platform === 'win32' ? 'frpc.exe' : 'frpc';
  const candidate = path.join(extractDir, name);
  if (!fs.existsSync(candidate)) {
    throw new Error(`archive did not contain ${name}`);
  }
  return candidate;
}

async function fetchTarget(target, options) {
  const [platform, arch] = target;
  const dest = vendoredBinaryPath(platform, arch);

  if (fs.existsSync(dest) && !options.force) {
    if (options.ifMissing) {
      log(options, `[skip] ${vendorDirName(platform, arch)} already vendored`);
      return { target, status: 'skipped' };
    }
    log(options, `[skip] ${vendorDirName(platform, arch)} already vendored (use --force to redownload)`);
    return { target, status: 'skipped' };
  }

  const asset = releaseAssetName(platform, arch, options.version);
  const url = `https://github.com/${FRP_REPO}/releases/download/v${options.version}/${asset.file}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-frpc-'));
  const archive = path.join(tmpDir, asset.file);

  try {
    log(options, `[get ] ${vendorDirName(platform, arch)} <- ${asset.file}`);
    await download(url, archive);
    const extracted = await extractFrpc(archive, tmpDir, platform);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(extracted, dest);
    if (platform !== 'win32') fs.chmodSync(dest, 0o755);
    log(options, `[ok  ] ${path.relative(REPO_ROOT, dest)}`);
    return { target, status: 'fetched', binaryPath: dest };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const targets = options.all
    ? COMMON_TARGETS
    : [[options.platform, options.arch]];

  log(options, `frpc vendor: v${options.version} -> ${targets.map(([p, a]) => vendorDirName(p, a)).join(', ')}`);

  const results = [];
  for (const target of targets) {
    try {
      results.push(await fetchTarget(target, options));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[fail] ${vendorDirName(...target)}: ${message}\n`);
      results.push({ target, status: 'failed', error: message });
    }
  }

  const failed = results.filter((item) => item.status === 'failed');
  if (failed.length > 0) {
    process.stderr.write(
      `\n${failed.length}/${results.length} target(s) failed. ` +
        'Offline? Copy an frpc binary into server/vendor/frpc/<platform>-<arch>/ manually, ' +
        'or set FRPC_BIN in .env.\n',
    );
    if (options.strict) process.exitCode = 1;
  }
}

// Only run when invoked directly (the paths above are importable for tests).
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`frpc vendor failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
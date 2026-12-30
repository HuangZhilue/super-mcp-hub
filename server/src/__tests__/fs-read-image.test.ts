import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDefaultConfig } from '../core/config.store.js';
import { parseEnv } from '../core/env.js';
import { createLogger } from '../core/logger.js';
import { createFileTools } from '../modules/dev-tools/file.tools.js';
import {
  DEFAULT_IMAGE_TARGET_BYTES,
  MAX_BASE64_TEXT_TARGET_BYTES,
} from '../modules/dev-tools/image.util.js';
import {
  MAX_TEXT_OUTPUT_BYTES,
  type DevToolsRuntime,
  type RegisteredTool,
} from '../modules/dev-tools/tool.util.js';

// Valid 1x1 transparent PNG
const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const silentLogger = createLogger({ level: 'error', sink: () => {} });

function detectPythonWithPillow(): string | undefined {
  const candidates = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['-c', 'import PIL; from PIL import Image'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      return bin;
    } catch {
      /* try next */
    }
  }
  return undefined;
}

const PYTHON_BIN = detectPythonWithPillow();

function getTool(tools: RegisteredTool[], name: string): RegisteredTool {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`Tool not found: ${name}`);
  return found;
}

function inspectImageViaPython(
  pythonBin: string,
  base64Data: string,
): { width: number; height: number; r: number; g: number; b: number } {
  const script = [
    'import base64, io, json, sys',
    'from PIL import Image',
    'im = Image.open(io.BytesIO(base64.b64decode(sys.stdin.read()))).convert("RGB")',
    'cx, cy = im.width // 2, im.height // 2',
    'r, g, b = im.getpixel((cx, cy))',
    'print(json.dumps({"width": im.width, "height": im.height, "r": r, "g": g, "b": b}))',
  ].join('\n');
  const raw = execFileSync(pythonBin, ['-c', script], {
    input: base64Data,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  return JSON.parse(raw.trim()) as { width: number; height: number; r: number; g: number; b: number };
}

describe('fs_read_image tool', () => {
  let rootDir: string;
  let outsideDir: string;
  let smallPngPath: string;
  let noisyJpgPath: string;
  let gridPngPath: string;
  let outsidePngPath: string;
  let runtime: DevToolsRuntime;
  let fsReadImage: RegisteredTool;

  beforeAll(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-img-ws-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-img-out-'));

    smallPngPath = path.join(rootDir, 'tiny.png');
    fs.writeFileSync(smallPngPath, Buffer.from(ONE_BY_ONE_PNG_BASE64, 'base64'));

    outsidePngPath = path.join(outsideDir, 'secret.png');
    fs.writeFileSync(outsidePngPath, Buffer.from(ONE_BY_ONE_PNG_BASE64, 'base64'));

    noisyJpgPath = path.join(rootDir, 'noisy.jpg');
    gridPngPath = path.join(rootDir, 'grid2x2.png');

    if (PYTHON_BIN) {
      // Generate a high-entropy 1200x900 noisy JPEG (> 200KB) and a 2x2 colored quadrant PNG (400x200)
      const genScript = [
        'import os, sys',
        'from PIL import Image, ImageDraw',
        'noisy_path, grid_path = sys.argv[1], sys.argv[2]',
        'raw = os.urandom(1200 * 900 * 3)',
        'im_noise = Image.frombytes("RGB", (1200, 900), raw)',
        'im_noise.save(noisy_path, format="JPEG", quality=92)',
        'im_grid = Image.new("RGB", (400, 200))',
        'draw = ImageDraw.Draw(im_grid)',
        'draw.rectangle([0, 0, 199, 99], fill=(230, 20, 20))',      // cell 1: Red
        'draw.rectangle([200, 0, 399, 99], fill=(20, 210, 20))',    // cell 2: Green
        'draw.rectangle([0, 100, 199, 199], fill=(20, 40, 230))',   // cell 3: Blue
        'draw.rectangle([200, 100, 399, 199], fill=(230, 220, 20))', // cell 4: Yellow
        'im_grid.save(grid_path, format="PNG")',
      ].join('\n');
      execFileSync(PYTHON_BIN, ['-c', genScript, noisyJpgPath, gridPngPath], {
        windowsHide: true,
        timeout: 15000,
      });
    }

    const env = parseEnv({
      NODE_ENV: 'test',
      HUB_PUBLIC_URL: 'https://mcp.example.com',
      GATEWAY_PORT: '3333',
      ADMIN_PORT: '3334',
      OAUTH_CLIENT_ID: 'static-gemini-client',
      OAUTH_CLIENT_SECRET: 'static-gemini-secret-xyz',
      HUB_MASTER_PASSWORD: 'master-password-0123456789',
      DATA_DIR: path.join(rootDir, 'data'),
      CONFIG_PATH: path.join(rootDir, 'config', 'hub.config.json'),
      LOG_LEVEL: 'error',
    });
    const config = createDefaultConfig();
    config.workspaceRoots = [rootDir];

    runtime = {
      getConfig: () => config,
      env,
      logger: silentLogger,
    };
    fsReadImage = getTool(createFileTools(runtime), 'fs_read_image');
  });

  afterAll(() => {
    for (const dir of [rootDir, outsideDir]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort on Windows */
      }
    }
  });

  it('declares readOnlyHint=true so hub_invoke_readonly can invoke it', () => {
    expect(fsReadImage.annotations?.readOnlyHint).toBe(true);
  });

  it('blocks image paths outside workspaceRoots', async () => {
    const res = await fsReadImage.handler({ filePath: outsidePngPath }, {});
    expect(res.isError).toBe(true);
    const first = res.content[0];
    expect(first?.type).toBe('text');
    if (first?.type === 'text') {
      expect(first.text).toMatch(/Access denied/i);
    }
  });

  it('validates mutually exclusive grid/cropRatio, bounds, and base64_text targetMaxBytes cap', async () => {
    const bothCrop = await fsReadImage.handler(
      {
        filePath: smallPngPath,
        grid: { cols: 2, rows: 2, index: 1 },
        cropRatio: { x: 0, y: 0, w: 0.5, h: 0.5 },
      },
      {},
    );
    expect(bothCrop.isError).toBe(true);

    const outOfBoundsIndex = await fsReadImage.handler(
      {
        filePath: smallPngPath,
        grid: { cols: 2, rows: 2, index: 5 },
      },
      {},
    );
    expect(outOfBoundsIndex.isError).toBe(true);

    const outOfBoundsRatio = await fsReadImage.handler(
      {
        filePath: smallPngPath,
        cropRatio: { x: 0.8, y: 0, w: 0.5, h: 0.5 },
      },
      {},
    );
    expect(outOfBoundsRatio.isError).toBe(true);

    const tooLargeTextTarget = await fsReadImage.handler(
      {
        filePath: smallPngPath,
        mode: 'base64_text',
        targetMaxBytes: MAX_BASE64_TEXT_TARGET_BYTES + 1,
      },
      {},
    );
    expect(tooLargeTextTarget.isError).toBe(true);
  });

  it('falls back to raw passthrough when Python/Pillow is unavailable and file fits targetMaxBytes', async () => {
    const fallbackTool = getTool(
      createFileTools(runtime, { pythonBinary: 'definitely-nonexistent-python-bin-xyz' }),
      'fs_read_image',
    );
    const res = await fallbackTool.handler({ filePath: smallPngPath, mode: 'both' }, {});
    expect(res.isError).toBeUndefined();
    expect(res.content).toHaveLength(2);

    const textBlock = res.content[0];
    const imgBlock = res.content[1];
    expect(textBlock?.type).toBe('text');
    expect(imgBlock?.type).toBe('image');
    if (textBlock?.type === 'text') {
      expect(textBlock.text).toContain('processor=passthrough');
      expect(textBlock.text).toContain('data:image/png;base64,');
    }
    if (imgBlock?.type === 'image') {
      expect(imgBlock.mimeType).toBe('image/png');
      expect(imgBlock.data).toBe(ONE_BY_ONE_PNG_BASE64);
    }

    // Cropping without Pillow should return a clear error
    const cropFail = await fallbackTool.handler(
      {
        filePath: smallPngPath,
        grid: { cols: 2, rows: 2, index: 1 },
      },
      {},
    );
    expect(cropFail.isError).toBe(true);
  });

  it.skipIf(!PYTHON_BIN)(
    'adaptively compresses a large high-entropy image to fit <= targetMaxBytes and <= 32KB text',
    async () => {
      const origSize = fs.statSync(noisyJpgPath).size;
      expect(origSize).toBeGreaterThan(100_000);

      const res = await fsReadImage.handler(
        {
          filePath: noisyJpgPath,
          mode: 'both',
        },
        {},
      );
      expect(res.isError).toBeUndefined();
      expect(res.content).toHaveLength(2);

      const textBlock = res.content[0];
      const imgBlock = res.content[1];
      expect(textBlock?.type).toBe('text');
      expect(imgBlock?.type).toBe('image');

      if (textBlock?.type === 'text' && imgBlock?.type === 'image') {
        expect(Buffer.byteLength(textBlock.text, 'utf8')).toBeLessThanOrEqual(MAX_TEXT_OUTPUT_BYTES);
        expect(textBlock.text).toContain('processor=pillow');
        expect(textBlock.text).toContain(`data:image/jpeg;base64,${imgBlock.data}`);

        const decodedBytes = Buffer.from(imgBlock.data, 'base64').length;
        expect(decodedBytes).toBeLessThanOrEqual(DEFAULT_IMAGE_TARGET_BYTES);
      }
    },
  );

  it.skipIf(!PYTHON_BIN)('supports base64_text and mcp_image output modes', async () => {
    const textOnly = await fsReadImage.handler(
      {
        filePath: gridPngPath,
        mode: 'base64_text',
      },
      {},
    );
    expect(textOnly.isError).toBeUndefined();
    expect(textOnly.content).toHaveLength(1);
    expect(textOnly.content[0]?.type).toBe('text');
    if (textOnly.content[0]?.type === 'text') {
      expect(textOnly.content[0].text).toContain('data:image/jpeg;base64,');
    }

    const imageOnly = await fsReadImage.handler(
      {
        filePath: gridPngPath,
        mode: 'mcp_image',
        targetMaxBytes: 50_000,
      },
      {},
    );
    expect(imageOnly.isError).toBeUndefined();
    expect(imageOnly.content).toHaveLength(2);
    expect(imageOnly.content[0]?.type).toBe('text');
    expect(imageOnly.content[1]?.type).toBe('image');
    if (imageOnly.content[0]?.type === 'text') {
      expect(imageOnly.content[0].text).not.toContain('data:image/');
    }
  });

  it.skipIf(!PYTHON_BIN)('crops exact storyboard grid cell and normalized cropRatio region', async () => {
    // Cell 3 (bottom-left) in 2x2 grid = Blue (20, 40, 230), 200x100
    const gridRes = await fsReadImage.handler(
      {
        filePath: gridPngPath,
        mode: 'mcp_image',
        format: 'png',
        grid: { cols: 2, rows: 2, index: 3 },
      },
      {},
    );
    expect(gridRes.isError).toBeUndefined();
    const gridImg = gridRes.content[1];
    expect(gridImg?.type).toBe('image');
    if (gridImg?.type === 'image') {
      const info = inspectImageViaPython(PYTHON_BIN!, gridImg.data);
      expect(info.width).toBe(200);
      expect(info.height).toBe(100);
      expect(info.b).toBeGreaterThan(200);
      expect(info.r).toBeLessThan(60);
    }

    // Top-right quadrant via cropRatio = Green (20, 210, 20), 200x100
    const ratioRes = await fsReadImage.handler(
      {
        filePath: gridPngPath,
        mode: 'mcp_image',
        format: 'png',
        cropRatio: { x: 0.5, y: 0, w: 0.5, h: 0.5 },
      },
      {},
    );
    expect(ratioRes.isError).toBeUndefined();
    const ratioImg = ratioRes.content[1];
    expect(ratioImg?.type).toBe('image');
    if (ratioImg?.type === 'image') {
      const info = inspectImageViaPython(PYTHON_BIN!, ratioImg.data);
      expect(info.width).toBe(200);
      expect(info.height).toBe(100);
      expect(info.g).toBeGreaterThan(180);
      expect(info.r).toBeLessThan(60);
    }
  });
});

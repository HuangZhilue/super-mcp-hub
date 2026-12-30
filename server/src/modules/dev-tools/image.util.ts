import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_RAW_IMAGE_BYTES = 20 * 1024 * 1024;
export const DEFAULT_IMAGE_MAX_WIDTH = 960;
export const DEFAULT_IMAGE_QUALITY = 78;
export const DEFAULT_IMAGE_TARGET_BYTES = 22_000;
export const MAX_BASE64_TEXT_TARGET_BYTES = 23_000;

export const SUPPORTED_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
};

export interface ImageGridCrop {
  cols: number;
  rows: number;
  index: number;
}

export interface ImageCropRatio {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ProcessImageOptions {
  maxWidth: number;
  quality: number;
  format: 'jpeg' | 'webp' | 'png';
  targetMaxBytes: number;
  grid?: ImageGridCrop;
  cropRatio?: ImageCropRatio;
  pythonBinary?: string;
}

export interface ProcessedImageResult {
  buffer: Buffer;
  base64: string;
  mimeType: string;
  originalBytes: number;
  outputBytes: number;
  originalWidth?: number;
  originalHeight?: number;
  outputWidth?: number;
  outputHeight?: number;
  qualityUsed?: number;
  cropped: boolean;
  processor: 'pillow' | 'passthrough';
}

const PYTHON_IMAGE_SCRIPT = [
  'import base64, io, json, sys',
  'from PIL import Image, ImageOps',
  'cfg = json.loads(sys.argv[1])',
  'im = Image.open(cfg["filePath"])',
  'im = ImageOps.exif_transpose(im)',
  'orig_w, orig_h = im.size',
  'cropped = False',
  'if cfg.get("grid"):',
  '    g = cfg["grid"]',
  '    cols, rows, idx = int(g["cols"]), int(g["rows"]), int(g["index"]) - 1',
  '    r, c = divmod(idx, cols)',
  '    cw, ch = orig_w / cols, orig_h / rows',
  '    x0 = int(round(c * cw))',
  '    y0 = int(round(r * ch))',
  '    x1 = max(x0 + 1, int(round((c + 1) * cw)))',
  '    y1 = max(y0 + 1, int(round((r + 1) * ch)))',
  '    im = im.crop((x0, y0, x1, y1))',
  '    cropped = True',
  'elif cfg.get("cropRatio"):',
  '    cr = cfg["cropRatio"]',
  '    x0 = max(0, min(orig_w - 1, int(round(cr["x"] * orig_w))))',
  '    y0 = max(0, min(orig_h - 1, int(round(cr["y"] * orig_h))))',
  '    x1 = max(x0 + 1, min(orig_w, int(round((cr["x"] + cr["w"]) * orig_w))))',
  '    y1 = max(y0 + 1, min(orig_h, int(round((cr["y"] + cr["h"]) * orig_h))))',
  '    im = im.crop((x0, y0, x1, y1))',
  '    cropped = True',
  'resampling = getattr(Image, "Resampling", Image).LANCZOS',
  'max_w = int(cfg["maxWidth"])',
  'if im.width > max_w:',
  '    new_h = max(1, int(round(im.height * (max_w / im.width))))',
  '    im = im.resize((max_w, new_h), resampling)',
  'fmt = cfg["format"].upper()',
  'if fmt == "JPEG":',
  '    if im.mode in ("RGBA", "LA", "P"):',
  '        bg = Image.new("RGB", im.size, (255, 255, 255))',
  '        alpha_im = im.convert("RGBA")',
  '        bg.paste(alpha_im, mask=alpha_im.split()[3])',
  '        im = bg',
  '    elif im.mode != "RGB":',
  '        im = im.convert("RGB")',
  'elif fmt == "WEBP" and im.mode not in ("RGB", "RGBA"):',
  '    im = im.convert("RGBA" if "A" in im.mode else "RGB")',
  'target_bytes = int(cfg["targetMaxBytes"])',
  'q = int(cfg["quality"])',
  'work = im',
  'out = b""',
  'q_used = q',
  'for _ in range(12):',
  '    buf = io.BytesIO()',
  '    if fmt == "JPEG":',
  '        work.save(buf, format="JPEG", quality=q, optimize=True)',
  '    elif fmt == "WEBP":',
  '        work.save(buf, format="WEBP", quality=q, method=4)',
  '    else:',
  '        work.save(buf, format="PNG", optimize=True)',
  '    out = buf.getvalue()',
  '    q_used = q',
  '    if len(out) <= target_bytes:',
  '        break',
  '    if fmt in ("JPEG", "WEBP") and q > 52:',
  '        q = max(48, q - 10)',
  '    elif work.width > 320:',
  '        nw = max(320, int(round(work.width * 0.82)))',
  '        nh = max(1, int(round(work.height * (nw / work.width))))',
  '        work = work.resize((nw, nh), resampling)',
  '    elif fmt in ("JPEG", "WEBP") and q > 36:',
  '        q = max(35, q - 8)',
  '    elif work.width > 180:',
  '        nw = max(180, int(round(work.width * 0.82)))',
  '        nh = max(1, int(round(work.height * (nw / work.width))))',
  '        work = work.resize((nw, nh), resampling)',
  '    else:',
  '        break',
  'mime = "image/jpeg" if fmt == "JPEG" else ("image/webp" if fmt == "WEBP" else "image/png")',
  'print(json.dumps({',
  '    "ok": True,',
  '    "mimeType": mime,',
  '    "originalWidth": orig_w,',
  '    "originalHeight": orig_h,',
  '    "outputWidth": work.width,',
  '    "outputHeight": work.height,',
  '    "qualityUsed": q_used if fmt in ("JPEG", "WEBP") else None,',
  '    "cropped": cropped,',
  '    "base64": base64.b64encode(out).decode("ascii"),',
  '}))',
].join('\n');

interface PillowJsonOutput {
  ok: boolean;
  mimeType: string;
  originalWidth: number;
  originalHeight: number;
  outputWidth: number;
  outputHeight: number;
  qualityUsed: number | null;
  cropped: boolean;
  base64: string;
}

function runPythonPillow(
  pythonBinary: string,
  payload: Record<string, unknown>,
): Promise<PillowJsonOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      pythonBinary,
      ['-c', PYTHON_IMAGE_SCRIPT, JSON.stringify(payload)],
      {
        windowsHide: true,
        timeout: 15_000,
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const errObj = error as NodeJS.ErrnoException;
          const detail = stderr?.trim() || errObj.message;
          reject(new Error(`Pillow image processor failed (${pythonBinary}): ${detail}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as PillowJsonOutput;
          if (!parsed || parsed.ok !== true || typeof parsed.base64 !== 'string') {
            reject(new Error('Pillow image processor returned unexpected payload'));
            return;
          }
          resolve(parsed);
        } catch (parseErr) {
          reject(
            new Error(
              `Failed to parse Pillow processor output: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
            ),
          );
        }
      },
    );
  });
}

async function tryRunPillow(
  payload: Record<string, unknown>,
  preferredBinary?: string,
): Promise<PillowJsonOutput> {
  const candidates = preferredBinary
    ? [preferredBinary]
    : process.platform === 'win32'
      ? ['python', 'py', 'python3']
      : ['python3', 'python'];

  let lastError: unknown;
  for (const bin of candidates) {
    try {
      return await runPythonPillow(bin, payload);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Loads an image file and optionally crops, resizes, and adaptively compresses it
 * to stay within `targetMaxBytes`. Falls back to raw passthrough if Python/Pillow
 * is unavailable and no crop/compression is needed.
 */
export async function processImageFile(
  realPath: string,
  options: ProcessImageOptions,
): Promise<ProcessedImageResult> {
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw new Error(`Target is not a regular file: ${realPath}`);
  }
  const ext = path.extname(realPath).toLowerCase();
  const sourceMime = SUPPORTED_IMAGE_MIME_BY_EXT[ext];
  if (!sourceMime) {
    throw new Error(
      `Unsupported image extension "${ext || '(none)'}"; supported: ${Object.keys(SUPPORTED_IMAGE_MIME_BY_EXT).join(', ')}`,
    );
  }
  if (stat.size > MAX_RAW_IMAGE_BYTES) {
    throw new Error(
      `Image file "${realPath}" is ${stat.size} bytes, exceeding the ${MAX_RAW_IMAGE_BYTES} byte limit`,
    );
  }

  const needsCrop = Boolean(options.grid || options.cropRatio);

  try {
    const res = await tryRunPillow(
      {
        filePath: realPath,
        maxWidth: options.maxWidth,
        quality: options.quality,
        format: options.format,
        targetMaxBytes: options.targetMaxBytes,
        ...(options.grid ? { grid: options.grid } : {}),
        ...(options.cropRatio ? { cropRatio: options.cropRatio } : {}),
      },
      options.pythonBinary,
    );
    const buffer = Buffer.from(res.base64, 'base64');
    return {
      buffer,
      base64: res.base64,
      mimeType: res.mimeType,
      originalBytes: stat.size,
      outputBytes: buffer.length,
      originalWidth: res.originalWidth,
      originalHeight: res.originalHeight,
      outputWidth: res.outputWidth,
      outputHeight: res.outputHeight,
      ...(res.qualityUsed !== null ? { qualityUsed: res.qualityUsed } : {}),
      cropped: res.cropped,
      processor: 'pillow',
    };
  } catch (pillowError) {
    if (!needsCrop && stat.size <= options.targetMaxBytes) {
      const buffer = fs.readFileSync(realPath);
      return {
        buffer,
        base64: buffer.toString('base64'),
        mimeType: sourceMime,
        originalBytes: stat.size,
        outputBytes: buffer.length,
        cropped: false,
        processor: 'passthrough',
      };
    }
    throw new Error(
      `Image processing requires Python with Pillow (pip install pillow). ${pillowError instanceof Error ? pillowError.message : String(pillowError)}`,
    );
  }
}

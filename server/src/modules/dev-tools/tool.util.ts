import type { z } from 'zod';
import type { HubConfig } from '../../core/config.store.js';
import type { HubEnv } from '../../core/env.js';
import type { Logger } from '../../core/logger.js';

export const MAX_TEXT_OUTPUT_BYTES = 32 * 1024;

export interface ToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string }
  | {
      type: 'resource';
      resource:
        | { uri: string; text: string; mimeType?: string }
        | { uri: string; blob: string; mimeType?: string };
    };

export interface ToolCallResult {
  content: McpContentBlock[];
  isError?: boolean;
}

export interface ToolExecutionContext {
  profileName?: string;
  clientId?: string;
  ip?: string;
}

export interface RegisteredTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  handler: (
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ) => Promise<ToolCallResult> | ToolCallResult;
}

export interface ReviewLinkRequest {
  source: 'fs_edit' | 'git_diff';
  repoPath?: string;
  filePath?: string;
  baseRef?: string;
  headRef?: string;
  diffText: string;
  meta?: Record<string, unknown>;
}

export interface DevToolsRuntime {
  getConfig: () => HubConfig;
  env: HubEnv;
  logger: Logger;
  extraBlockedDirs?: readonly string[];
  homeDir?: string;
  repoRoot?: string;
  createReviewLink?: (req: ReviewLinkRequest) => Promise<string | undefined> | string | undefined;
}

const ANSI_OSC_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_SINGLE_REGEX = /\x1b[@-Z\\-_]/g;

/**
 * Removes ANSI escape sequences (CSI colors/cursor, OSC hyperlinks/titles, and
 * single-character Fe escape sequences) for clean LLM consumption.
 */
export function stripAnsi(text: string): string {
  return text
    .replace(ANSI_OSC_REGEX, '')
    .replace(ANSI_CSI_REGEX, '')
    .replace(ANSI_SINGLE_REGEX, '');
}

/**
 * Slices a string from the start so that its UTF-8 byte length does not exceed
 * `maxBytes`, never splitting a multi-byte UTF-8 codepoint or UTF-16 surrogate pair.
 */
export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  let bytes = 0;
  let endIndex = 0;
  for (let i = 0; i < text.length; ) {
    const codePoint = text.codePointAt(i)!;
    const charLen = codePoint > 0xffff ? 2 : 1;
    const charBytes =
      codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += charLen;
    endIndex = i;
  }
  return text.slice(0, endIndex);
}

/**
 * Slices a string from the end so that its UTF-8 byte length does not exceed
 * `maxBytes`, never splitting a multi-byte UTF-8 codepoint or UTF-16 surrogate pair.
 */
export function sliceUtf8BytesFromEnd(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  let bytes = 0;
  let startIndex = text.length;
  for (let i = text.length; i > 0; ) {
    const prevUnit = text.charCodeAt(i - 1);
    let charStart = i - 1;
    if (prevUnit >= 0xdc00 && prevUnit <= 0xdfff && i >= 2) {
      const highUnit = text.charCodeAt(i - 2);
      if (highUnit >= 0xd800 && highUnit <= 0xdbff) {
        charStart = i - 2;
      }
    }
    const codePoint = text.codePointAt(charStart)!;
    const charBytes =
      codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    startIndex = charStart;
    i = charStart;
  }
  return text.slice(startIndex);
}

/**
 * Truncates text to fit within `maxBytes` UTF-8 bytes, appending `suffix` when truncated.
 */
export function truncateUtf8(
  text: string,
  maxBytes: number = MAX_TEXT_OUTPUT_BYTES,
  suffix = '\n...[truncated to 32KB limit]',
): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (suffixBytes >= maxBytes) {
    return sliceUtf8Bytes(suffix, maxBytes);
  }
  return `${sliceUtf8Bytes(text, maxBytes - suffixBytes)}${suffix}`;
}

/**
 * Keeps the leading `headBytes` and trailing `tailBytes` of `text`, omitting the
 * middle when the total exceeds `headBytes + tailBytes`.
 */
export function truncateHeadTailUtf8(
  text: string,
  headBytes: number = 8 * 1024,
  tailBytes: number = 24 * 1024,
): string {
  const totalBudget = headBytes + tailBytes;
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= totalBudget) return text;

  // Estimate omitted bytes first, then refine so marker + slices fit strictly inside totalBudget.
  let head = sliceUtf8Bytes(text, headBytes);
  let tail = sliceUtf8BytesFromEnd(text, tailBytes);
  let omittedBytes = Math.max(
    0,
    totalBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'),
  );
  let marker = `\n...[omitted ${omittedBytes} bytes]...\n`;
  let markerBytes = Buffer.byteLength(marker, 'utf8');

  if (markerBytes >= totalBudget) {
    return sliceUtf8Bytes(marker, totalBudget);
  }

  const available = totalBudget - markerBytes;
  const headBudget = Math.floor((available * headBytes) / totalBudget);
  const tailBudget = available - headBudget;

  head = sliceUtf8Bytes(text, headBudget);
  tail = sliceUtf8BytesFromEnd(text, tailBudget);
  omittedBytes = Math.max(
    0,
    totalBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'),
  );
  marker = `\n...[omitted ${omittedBytes} bytes]...\n`;

  // Ensure marker byte growth (if digit count changed) still stays <= totalBudget.
  while (
    Buffer.byteLength(head, 'utf8') +
      Buffer.byteLength(marker, 'utf8') +
      Buffer.byteLength(tail, 'utf8') >
    totalBudget
  ) {
    const excess =
      Buffer.byteLength(head, 'utf8') +
      Buffer.byteLength(marker, 'utf8') +
      Buffer.byteLength(tail, 'utf8') -
      totalBudget;
    const nextTailBudget = Math.max(0, Buffer.byteLength(tail, 'utf8') - excess);
    tail = sliceUtf8BytesFromEnd(text, nextTailBudget);
    omittedBytes = Math.max(
      0,
      totalBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'),
    );
    marker = `\n...[omitted ${omittedBytes} bytes]...\n`;
    if (nextTailBudget === 0) break;
  }

  return `${head}${marker}${tail}`;
}

export function textResult(text: string, isError = false): ToolCallResult {
  const truncated = truncateUtf8(text, MAX_TEXT_OUTPUT_BYTES);
  return {
    content: [{ type: 'text', text: truncated }],
    ...(isError ? { isError: true } : {}),
  };
}

export function errorResult(message: string): ToolCallResult {
  return textResult(message, true);
}

export function formatZodError(err: z.ZodError): string {
  const details = err.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join('.') : 'arguments';
    return `${field}: ${issue.message}`;
  });
  return `Invalid arguments: ${details.join('; ')}`;
}

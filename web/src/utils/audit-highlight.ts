import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('python', python);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);

const LANGUAGE_NAMES = ['bash', 'javascript', 'json', 'markdown', 'python', 'typescript', 'xml', 'yaml'];

const EXTENSION_LANGUAGES: Record<string, string> = {
  bash: 'bash',
  cjs: 'javascript',
  htm: 'xml',
  html: 'xml',
  js: 'javascript',
  json: 'json',
  jsx: 'javascript',
  md: 'markdown',
  mjs: 'javascript',
  mts: 'typescript',
  py: 'python',
  sh: 'bash',
  ts: 'typescript',
  tsx: 'typescript',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
};

export interface AuditCodeLine {
  number: string;
  html: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#x27;';
      default:
        return character;
    }
  });
}

function sourceWithoutLineNumbers(lines: string[]): string {
  return lines.map((line) => line.replace(/^\s*\d+\| ?/, '')).join('\n');
}

function detectLanguage(source: string, isJson: boolean): string {
  if (isJson) return 'json';

  const filePath = source.match(/^\s*File:\s*(.+?)(?:\s+\(lines\b|\s*$)/m)?.[1];
  const extension = filePath?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  const knownLanguage = extension ? EXTENSION_LANGUAGES[extension] : undefined;
  if (knownLanguage) return knownLanguage;

  try {
    JSON.parse(sourceWithoutLineNumbers(source.split('\n')));
    return 'json';
  } catch {
    return hljs.highlightAuto(sourceWithoutLineNumbers(source.split('\n')), LANGUAGE_NAMES).language ?? 'plaintext';
  }
}

export function highlightAuditText(raw: string, isJson = false): AuditCodeLine[] {
  const source = isJson
    ? (() => {
        try {
          return JSON.stringify(JSON.parse(raw), null, 2);
        } catch {
          return raw;
        }
      })()
    : raw;
  const lines = source.split(/\r?\n/);
  const hasSourceLineNumbers = !isJson && lines.some((line) => /^\s*\d+\|/.test(line));
  const language = detectLanguage(source, isJson);

  return lines.map((line, index) => {
    const numberedLine = !isJson ? line.match(/^\s*(\d+)\|(.*)$/) : null;
    const code = numberedLine ? (numberedLine[2] ?? '').replace(/^ /, '') : line;
    const number = numberedLine
      ? numberedLine[1]!
      : hasSourceLineNumbers
        ? ''
        : String(index + 1);
    const html = language === 'plaintext'
      ? escapeHtml(code)
      : hljs.highlight(code, { language, ignoreIllegals: true }).value;

    return { number, html };
  });
}

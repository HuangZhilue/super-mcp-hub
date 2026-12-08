/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  const component: DefineComponent<Record<string, never>, Record<string, never>, unknown>;
  export default component;
}

declare module 'diff2html' {
  export interface Diff2HtmlConfig {
    outputFormat?: 'line-by-line' | 'side-by-side';
    drawFileList?: boolean;
    matching?:
      | 'lines'
      | 'words'
      | 'none'
      | { maxLineLengthHighlight?: number; matchWordsThreshold?: number };
    diffStyle?: 'word' | 'char';
    colorScheme?: 'auto' | 'dark' | 'light';
    renderNothingWhenEmpty?: boolean;
    rawTemplates?: Record<string, string>;
    [key: string]: unknown;
  }
  export function parse(diffInput: string, configuration?: Diff2HtmlConfig): unknown[];
  export function html(diffInput: string | unknown[], configuration?: Diff2HtmlConfig): string;
}

declare module 'diff2html/bundles/css/diff2html.min.css';
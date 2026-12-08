/**
 * Phase 5 — controlled review endpoints.
 *
 * Two different mounts share this router:
 * - Admin (3334): full access, commit/rollback execute immediately.
 * - Gateway (3333): only mounted when `publicDiffReview === true`; reads are
 *   allowed, mutations additionally require `allowReviewActions === true` and a
 *   valid `X-Hub-Master-Password` header. Anything else is 403/404.
 */
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';

import type { HubConfig } from '../../core/config.store.js';
import type { HubEnv } from '../../core/env.js';
import { rootLogger, type Logger } from '../../core/logger.js';
import { timingSafeStringEqual } from '../oauth/oauth.store.js';
import { ReviewError, type ReviewService } from './review.service.js';

export const MASTER_PASSWORD_HEADER = 'x-hub-master-password';

export interface ReviewRouterOptions {
  reviewService: ReviewService;
  getConfig: () => HubConfig;
  env: HubEnv;
  /** `true` when mounted on the loopback Admin app (no password re-confirmation). */
  admin: boolean;
  logger?: Logger;
}

const commitBodySchema = z
  .object({
    message: z.string().max(500).optional(),
  })
  .passthrough();

/** Constant-time comparison against `HUB_MASTER_PASSWORD` (never logs the candidate). */
export function verifyMasterPassword(env: HubEnv, candidate: unknown): boolean {
  const expected = env.hubMasterPassword;
  if (typeof candidate !== 'string' || candidate === '') return false;
  if (!expected) return false;
  return timingSafeStringEqual(candidate, expected);
}

function readPasswordHeader(req: Request): string | undefined {
  const raw = req.header(MASTER_PASSWORD_HEADER);
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

function sendReviewError(res: Response, error: unknown): void {
  if (error instanceof ReviewError) {
    res.status(error.status).json({ error: error.code, message: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  res.status(500).json({ error: 'internal_error', message });
}

export function createReviewApiRouter(options: ReviewRouterOptions): Router {
  const router = Router();
  const logger = options.logger ?? rootLogger.child('review-api');
  const config = (): HubConfig => options.getConfig();

  /**
   * Gateway-side gate. Returns `false` after responding when the request must
   * not proceed. Admin requests always pass.
   */
  const gate = (req: Request, res: Response, mutating: boolean): boolean => {
    if (options.admin) return true;
    const cfg = config();
    if (cfg.publicDiffReview !== true) {
      res.status(404).json({ error: 'not_found' });
      return false;
    }
    if (!mutating) return true;
    if (cfg.allowReviewActions !== true) {
      res.status(403).json({
        error: 'review_actions_disabled',
        message: 'Public review actions are disabled (allowReviewActions=false)',
      });
      return false;
    }
    if (!verifyMasterPassword(options.env, readPasswordHeader(req))) {
      res.status(403).json({
        error: 'master_password_required',
        message: `Commit/rollback on the public gateway requires a valid ${MASTER_PASSWORD_HEADER} header`,
      });
      return false;
    }
    return true;
  };

  router.get('/:token', (req: Request, res: Response) => {
    if (!gate(req, res, false)) return;
    try {
      res.status(200).json(options.reviewService.getReview(req.params.token ?? ''));
    } catch (error) {
      sendReviewError(res, error);
    }
  });

  const commitHandler: RequestHandler = async (req, res) => {
    if (!gate(req, res, true)) return;
    const parsed = commitBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_body', message: 'message must be a string' });
      return;
    }
    try {
      const result = await options.reviewService.commitReview(req.params.token ?? '', {
        ...(parsed.data.message !== undefined ? { message: parsed.data.message } : {}),
      });
      res.status(200).json(result);
    } catch (error) {
      sendReviewError(res, error);
    }
  };

  const rollbackHandler: RequestHandler = async (req, res) => {
    if (!gate(req, res, true)) return;
    try {
      const result = await options.reviewService.rollbackReview(req.params.token ?? '');
      res.status(200).json(result);
    } catch (error) {
      sendReviewError(res, error);
    }
  };

  router.post('/:token/commit', commitHandler);
  router.post('/:token/rollback', rollbackHandler);

  router.use((req: Request, res: Response) => {
    logger.debug('unknown review route', { method: req.method, path: req.path });
    res.status(404).json({ error: 'not_found' });
  });

  return router;
}

/* -------------------------------------------------------------------------- */
/* Gateway review page                                                        */
/* -------------------------------------------------------------------------- */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Self-contained dark review page for `${HUB_PUBLIC_URL}/review/:token`.
 * Renders the stored Unified Diff and offers commit/rollback protected by the
 * master password (the same rules the API enforces server-side).
 */
function renderReviewPage(token: string, allowActions: boolean): string {
  const safeToken = escapeHtml(token);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Super MCP Hub · Diff 审阅</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0d1117; color: #c9d1d9; font: 14px/1.6 ui-sans-serif, system-ui, "Segoe UI", sans-serif; }
  header { padding: 16px 20px; border-bottom: 1px solid #21262d; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  h1 { font-size: 16px; margin: 0; font-weight: 600; }
  .pill { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: #1f6feb33; color: #79c0ff; border: 1px solid #1f6feb55; }
  main { padding: 16px 20px 48px; max-width: 1400px; margin: 0 auto; }
  .meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px 20px; margin-bottom: 16px; font-size: 13px; color: #8b949e; }
  .meta b { color: #c9d1d9; font-weight: 500; }
  pre.diff { margin: 0; padding: 12px 0; background: #161b22; border: 1px solid #21262d; border-radius: 8px; overflow: auto; font: 12.5px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; }
  pre.diff span { display: block; padding: 0 12px; white-space: pre; }
  .add { background: #033a16; color: #aff5b4; }
  .del { background: #67060c; color: #ffdcd7; }
  .hunk { color: #79c0ff; }
  .file { color: #d2a8ff; font-weight: 600; }
  .actions { margin-top: 20px; display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  input[type=text], input[type=password] { background: #0d1117; border: 1px solid #30363d; color: #c9d1d9; border-radius: 6px; padding: 8px 10px; min-width: 240px; }
  button { cursor: pointer; border-radius: 6px; border: 1px solid #30363d; padding: 8px 14px; font-size: 13px; background: #21262d; color: #c9d1d9; }
  button.primary { background: #238636; border-color: #2ea043; color: #fff; }
  button.danger { background: #7d1a1a; border-color: #a4272f; color: #ffdcd7; }
  button:disabled { opacity: .5; cursor: not-allowed; }
  .status { margin-top: 14px; font-size: 13px; white-space: pre-wrap; }
  .err { color: #ff7b72; }
  .ok { color: #56d364; }
  .warn { color: #e3b341; }
</style>
</head>
<body data-token="${safeToken}">
<header>
  <h1>Super MCP Hub · Diff 审阅</h1>
  <span class="pill" id="source">加载中…</span>
  <span class="pill" id="ttl"></span>
</header>
<main>
  <div class="meta" id="meta"></div>
  <pre class="diff" id="diff">正在读取…</pre>
  ${allowActions ? `<div class="actions">
    <input type="text" id="message" placeholder="Commit message（可选）" />
    <button class="primary" id="commit">提交 (Commit)</button>
    <button class="danger" id="rollback">回滚到修改前 (Rollback)</button>
    <input type="password" id="password" placeholder="HUB_MASTER_PASSWORD（公网操作必填）" />
  </div>` : `<div class="actions"><span class="warn">公网审阅为只读模式（allowReviewActions=false）</span></div>`}
  <div class="status" id="status"></div>
</main>
<script>
(() => {
  const token = document.body.dataset.token || '';
  const allowActions = ${allowActions ? 'true' : 'false'};
  const statusEl = document.getElementById('status');
  const setStatus = (text, cls) => { statusEl.textContent = text; statusEl.className = 'status ' + (cls || ''); };
  const esc = (s) => String(s ?? '');
  const rows = (text) => String(text).split('\\n').map((line) => {
    let cls = '';
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('Index:') || line.startsWith('diff --git')) cls = 'file';
    else if (line.startsWith('@@')) cls = 'hunk';
    else if (line.startsWith('+')) cls = 'add';
    else if (line.startsWith('-')) cls = 'del';
    const div = document.createElement('span');
    if (cls) div.className = cls;
    div.textContent = line.length === 0 ? ' ' : line;
    return div;
  });

  async function load() {
    try {
      const res = await fetch('/api/review/' + encodeURIComponent(token));
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatus('无法读取审阅快照: ' + (body.message || res.status), 'err');
        document.getElementById('diff').textContent = '—';
        return;
      }
      document.getElementById('source').textContent = body.source === 'git_diff' ? 'git_diff' : 'fs_edit';
      const left = Math.max(0, Math.round((body.expiresAt - Date.now()) / 60000));
      document.getElementById('ttl').textContent = body.expired ? '已过期' : left + ' 分钟后过期';
      const meta = [
        ['文件', body.filePath || '—'],
        ['仓库', body.repoPath || '—'],
        ['基线提交', (body.headRef || '—').slice(0, 12)],
        ['可回滚', body.canRollback ? '是' : '否'],
        ['提交时间', body.committedAt ? new Date(body.committedAt).toLocaleString() : '—'],
        ['回滚时间', body.rolledBackAt ? new Date(body.rolledBackAt).toLocaleString() : '—'],
      ];
      const metaEl = document.getElementById('meta');
      metaEl.innerHTML = '';
      for (const [k, v] of meta) {
        const d = document.createElement('div');
        const b = document.createElement('b');
        b.textContent = k + '：';
        d.appendChild(b);
        d.appendChild(document.createTextNode(esc(v)));
        metaEl.appendChild(d);
      }
      const diffEl = document.getElementById('diff');
      diffEl.innerHTML = '';
      for (const row of rows(body.diffText || '')) diffEl.appendChild(row);
    } catch (e) {
      setStatus('读取失败: ' + (e && e.message ? e.message : e), 'err');
    }
  }

  async function act(kind) {
    const password = document.getElementById('password') ? document.getElementById('password').value : '';
    const message = document.getElementById('message') ? document.getElementById('message').value : '';
    const headers = { 'Content-Type': 'application/json' };
    if (password) headers['X-Hub-Master-Password'] = password;
    try {
      setStatus(kind === 'commit' ? '正在提交…' : '正在回滚…');
      const res = await fetch('/api/review/' + encodeURIComponent(token) + '/' + kind, {
        method: 'POST',
        headers,
        body: kind === 'commit' ? JSON.stringify({ message }) : '{}',
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatus((kind === 'commit' ? '提交失败: ' : '回滚失败: ') + (body.message || res.status), 'err');
        return;
      }
      setStatus(kind === 'commit' ? '提交成功: ' + body.commit.sha + ' @ ' + body.commit.branch : '回滚成功: ' + body.restored, 'ok');
      await load();
    } catch (e) {
      setStatus('请求失败: ' + (e && e.message ? e.message : e), 'err');
    }
  }

  if (allowActions) {
    document.getElementById('commit').addEventListener('click', () => act('commit'));
    document.getElementById('rollback').addEventListener('click', () => act('rollback'));
  }
  load();
  setInterval(load, 60000);
})();
</script>
</body>
</html>`;
}

export function createReviewPageRouter(options: ReviewRouterOptions): Router {
  const router = Router();

  router.get('/:token', (req: Request, res: Response) => {
    const cfg = options.getConfig();
    if (options.admin) {
      res.redirect(302, `/#/review/${encodeURIComponent(req.params.token ?? '')}`);
      return;
    }
    if (cfg.publicDiffReview !== true) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res
      .status(200)
      .type('html')
      .setHeader('Cache-Control', 'no-store')
      .setHeader('X-Frame-Options', 'DENY')
      .setHeader('Referrer-Policy', 'no-referrer')
      .send(renderReviewPage(req.params.token ?? '', cfg.allowReviewActions === true));
  });

  return router;
}
// HTTP API 服务：POST 一个 URL → 返回最新版本号 / 版本信息 / 更新日志
//
// 用法：
//   POST /extract
//   { "url": "https://www.python.org/downloads/",
//     "fields": ["version", "changelog"],   // 可选；不传则全部返回
//     "registryKey": "winget:7zip.7zip",    // 可选；确定性注册表源优先
//     "productName": "python" }             // 可选；调用方已知产品名 → 触发产品锚点 + LLM 兜底
//   → { "url": ..., "version": {...}, "changelog": {...}, "elapsedMs": ... }
//
//   GET /health → { ok: true, active: n }
//   GET /audit[?url=…|llmWrong=1|version=…|limit=n] → 提取决策审计（页面/候选/rank/LLM/最终）
//
// 并发限制：MAX_CONCURRENT（默认 2）个提取请求并行，超出返回 503。
// 单请求超时：EXTRACT_TIMEOUT_MS（默认 90s），超时返回 504。
// 浏览器常驻（不 closeBrowser），多请求复用同一 Chromium 实例。
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'crypto';
import { existsSync } from 'fs';
import { extractFromUrl } from './pipeline';
import { isBlockedHostname, validateTargetUrl } from './url-guard';
export { isBlockedHostname, validateTargetUrl };

const PORT = Number(process.env.PORT || 3000);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 2);
const EXTRACT_TIMEOUT_MS = Number(process.env.EXTRACT_TIMEOUT_MS || 90000);
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const AUDIT_DB = process.env.AUDIT_DB === undefined ? 'data/audit.db' : process.env.AUDIT_DB;

const VALID_FIELDS = ['version', 'changelog'];
let active = 0;
const CACHE_TTL_MS = Number(process.env.EXTRACT_CACHE_TTL_MS || 5 * 60 * 1000);
const resultCache = new Map<string, { expiresAt: number; payload: Record<string, unknown> }>();
const inFlight = new Map<string, Promise<Record<string, unknown>>>();

function sendJson(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req: import('node:http').IncomingMessage, maxBytes = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c: Buffer) => {
      body += c;
      if (body.length > maxBytes) { req.destroy(); reject(new Error('body too large')); }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

async function handleExtract(rawBody: string, res: import('node:http').ServerResponse): Promise<void> {
  let parsed: { url?: string; fields?: string[]; registryKey?: string; productName?: string };
  try {
    parsed = JSON.parse(rawBody || '{}');
  } catch {
    return sendJson(res, 400, { error: 'invalid json body' });
  }

  const url = typeof parsed.url === 'string' ? validateTargetUrl(parsed.url.trim()) : null;
  if (!url) return sendJson(res, 400, { error: 'url must be an http(s) URL with a public hostname' });
  // 产品名（logup 已知项目的产品名）：传给提取器 → 产品锚点特征 + 低 margin 时触发 LLM 兜底
  const productName = typeof parsed.productName === 'string' && parsed.productName.trim() ? parsed.productName.trim() : undefined;

  let fields: string[];
  if (parsed.fields === undefined) {
    fields = [...VALID_FIELDS];
  } else if (Array.isArray(parsed.fields) && parsed.fields.length > 0) {
    fields = parsed.fields.filter((f) => VALID_FIELDS.includes(f));
    if (fields.length === 0) {
      return sendJson(res, 400, { error: `fields must be a subset of [${VALID_FIELDS.join(', ')}]` });
    }
  } else {
    return sendJson(res, 400, { error: `fields must be a non-empty array of [${VALID_FIELDS.join(', ')}]` });
  }

  const cacheKey = JSON.stringify([url, fields.slice().sort(), parsed.registryKey || '', productName || '']);
  const cached = CACHE_TTL_MS > 0 ? resultCache.get(cacheKey) : undefined;
  if (cached && cached.expiresAt > Date.now()) {
    return sendJson(res, 200, { ...cached.payload, cached: true, elapsedMs: 0 });
  }

  const existing = inFlight.get(cacheKey);
  if (existing) {
    try {
      const shared = await existing;
      return sendJson(res, 200, { ...shared, deduplicated: true });
    } catch (e: any) {
      const timeout = e?.message === 'extract timeout';
      return sendJson(res, timeout ? 504 : 500, { url, error: timeout ? 'extract timeout' : String(e?.message || e) });
    }
  }

  if (active >= MAX_CONCURRENT) {
    return sendJson(res, 503, { error: `server busy (${active}/${MAX_CONCURRENT} running), retry later` });
  }
  active += 1;
  const start = Date.now();
  const task = (async () => {
    const out = await Promise.race([
      extractFromUrl(url, { token: GITHUB_TOKEN, registryKey: parsed.registryKey, productName, skipChangelog: !fields.includes('changelog') }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('extract timeout')), EXTRACT_TIMEOUT_MS)),
    ]);
    const result: Record<string, unknown> = { url, elapsedMs: Date.now() - start };
    if (fields.includes('version')) result.version = out.version;
    if (fields.includes('changelog')) result.changelog = out.changelog;
    if (CACHE_TTL_MS > 0) {
      if (resultCache.size > 500) resultCache.clear();
      resultCache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, payload: result });
    }
    return result;
  })();
  inFlight.set(cacheKey, task);
  try {
    const result = await task;
    sendJson(res, 200, result);
  } catch (e: any) {
    const timeout = e?.message === 'extract timeout';
    sendJson(res, timeout ? 504 : 500, { url, error: timeout ? 'extract timeout' : String(e?.message || e) });
  } finally {
    inFlight.delete(cacheKey);
    active -= 1;
  }
}

// ── 审计查询：GET /audit[?url=…|llmWrong=1|version=…] ──
// 读 data/audit.db（node:sqlite）。按 URL 查完整决策链（含候选）；或列表 / 按 LLM 答错 / 按版本筛选。
function openAuditDb(): DatabaseSync | null {
  if (!AUDIT_DB || !existsSync(AUDIT_DB)) return null;
  try { return new DatabaseSync(AUDIT_DB); } catch { return null; }
}

async function handleAudit(query: string, res: import('node:http').ServerResponse): Promise<void> {
  const params = new URLSearchParams(query);
  const db = openAuditDb();
  if (!db) return sendJson(res, 200, { error: `audit db not found: ${AUDIT_DB}`, rows: [] });
  const targetUrl = params.get('url');
  const llmWrong = params.get('llmWrong') === '1';
  const version = params.get('version');
  const limit = Math.min(Math.max(Number(params.get('limit') || 50) || 50, 1), 200);
  try {
    if (targetUrl) {
      const id = createHash('sha1').update(targetUrl).digest('hex').slice(0, 24);
      const row = db.prepare('SELECT * FROM extractions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row) return sendJson(res, 200, { url: targetUrl, found: false });
      const candidates = db.prepare('SELECT version, scopes, tag, prob, isSeed, contexts FROM candidates WHERE extractionId = ? ORDER BY prob DESC').all(id);
      return sendJson(res, 200, { url: targetUrl, found: true, extraction: row, candidates });
    }
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (llmWrong) {
      where.push('llmTriggered = 1 AND llmAnswer IS NOT NULL AND llmAnswer != finalVersion');
    }
    if (version) {
      const bare = String(version).replace(/^v/i, '');
      where.push("(finalVersion LIKE ? OR EXISTS (SELECT 1 FROM candidates c WHERE c.extractionId = extractions.id AND c.version LIKE ?))");
      args.push(`%${bare}%`, `%${bare}%`);
    }
    const sql = `SELECT id, url, ts, productName, finalVersion, finalConfidence, rankSeed, rankMargin, llmTriggered, llmAnswer, htmlLength FROM extractions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC LIMIT ?`;
    const rows = db.prepare(sql).all(...args, limit);
    return sendJson(res, 200, { count: rows.length, rows });
  } catch (e: any) {
    return sendJson(res, 500, { error: String(e?.message || e) });
  } finally {
    db.close();
  }
}

const server = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    return sendJson(res, 200, { ok: true, service: 'version-extractor', active });
  }
  if (req.method === 'GET' && req.url?.startsWith('/audit')) {
    const qIndex = req.url.indexOf('?');
    const query = qIndex >= 0 ? req.url.slice(qIndex + 1) : '';
    return handleAudit(query, res);
  }
  if (req.method === 'POST' && req.url === '/extract') {
    readBody(req)
      .then((body) => handleExtract(body, res))
      .catch((e: Error) => sendJson(res, 400, { error: e.message }));
    return;
  }
  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`version-extractor API listening on :${PORT} (max ${MAX_CONCURRENT} concurrent, ${EXTRACT_TIMEOUT_MS}ms timeout)`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));

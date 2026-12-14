import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { collectCandidates } from './export-candidates';
import {
  buildRankFeatureRows,
  buildRankCtxTexts,
  RANK_STRUCTURAL_DIM,
  rankMatches,
} from '../src/rank-features';
import {
  predictCandidateVersions,
  selectVersionByRankSeedDetailed,
  closeLgbWorker,
} from '../src/lgb-score';
import { isBlockedHostname } from '../src/url-guard';
import { cleanHtmlToMarkdown } from '../src/trafilatura';

function findHtml(pid: string, url: string): string {
  const f1 = join('data/snapshots', pid + '.html');
  if (existsSync(f1)) return readFileSync(f1, 'utf8');
  const h = createHash('sha256').update(url).digest('hex').slice(0, 12);
  const f2 = join('data/snapshots', h + '.html');
  if (existsSync(f2)) return readFileSync(f2, 'utf8');
  if (existsSync('data/annotation-batches')) {
    for (const batch of readdirSync('data/annotation-batches')) {
      const f = join('data/annotation-batches', batch, 'html', pid + '.html');
      if (existsSync(f)) return readFileSync(f, 'utf8');
    }
  }
  return '';
}

async function main() {
  // 1. SSRF hostname blocking regression tests
  const blocked = [
    'localhost', 'sub.localhost', 'foo.local', '127.0.0.1', '10.0.0.1',
    '192.168.1.1', '172.16.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1',
    '::ffff:10.0.0.5', 'fe80::1', 'fc00::1', '2130706433', '0x7f000001', '0177.0.0.1',
  ];
  for (const h of blocked) {
    assert.equal(isBlockedHostname(h), true, `Expected blocked: ${h}`);
  }
  const allowed = ['github.com', 'typora.io', 'python.org', '8.8.8.8', '1.1.1.1'];
  for (const h of allowed) {
    assert.equal(isBlockedHostname(h), false, `Expected allowed: ${h}`);
  }
  console.log('[PASS] SSRF hostname checks');

  // 2. Defuddle + linkedom in-process HTML-to-Markdown cleaning check
  const typoraHtml = findHtml('4032a0c9e0a9', 'https://typora.io/releases/stable.html');
  assert.ok(typoraHtml.length > 0, 'Missing Typora snapshot');
  const cleanedMd = await cleanHtmlToMarkdown(typoraHtml, { url: 'https://typora.io/releases/stable.html' });
  assert.ok(cleanedMd && cleanedMd.length > 100 && cleanedMd.includes('1.14.8'), 'Expected Defuddle Markdown to contain Typora 1.14.8');
  console.log(`[PASS] Defuddle + linkedom cleanHtmlToMarkdown (${cleanedMd.length} chars)`);

  // 3. End-to-end 61-dim persistent worker + feature dim + regression pages
  const cases = [
    { pid: '4032a0c9e0a9', url: 'https://typora.io/releases/stable.html', name: 'Typora', expected: 'v1.14.8', mode: 'top1' as const },
    { pid: '', url: 'https://www.python.org/downloads/', name: 'Python', expected: 'v3.14.6', mode: 'top1' as const },
    { pid: '', url: 'https://www.sqlite.org/changes.html', name: 'SQLite', expected: 'v3.53.4', mode: 'top1' as const },
    { pid: '', url: 'https://www.wireshark.org/download.html', name: 'Wireshark', expected: 'v4.6.7', mode: 'top3' as const },
  ];

  const targetMeta = new Map<string, string>();
  for (const fn of ['data/canonical-targets.jsonl', 'data/expanded-targets.jsonl']) {
    if (!existsSync(fn)) continue;
    for (const line of readFileSync(fn, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const t = JSON.parse(line);
      if (t.url) targetMeta.set(t.url, t.pageId || t.id || '');
    }
  }

  const timings: number[] = [];
  for (const tc of cases) {
    const pid = tc.pid || targetMeta.get(tc.url) || '';
    const html = findHtml(pid, tc.url);
    assert.ok(html.length > 0, `Missing snapshot for ${tc.url}`);
    const t0 = Date.now();
    const raw = collectCandidates(html);
    const candidates = raw.map((c) => ({
      version: c.version,
      scopes: c.contexts.map((x) => x.scope),
      contexts: c.contexts,
      tag: c.tag,
      paths: c.paths,
    }));
    const scored = await predictCandidateVersions(candidates);
    const valid = scored.filter((s) => Number.isFinite(s.prob) && s.prob > 0.3 && !/^v?\d{4}[-.]\d{2}[-.]\d{2}$/.test(s.version));
    const rows = buildRankFeatureRows(html, valid, candidates, tc.name, tc.url);
    const ctxTexts = buildRankCtxTexts(html, valid, candidates, tc.name);
    assert.equal(rows[0].length, RANK_STRUCTURAL_DIM, `Expected ${RANK_STRUCTURAL_DIM} structural features`);
    assert.equal(ctxTexts.length, valid.length, 'ctxTexts length mismatch');

    const det = await selectVersionByRankSeedDetailed(html, scored, candidates, tc.name, tc.url);
    const dt = Date.now() - t0;
    timings.push(dt);
    assert.ok(det, `Expected non-null rank result for ${tc.url}`);
    if (tc.mode === 'top1') {
      assert.ok(rankMatches(det.result.version, tc.expected), `${tc.url}: expected ${tc.expected}, got ${det.result.version}`);
    } else {
      assert.ok(det.topCandidates.some((x) => x.version === tc.expected), `${tc.url}: expected ${tc.expected} in top3 (${det.topCandidates.map(x => x.version).join(',')})`);
    }
    assert.ok(det.topCandidates.length >= 1 && det.topCandidates.length <= 3, 'Expected 1..3 topCandidates');
    console.log(`[PASS] ${tc.name} -> ${det.result.version} (margin=${det.margin.toFixed(2)}, top3=${det.topCandidates.map(x => x.version).join(',')}, ${dt}ms)`);
  }

  console.log(`[PASS] Persistent worker timings: cold=${timings[0]}ms, warm=${timings.slice(1).join('ms, ')}ms`);
  closeLgbWorker();
}

main().catch((err) => {
  closeLgbWorker();
  console.error(err);
  process.exit(1);
});

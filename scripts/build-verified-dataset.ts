import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { createHash } from 'crypto';
import { join } from 'path';
import { collectCandidates } from './export-candidates';
import { queryRegistry, queryOfficialEndpoint } from '../src/registries';
import { discoverRegistry, fetchGithubRelease, pickBestCandidate } from '../src/registry-discover';
import { detectVersionSequence } from '../src/version-extract';
import { spawn } from 'child_process';

const UA = 'Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)';
const HTML_DIR = 'data/html-v2';
mkdirSync(HTML_DIR, { recursive: true });

interface SeedItem {
  name: string;
  url: string;
  registryKey?: string | null;
  versionRegex?: string | null;
}

const bare = (v: string) => v.replace(/^v/i, '').trim();
const parts = (v: string) => bare(v).split(/[+-]/)[0].split('.').map((x) => Number(x) || 0);
const compare = (a: string, b: string) => {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};
const matches = (a: string, b: string) => {
  const x = bare(a), y = bare(b);
  return x === y || x.startsWith(y + '.') || y.startsWith(x + '.');
};
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const GENERIC = new Set(['news','releases','release','release-notes','history','version','notes','note','changelog','app','desktop','mobile','wiki','blog','page','for','and','the','of','help','support','stable','beta','pro','mac','windows','linux','updates','update']);
function productName(name: string): string {
  return name.toLowerCase().replace(/v?\d+(\.\d+)*/g, ' ').replace(/[|–—·():[\]{}]/g, ' ').split(/\s+/).find((w) => w.length >= 2 && !GENERIC.has(w)) || '';
}

function loadSeeds(): SeedItem[] {
  const byUrl = new Map<string, SeedItem>();
  const add = (name: string, url: string, registryKey?: string | null, versionRegex?: string | null) => {
    if (!url || !url.startsWith('http')) return;
    if (/github\.com\/[^/]+\/[^/]+\/(releases|tags)/i.test(url)) return; // GitHub releases走API，不需HTML排序
    const cur = byUrl.get(url) || { name, url, registryKey: null, versionRegex: null };
    if (!cur.name && name) cur.name = name;
    if (!cur.registryKey && registryKey) cur.registryKey = registryKey;
    if (!cur.versionRegex && versionRegex) cur.versionRegex = versionRegex;
    byUrl.set(url, cur);
  };
  const ds = JSON.parse(readFileSync('data/dataset.json', 'utf8'));
  for (const x of ds) add(x.name, x.url, x.registryKey, x.versionRegex);
  const cases = JSON.parse(readFileSync('benchmark/cases.json', 'utf8'));
  for (const c of cases) add(c.name, c.url, c.registryKey, c.versionRegex);
  const targets = readFileSync('data/canonical-targets.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (const t of targets) add(t.name, t.url, null, null);
  return [...byUrl.values()];
}

async function fetchHtml(url: string): Promise<{ status: number; html: string; error?: string }> {
  const id = createHash('sha1').update(url).digest('hex').slice(0, 12);
  const f = join(HTML_DIR, `${id}.html`);
  if (existsSync(f)) {
    const html = readFileSync(f, 'utf8');
    if (html.length > 200) return { status: 200, html };
  }
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      signal: AbortSignal.timeout(12000),
      redirect: 'follow',
    });
    const html = await res.text();
    if (res.status >= 200 && res.status < 300 && html.length > 200) {
      writeFileSync(f, html, 'utf8');
    }
    return { status: res.status, html };
  } catch (e: any) {
    return { status: 0, html: '', error: e?.message || 'fetch failed' };
  }
}

function isValidVersionStr(v: string): boolean {
  const b = bare(v);
  if (!/^\d+(\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(b)) return false;
  if (/^(19|20)\d{2}$/.test(b)) return false;
  if (b.length > 24) return false;
  return true;
}

function runRegexTruth(html: string, regexStr: string): string | null {
  try {
    const re = new RegExp(regexStr);
    const m = re.exec(html);
    const raw = m ? (m[1] !== undefined ? m[1] : m[0]) : null;
    if (!raw) return null;
    const v = 'v' + bare(raw);
    return isValidVersionStr(v) ? v : null;
  } catch {
    return null;
  }
}

async function predictFilterBatch(rows: number[][]): Promise<number[]> {
  if (rows.length === 0) return [];
  return new Promise((resolve) => {
    const child = spawn('python3', ['scripts/lgb_predict.py'], { windowsHide: true });
    let stdout = '';
    const timer = setTimeout(() => { child.kill(); resolve(rows.map(() => -1)); }, 15000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', () => { clearTimeout(timer); resolve(rows.map(() => -1)); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(stdout);
        const probs: number[][] = parsed?.probs || [];
        resolve(rows.map((_, i) => (probs[i] && Number.isFinite(probs[i][1]) ? probs[i][1] : -1)));
      } catch {
        resolve(rows.map(() => -1));
      }
    });
    child.stdin.write(JSON.stringify({ mode: 'filter', rows }));
    child.stdin.end();
  });
}

function buildFilterFeatureRow(version: string, scopes: string[]): number[] {
  const base = bare(version).split('-')[0].split('+')[0];
  const nums = (base.match(/\d+/g) || []).map(Number);
  const seg = base.split('.');
  const scopeSet = new Set(scopes);
  return [
    version.startsWith('v') || version.startsWith('V') ? 1 : 0,
    /^\d+(\.\d+){0,3}$/.test(base) ? 1 : 0,
    seg.length === 1 ? 1 : 0,
    /^\d{4}([.-]\d{1,2}){1,2}$/.test(base) ? 1 : 0,
    nums[0] || 0,
    nums[1] || 0,
    (base.match(/\d/g) || []).length,
    seg.length,
    nums[2] || 0,
    scopeSet.has('download-link') ? 1 : 0,
    scopeSet.has('heading') ? 1 : 0,
    scopeSet.has('noise') ? 1 : 0,
    scopeSet.has('structured') ? 1 : 0,
    scopeSet.has('visible') ? 1 : 0,
  ];
}

function buildRankRows(url: string, name: string, html: string, scored: Array<{ version: string; prob: number }>, raw: any[], canonical: string) {
  const valid = scored.filter((s) => Number.isFinite(s.prob) && s.prob > 0.3 && !/^v?\d{4}[-.]\d{2}[-.]\d{2}$/.test(s.version));
  const globalMax = [...valid].sort((a, b) => compare(a.version, b.version)).pop()?.version || '';
  const prod = productName(name);
  const prodRe = prod ? new RegExp('(?:' + esc(prod) + ')[\\s-]*v?(\\d+(?:\\.\\d+){1,3})', 'gi') : null;
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/<[^>]+>/g, ' ');
  const pageType = /403 forbidden|404 not found/i.test(title) ? 'error'
    : /download/i.test(url) ? 'download'
    : /changelog|release|history|version|changes|whatsnew/i.test(url) ? 'history'
    : /news|blog/i.test(url) ? 'article' : 'page';
  const seq = detectVersionSequence(html);
  const byMajor = new Map<number, typeof valid>();
  for (const s of valid) {
    const m = parts(s.version)[0] || 0;
    if (!byMajor.has(m)) byMajor.set(m, []);
    byMajor.get(m)!.push(s);
  }
  const rawMap = new Map(raw.map((x) => [x.version, x]));
  return valid.map((s) => {
    const c = rawMap.get(s.version);
    const base = bare(s.version).split(/[+-]/)[0];
    const ns = parts(s.version);
    const major = ns[0] || 0;
    const group = byMajor.get(major) || [];
    const ordered = [...group].sort((a, b) => compare(a.version, b.version));
    const higher = valid.filter((x) => compare(x.version, s.version) > 0).length;
    const occurrences = (html.match(new RegExp('(?<![0-9.])' + esc(bare(s.version)) + '(?![0-9.])', 'gi')) || []).length;
    const first = html.toLowerCase().indexOf(bare(s.version).toLowerCase());
    const anchor = prodRe ? [...html.matchAll(prodRe)].some((m) => matches(s.version, 'v' + m[1])) : false;
    const titleAnchor = prod ? new RegExp(esc(prod) + '[\\s-]*v?' + esc(bare(s.version)), 'i').test(title) : false;
    const scopes = new Set<string>(c?.contexts?.map((x: any) => x.scope) || []);
    const paths: string[] = c?.paths || [];
    const pathCounts = new Map<string, number>();
    for (const q of group) {
      const rc = rawMap.get(q.version);
      for (const path of rc?.paths || []) pathCounts.set(path, (pathCounts.get(path) || 0) + 1);
    }
    const dominantPath = [...pathCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    const sameMajorLatest = ordered.at(-1)?.version === s.version;
    return {
      version: s.version, url, source: 'verified-v2', expected: canonical,
      label: bare(s.version) === bare(canonical) ? 2 : matches(s.version, canonical) ? 1 : 0,
      prob: s.prob, major, minor: ns[1] || 0, patch: ns[2] || 0,
      n_seg: base.split('.').length, n_digits_total: (base.match(/\d/g) || []).length,
      has_v: /^v/i.test(s.version) ? 1 : 0,
      is_clean: /^\d+(\.\d+){0,3}$/.test(base) ? 1 : 0,
      is_yearish: /^\d{4}([.-]\d{1,2}){1,2}$/.test(base) ? 1 : 0,
      is_short_major: base.split('.').length === 1 ? 1 : 0,
      scope_dl: scopes.has('download-link') ? 1 : 0,
      scope_structured: scopes.has('structured') ? 1 : 0,
      scope_heading: scopes.has('heading') ? 1 : 0,
      scope_visible: scopes.has('visible') ? 1 : 0,
      scope_noise: scopes.has('noise') ? 1 : 0,
      page_candidate_count: valid.length,
      same_major_count: group.length,
      higher_count: higher,
      rank_pct: valid.length ? higher / valid.length : 0,
      is_global_max: bare(s.version) === bare(globalMax) ? 1 : 0,
      is_same_major_latest: sameMajorLatest ? 1 : 0,
      occurrence_count: occurrences,
      first_position_pct: first >= 0 ? first / Math.max(html.length, 1) : 1,
      scope_count: c?.contexts?.length || 0,
      independent_scope_count: scopes.size,
      product_anchor: anchor ? 1 : 0,
      title_product_anchor: titleAnchor ? 1 : 0,
      product_name_present: prod && (c?.contexts || []).some((x: any) => new RegExp('\\b' + esc(prod) + '\\b', 'i').test(x.text)) ? 1 : 0,
      same_major_path_match: dominantPath && paths.includes(dominantPath) ? 1 : 0,
      same_major_path_share: dominantPath && paths.includes(dominantPath) ? (pathCounts.get(dominantPath) || 0) / Math.max(group.length, 1) : 0,
      same_major_minor_count: new Set(group.map((x) => parts(x.version).slice(0, 2).join('.'))).size,
      sequence_member: seq?.series.some((v) => matches(s.version, v)) ? 1 : 0,
      sequence_latest: seq && matches(s.version, seq.latest) ? 1 : 0,
      page_type_download: pageType === 'download' ? 1 : 0,
      page_type_history: pageType === 'history' ? 1 : 0,
      page_type_article: pageType === 'article' ? 1 : 0,
      page_type_error: pageType === 'error' ? 1 : 0,
    };
  });
}

async function main() {
  const seeds = loadSeeds();
  console.log(`Loaded ${seeds.length} candidate URLs`);
  const stats: Record<string, number> = { total: seeds.length, fetchFail: 0, noCands: 0, noTruth: 0, conflict: 0, truthNotInHtml: 0, usable: 0 };
  const verifiedPages: any[] = [];
  const trainRows: any[] = [];

  let next = 0;
  async function worker() {
    while (next < seeds.length) {
      const item = seeds[next++];
      const id = createHash('sha1').update(item.url).digest('hex').slice(0, 12);
      const { status, html } = await fetchHtml(item.url);
      if (status < 200 || status >= 300 || !html || html.length < 300) { stats.fetchFail++; continue; }
      const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').toLowerCase();
      if (/403 forbidden|404 not found|access denied|just a moment/.test(title)) { stats.fetchFail++; continue; }

      const raw = collectCandidates(html);
      if (raw.length === 0) { stats.noCands++; continue; }

      // Collect independent ground-truth signals
      let authVer: string | null = null;
      let authSource = '';
      const l3 = await queryOfficialEndpoint(item.url).catch(() => null);
      if (l3?.version && isValidVersionStr(l3.version)) { authVer = l3.version; authSource = 'official-endpoint'; }
      if (!authVer && item.registryKey) {
        const reg = await queryRegistry(item.registryKey).catch(() => null);
        if (reg?.version && isValidVersionStr(reg.version)) { authVer = reg.version; authSource = 'registry'; }
      }
      const regexVer = item.versionRegex ? runRegexTruth(html, item.versionRegex) : null;

      // Conflict check between registry/L3 and live regex
      if (authVer && regexVer && !matches(authVer, regexVer)) {
        stats.conflict++;
        continue;
      }

      let truth = authVer || regexVer;
      let truthSource = authVer ? authSource : (regexVer ? 'regex-live' : '');

      if (!truth && item.name) {
        const cands = await discoverRegistry(item.url, { productName: item.name }).catch(() => []);
        const best = pickBestCandidate(cands);
        if (best) {
          if (best.version && isValidVersionStr(best.version)) {
            truth = best.version; truthSource = `discover:${best.source}`;
          } else if (best.source === 'github') {
            const rel = await fetchGithubRelease(best.name).catch(() => null);
            if (rel?.version && isValidVersionStr(rel.version)) {
              truth = rel.version; truthSource = 'discover:github';
            }
          }
        }
      }

      if (!truth) { stats.noTruth++; continue; }

      // Filter candidates via lgb-filter-nodl
      const filterRows = raw.map((c) => buildFilterFeatureRow(c.version, c.contexts.map((x) => x.scope)));
      const probs = await predictFilterBatch(filterRows);
      const scored = raw.map((c, i) => ({ version: c.version, prob: probs[i] }));
      const eligible = scored.filter((s) => Number.isFinite(s.prob) && s.prob > 0.3 && !/^v?\d{4}[-.]\d{2}[-.]\d{2}$/.test(s.version));

      // Verify truth exists in eligible HTML candidates (most specific matching version = canonical)
      const matching = eligible.filter((s) => matches(s.version, truth!));
      if (matching.length === 0) { stats.truthNotInHtml++; continue; }
      const canonical = matching.sort((a, b) => compare(a.version, b.version)).pop()!.version;

      const rankRows = buildRankRows(item.url, item.name, html, scored, raw, canonical);
      if (!rankRows.some((r) => r.label === 2)) { stats.truthNotInHtml++; continue; }

      stats.usable++;
      verifiedPages.push({
        id, name: item.name, url: item.url, canonicalVersion: canonical, truthSource,
        htmlFile: join(HTML_DIR, `${id}.html`), fetchedAt: new Date().toISOString(),
        candidateCount: rankRows.length,
      });
      trainRows.push(...rankRows);
    }
  }

  await Promise.all(Array.from({ length: 12 }, worker));
  writeFileSync('data/verified-dataset.jsonl', verifiedPages.map((p) => JSON.stringify(p)).join('\n') + '\n');
  writeFileSync('data/train4.jsonl', trainRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync('data/train4-manifest.json', JSON.stringify({ ...stats, rows: trainRows.length }, null, 2));
  console.log('Done:', stats, 'rows:', trainRows.length);
}

main();

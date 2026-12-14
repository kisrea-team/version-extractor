// 共享排序特征模块：训练与线上推理共用同一套 58 维结构/归族/页内相对特征与上下文文本构造逻辑，
// 避免训练-推理特征漂移（+3 维脱敏 TF-IDF 由 lgb_predict.py 补齐至 61 维）。
import { detectVersionSequence } from './version-extract';

export interface RankCandidateInput {
  version: string;
  scopes: string[];
  contexts?: Array<{ text: string; scope: string }>;
  tag?: string | null;
  paths?: string[];
}

export interface RankScoredInput {
  version: string;
  prob: number;
}

export const RANK_STRUCTURAL_DIM = 58;
export const RANK_TOTAL_DIM = 61;

export const PRERELEASE_CTX_RE = /\b(?:pre-?release|development\s+release|dev\s+release|unstable|alpha|beta|rc\d*|nightly|canary|snapshot|preview|early\s+access|upcoming|in\s+development|release\s+candidate|testing\s+branch|old\s+stable|legacy\s+release)\b/i;
export const STABLE_CTX_RE = /\b(?:stable\s+release|latest\s+stable|current\s+release|recommended|production\s+release|general\s+availability|\bGA\b|\bLTS\b)\b/i;

export const PREFIX_STOP = new Set([
  'os', 'osx', 'x', 'linux', 'mac', 'macos', 'windows', 'win', 'apple', 'intel', 'amd64', 'x86', 'x86_64', 'arm64', 'arm',
  'version', 'ver', 'v', 'build', 'release', 'releases', 'download', 'downloads', 'stable', 'unstable', 'mainline', 'legacy',
  'archived', 'archive', 'latest', 'current', 'new', 'old', 'all', 'featured', 'changes', 'change', 'changelog', 'blog',
  'pgp', 'installer', 'install', 'file', 'files', 'source', 'sources', 'default', 'none', 'get', 'see', 'read',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'this', 'for', 'the', 'with', 'and', 'or', 'to', 'of', 'in', 'on', 'at', 'from', 'update', 'updated', 'updates',
  '版本', '下载', '更新',
]);

export function rankVersionParts(version: string): number[] {
  const base = version.replace(/^v/i, '').split(/[+-]/)[0];
  return (base.match(/\d+/g) || []).slice(0, 4).map(Number);
}

export function rankVersionCompare(a: string, b: string): number {
  const x = rankVersionParts(a), y = rankVersionParts(b);
  for (let i = 0; i < 4; i += 1) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  }
  return 0;
}

export function rankMatches(a: string, b: string): boolean {
  const x = a.replace(/^v/i, ''), y = b.replace(/^v/i, '');
  return x === y || x.startsWith(y + '.') || y.startsWith(x + '.');
}

export function extractCandidatePrefix(version: string, contexts: Array<{ text: string; scope: string }>): string | null {
  const b = version.replace(/^v/i, '');
  const esc = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b([A-Za-z][A-Za-z0-9_-]{1,20})[\\s/_-]+v?${esc}(?![0-9.])`, 'i');
  const counts = new Map<string, number>();
  for (const ctx of contexts) {
    const m = ctx.text.match(re);
    if (m) {
      const w = m[1].toLowerCase().replace(/[-_]+$/, '');
      if (w.length >= 2 && !PREFIX_STOP.has(w) && !/^\d+$/.test(w)) {
        counts.set(w, (counts.get(w) || 0) + 1);
      }
    }
  }
  if (counts.size === 0) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

export function buildRankCtxTexts(
  html: string,
  scored: RankScoredInput[],
  candidates: RankCandidateInput[],
  productName?: string | null,
): string[] {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  const prod = (productName || '').trim();
  const prodLow = prod.toLowerCase();
  const candMap = new Map(candidates.map((x) => [x.version, x]));
  const prio: Record<string, number> = { 'download-link': 0, title: 1, heading: 2, structured: 3, visible: 4, noise: 5 };
  return scored.map((s) => {
    const c = candMap.get(s.version);
    const ctxs = [...(c?.contexts || [])].sort((a, b) => {
      const pa = prodLow && a.text.toLowerCase().includes(prodLow) ? 0 : 1;
      const pb = prodLow && b.text.toLowerCase().includes(prodLow) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return (prio[a.scope] ?? 9) - (prio[b.scope] ?? 9);
    });
    const best = ctxs[0];
    const clean = (best?.text || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    const scope = best?.scope || c?.scopes?.[0] || 'body';
    return `Product: ${prod} | Title: ${title} | Candidate: ${s.version} | [${scope}] ${clean}`;
  });
}

function locationHrefForRank(html: string): string {
  return html.slice(0, 200000);
}

// Runtime columns must stay in exactly the same order as scripts/train3_lgb.py (FEATS_40 + FEATS_FAMILY_6 + FEATS_REL_12).
export function buildRankFeatureRows(
  html: string,
  scored: RankScoredInput[],
  candidates: RankCandidateInput[],
  productName?: string | null,
  url?: string | null,
): number[][] {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/<[^>]+>/g, ' ');
  const valid = scored.filter((s) => Number.isFinite(s.prob));
  const globalMax = [...valid].sort((a, b) => rankVersionCompare(a.version, b.version)).pop()?.version || '';
  const product = productName?.trim() || '';
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const productRe = product ? new RegExp(escapeRe(product) + '[\\s-]*v?(\\d+(?:\\.\\d+){1,3})', 'gi') : null;
  const sequence = detectVersionSequence(html);
  const candMap = new Map(candidates.map((x) => [x.version, x]));
  const ctxTexts = buildRankCtxTexts(html, valid, candidates, productName);
  const majorGroups = new Map<number, RankScoredInput[]>();
  for (const s of valid) {
    const major = rankVersionParts(s.version)[0] || 0;
    if (!majorGroups.has(major)) majorGroups.set(major, []);
    majorGroups.get(major)!.push(s);
  }
  const famMeta = valid.map((s) => {
    const c = candMap.get(s.version);
    const base = s.version.replace(/^v/i, '').split(/[+-]/)[0];
    return {
      version: s.version,
      major: rankVersionParts(s.version)[0] || 0,
      seg: base.split('.').length,
      yearish: /^\d{4}([.-]\d{1,2}){1,2}$/.test(base),
      tag: c?.tag || null,
      paths: new Set(c?.paths || []),
      scopes: new Set(c?.scopes || []),
      prefix: extractCandidatePrefix(s.version, c?.contexts || []),
    };
  });

  // Precompute page-level statistics for FEATS_REL_12
  const nValid = Math.max(valid.length, 1);
  const probs = valid.map((s) => s.prob);
  const maxProb = probs.length ? Math.max(...probs) : 0;
  const occs = valid.map((s) => {
    const bare = s.version.replace(/^v/i, '');
    return (html.match(new RegExp('(?<![0-9.])' + escapeRe(bare) + '(?![0-9.])', 'gi')) || []).length;
  });
  const maxOcc = Math.max(1, ...(occs.length ? occs : [1]));
  const poss = valid.map((s) => {
    const bare = s.version.replace(/^v/i, '');
    const first = html.toLowerCase().indexOf(bare.toLowerCase());
    return first >= 0 ? first / Math.max(html.length, 1) : 1;
  });
  const minPos = poss.length ? Math.min(...poss) : 0;

  const scopeMaxVersion = (scopeName: string): string | null => {
    let best: string | null = null;
    for (const s of valid) {
      const scs = candMap.get(s.version)?.scopes || [];
      if (scs.includes(scopeName)) {
        if (!best || rankVersionCompare(s.version, best) > 0) best = s.version;
      }
    }
    return best;
  };
  const dlMaxV = scopeMaxVersion('download-link');
  const hdMaxV = scopeMaxVersion('heading');
  const stMaxV = scopeMaxVersion('structured');

  return valid.map((s, idx) => {
    const c = candMap.get(s.version);
    const base = s.version.replace(/^v/i, '').split(/[+-]/)[0];
    const nums = rankVersionParts(s.version);
    const major = nums[0] || 0;
    const group = majorGroups.get(major) || [];
    const sameMajorLatest = [...group].sort((a, b) => rankVersionCompare(a.version, b.version)).pop()?.version || '';
    const higher = valid.filter((x) => rankVersionCompare(x.version, s.version) > 0).length;
    const scopes = new Set(c?.scopes || []);
    const contexts = c?.contexts || [];
    const bare = s.version.replace(/^v/i, '');
    const occurrence = occs[idx];
    const firstPosPct = poss[idx];
    const anchor = productRe ? [...html.matchAll(productRe)].some((m) => rankMatches(s.version, 'v' + m[1])) : false;
    const titleAnchor = product ? new RegExp(escapeRe(product) + '[\\s-]*v?' + escapeRe(bare), 'i').test(title) : false;
    const productPresent = product ? contexts.some((x) => new RegExp('\\b' + escapeRe(product) + '\\b', 'i').test(x.text)) : false;
    const paths = c?.paths || [];
    const pathCounts = new Map<string, number>();
    for (const member of group) {
      const memberPaths = candMap.get(member.version)?.paths || [];
      for (const path of memberPaths) pathCounts.set(path, (pathCounts.get(path) || 0) + 1);
    }
    const dominantPath = [...pathCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    const targetUrl = url || locationHrefForRank(html);
    const pageType = /403 forbidden|404 not found/i.test(title) ? 'error'
      : /download/i.test(targetUrl) ? 'download'
      : /changelog|release|history|version|changes|whatsnew/i.test(targetUrl) ? 'history'
      : /news|blog/i.test(targetUrl) ? 'article' : 'page';

    const a = famMeta[idx];
    let sameScopeMajCnt = 0, nextMajSamePathCnt = 0;
    let samePathCnt = 0, samePathHigher = 0;
    let sameTagCnt = 0;
    let samePrefCnt = 0, samePrefHigher = 0;
    for (const b of famMeta) {
      if (b.yearish !== a.yearish) continue;
      const isHigher = rankVersionCompare(b.version, a.version) > 0;
      let pathOverlap = false;
      for (const p of a.paths) if (b.paths.has(p)) { pathOverlap = true; break; }
      const sharePT = pathOverlap || !!(a.tag && b.tag && a.tag === b.tag);
      if (b.major === a.major + 1 && Math.abs(a.seg - b.seg) <= 1 && sharePT) nextMajSamePathCnt++;
      if (pathOverlap) {
        samePathCnt++;
        if (isHigher) samePathHigher++;
      }
      if (a.tag && b.tag === a.tag) sameTagCnt++;
      if (a.prefix && b.prefix === a.prefix) {
        samePrefCnt++;
        if (isHigher) samePrefHigher++;
      }
      if (b.major === a.major) {
        for (const sc of a.scopes) if (b.scopes.has(sc)) { sameScopeMajCnt++; break; }
      }
    }

    const probRel = s.prob - maxProb;
    const probRankPct = probs.filter((x) => x > s.prob).length / nValid;
    const occRel = occurrence / maxOcc;
    const occRankPct = occs.filter((x) => x > occurrence).length / nValid;
    const posRel = firstPosPct - minPos;
    const posRankPct = poss.filter((x) => x < firstPosPct).length / nValid;
    const sameMajorShare = group.length / nValid;
    const ctxLine = ctxTexts[idx] || '';
    const prereleaseCtx = PRERELEASE_CTX_RE.test(ctxLine) ? 1 : 0;
    const stableCtx = STABLE_CTX_RE.test(ctxLine) ? 1 : 0;
    const isDlLatest = scopes.has('download-link') && dlMaxV !== null && rankVersionCompare(s.version, dlMaxV) === 0 ? 1 : 0;
    const isHeadingLatest = scopes.has('heading') && hdMaxV !== null && rankVersionCompare(s.version, hdMaxV) === 0 ? 1 : 0;
    const isStructuredLatest = scopes.has('structured') && stMaxV !== null && rankVersionCompare(s.version, stMaxV) === 0 ? 1 : 0;

    return [
      s.prob, s.version.startsWith('v') ? 1 : 0, base.split('.').length, (base.match(/\d/g) || []).length,
      nums[0] || 0, nums[1] || 0, nums[2] || 0, /^\d+(\.\d+){0,3}$/.test(base) ? 1 : 0,
      /^\d{4}([.-]\d{1,2}){1,2}$/.test(base) ? 1 : 0, base.split('.').length === 1 ? 1 : 0,
      scopes.has('download-link') ? 1 : 0, scopes.has('structured') ? 1 : 0, scopes.has('heading') ? 1 : 0,
      scopes.has('visible') ? 1 : 0, scopes.has('noise') ? 1 : 0,
      valid.length, group.length, higher, valid.length ? higher / valid.length : 0,
      rankMatches(s.version, globalMax) ? 1 : 0, rankMatches(s.version, sameMajorLatest) ? 1 : 0,
      occurrence, firstPosPct, contexts.length, scopes.size,
      anchor ? 1 : 0, titleAnchor ? 1 : 0, productPresent ? 1 : 0,
      dominantPath && paths.includes(dominantPath) ? 1 : 0,
      dominantPath && paths.includes(dominantPath) ? (pathCounts.get(dominantPath) || 0) / Math.max(group.length, 1) : 0,
      new Set(group.map((x) => rankVersionParts(x.version).slice(0, 2).join('.'))).size,
      sequence?.series.some((v) => rankMatches(s.version, v)) ? 1 : 0,
      sequence && rankMatches(s.version, sequence.latest) ? 1 : 0,
      pageType === 'download' ? 1 : 0, pageType === 'history' ? 1 : 0,
      pageType === 'article' ? 1 : 0, pageType === 'error' ? 1 : 0,
      /(?:-(?:rc|alpha|beta|dev|pre|nightly|snapshot|canary)|\b(?:rc|alpha|beta)\d+)/i.test(bare) ? 1 : 0,
      contexts.some((x) => new RegExp('(?:android|ios|ipados|macos|os\\s*x|windows|win(?:32|64)?|linux|ubuntu|debian|python|node\\.?js|java|jdk|qt|gtk|webkit|chromium|gecko|requires?)\\s+v?' + escapeRe(bare), 'i').test(x.text)) ? 1 : 0,
      contexts.some((x) => /(?:latest|current|stable|released?|download)/i.test(x.text)) ? 1 : 0,
      sameScopeMajCnt,
      nextMajSamePathCnt,
      samePathCnt > 0 && samePathHigher === 0 ? 1 : 0,
      sameTagCnt,
      samePrefCnt,
      samePrefCnt > 0 && samePrefHigher === 0 ? 1 : 0,
      probRel,
      probRankPct,
      occRel,
      occRankPct,
      posRel,
      posRankPct,
      sameMajorShare,
      prereleaseCtx,
      stableCtx,
      isDlLatest,
      isHeadingLatest,
      isStructuredLatest,
    ];
  });
}

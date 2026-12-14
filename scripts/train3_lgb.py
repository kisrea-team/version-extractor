#!/usr/bin/env python3
"""训练页面内版本排序模型 (40 维结构 + 6 维泛化归族 + 12 维页内相对/状态 + 3 维脱敏 TF-IDF = 61 维)
数据源: 人工精标 (data/human-with-ctx.jsonl) + 清洗后 Homebrew 银标 (data/silver-with-ctx.jsonl)
产物:
  - data/lgb-rank3.joblib        (5-seed LambdaRank 集成模型)
  - data/lgb-rank3-cols.joblib   (61 维特征列名)
  - data/lgb-rank3-tfidf.joblib  (脱敏 <VER>/<PROD> TF-IDF + LogisticRegression)
"""
import json
import re
from collections import defaultdict

import joblib
import lightgbm as lgb
import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import KFold

FEATS_40 = [
    'prob', 'has_v', 'n_seg', 'n_digits_total', 'major', 'minor', 'patch',
    'is_clean', 'is_yearish', 'is_short_major',
    'scope_dl', 'scope_structured', 'scope_heading', 'scope_visible', 'scope_noise',
    'page_candidate_count', 'same_major_count', 'higher_count', 'rank_pct',
    'is_global_max', 'is_same_major_latest', 'occurrence_count', 'first_position_pct',
    'scope_count', 'independent_scope_count', 'product_anchor', 'title_product_anchor',
    'product_name_present', 'same_major_path_match', 'same_major_path_share',
    'same_major_minor_count', 'sequence_member', 'sequence_latest',
    'page_type_download', 'page_type_history', 'page_type_article', 'page_type_error',
    'is_prerelease', 'os_context_penalty', 'latest_keyword_anchor',
]
FEATS_FAMILY_6 = [
    'same_scope_maj_cnt', 'next_major_same_path_cnt', 'is_same_path_latest',
    'same_tag_cnt', 'same_prefix_cnt', 'is_same_prefix_latest',
]
FEATS_REL_12 = [
    'prob_rel', 'prob_rank_pct', 'occ_rel', 'occ_rank_pct',
    'pos_rel', 'pos_rank_pct', 'same_major_share',
    'prerelease_ctx', 'stable_ctx',
    'is_dl_latest', 'is_heading_latest', 'is_structured_latest',
]
FEATS_61 = FEATS_40 + FEATS_FAMILY_6 + FEATS_REL_12 + ['txt_prob', 'txt_rel', 'txt_rank']
ENSEMBLE_SEEDS = [42, 102, 202, 302, 402]

PRERELEASE_CTX_RE = re.compile(
    r'\b(?:pre-?release|development\s+release|dev\s+release|unstable|alpha|beta|rc\d*|nightly|canary|snapshot|preview|early\s+access|upcoming|in\s+development|release\s+candidate|testing\s+branch|old\s+stable|legacy\s+release)\b',
    re.I,
)
STABLE_CTX_RE = re.compile(
    r'\b(?:stable\s+release|latest\s+stable|current\s+release|recommended|production\s+release|general\s+availability|\bGA\b|\bLTS\b)\b',
    re.I,
)


def mask_ctx_text(ctx: str) -> str:
    """Mask candidate version and product name to <VER>/<PROD> so TF-IDF learns generalizable context cues."""
    if not ctx:
        return ''
    m_cand = re.search(r'Candidate:\s*(\S+)', ctx)
    bare = re.sub(r'^[vV]', '', m_cand.group(1)) if m_cand else ''
    out = re.sub(r'Candidate:\s*\S+', 'Candidate: <VER>', ctx)
    if bare:
        out = re.sub(r'(?<![0-9.])v?' + re.escape(bare) + r'(?![0-9.])', '<VER>', out, flags=re.I)
    m_prod = re.search(r'Product:\s*([^|]+)\|', out)
    if m_prod:
        pname = m_prod.group(1).strip()
        if len(pname) >= 2:
            out = re.sub(re.escape(pname), '<PROD>', out, flags=re.I)
    return out


def ver_parts(v: str):
    base = re.sub(r'^[vV]', '', v).split('+')[0].split('-')[0]
    nums = [int(x) for x in re.findall(r'\d+', base)[:4]]
    while len(nums) < 4:
        nums.append(0)
    return tuple(nums)


def rank_matches(a: str, b: str) -> bool:
    x = a.lstrip('vV')
    y = b.lstrip('vV')
    return x == y or x.startswith(y + '.') or y.startswith(x + '.')


def enrich_page_rel_features(pages):
    for _, q in pages.items():
        probs = [float(r['prob']) for r in q]
        max_prob = max(probs) if probs else 0.0
        occs = [float(r['occurrence_count']) for r in q]
        max_occ = max(occs) if occs else 1.0
        if max_occ <= 0:
            max_occ = 1.0
        poss = [float(r['first_position_pct']) for r in q]
        min_pos = min(poss) if poss else 0.0
        n = max(len(q), 1)
        dl_max = max((ver_parts(r['version']) for r in q if r.get('scope_dl', 0) == 1), default=None)
        hd_max = max((ver_parts(r['version']) for r in q if r.get('scope_heading', 0) == 1), default=None)
        st_max = max((ver_parts(r['version']) for r in q if r.get('scope_structured', 0) == 1), default=None)
        for r in q:
            p = float(r['prob'])
            o = float(r['occurrence_count'])
            pos = float(r['first_position_pct'])
            vp = ver_parts(r['version'])
            ctx = r.get('ctx_text', '')
            r['prob_rel'] = p - max_prob
            r['prob_rank_pct'] = sum(1 for x in probs if x > p) / n
            r['occ_rel'] = o / max_occ
            r['occ_rank_pct'] = sum(1 for x in occs if x > o) / n
            r['pos_rel'] = pos - min_pos
            r['pos_rank_pct'] = sum(1 for x in poss if x < pos) / n
            r['same_major_share'] = float(r['same_major_count']) / n
            r['prerelease_ctx'] = 1.0 if PRERELEASE_CTX_RE.search(ctx) else 0.0
            r['stable_ctx'] = 1.0 if STABLE_CTX_RE.search(ctx) else 0.0
            r['is_dl_latest'] = 1.0 if (r.get('scope_dl', 0) == 1 and dl_max is not None and vp == dl_max) else 0.0
            r['is_heading_latest'] = 1.0 if (r.get('scope_heading', 0) == 1 and hd_max is not None and vp == hd_max) else 0.0
            r['is_structured_latest'] = 1.0 if (r.get('scope_structured', 0) == 1 and st_max is not None and vp == st_max) else 0.0
            r['masked_ctx'] = mask_ctx_text(ctx)


def load_pages():
    h_rows = [json.loads(l) for l in open('data/human-with-ctx.jsonl', encoding='utf-8') if l.strip()]
    s_rows = [json.loads(l) for l in open('data/silver-with-ctx.jsonl', encoding='utf-8') if l.strip()]
    pages = defaultdict(list)
    for r in h_rows + s_rows:
        pages[r['url']].append(r)
    enrich_page_rel_features(pages)
    human_urls = sorted([u for u, q in pages.items() if q[0]['source'] != 'brew-silver'])
    silver_urls = sorted([u for u, q in pages.items() if q[0]['source'] == 'brew-silver'])
    return pages, human_urls, silver_urls


def make_xy(pages, urls, cols, human_w=1.0):
    xs, ys, gs, ws = [], [], [], []
    for u in urls:
        q = pages[u]
        gs.append(len(q))
        w = human_w if q[0]['source'] != 'brew-silver' else 1.0
        for r in q:
            xs.append([float(r[c]) for c in cols])
            ys.append(int(r['label']) if r['label'] in (1, 2) else 0)
            ws.append(w)
    return np.asarray(xs, dtype=np.float64), np.asarray(ys, dtype=np.int32), gs, np.asarray(ws, dtype=np.float64)


def add_oof_tfidf(pages, train_urls, eval_urls, seed=42):
    arr = np.array(train_urls)
    kf = KFold(n_splits=5, shuffle=True, random_state=seed)
    for itr, iva in kf.split(arr):
        tr_tx = [r['masked_ctx'] for u in arr[itr] for r in pages[u]]
        tr_lb = [1 if r['label'] == 2 else 0 for u in arr[itr] for r in pages[u]]
        vec = TfidfVectorizer(ngram_range=(1, 2), max_features=12000, sublinear_tf=True)
        clf = LogisticRegression(max_iter=500, C=1.0)
        clf.fit(vec.fit_transform(tr_tx), tr_lb)

        va_tx = [r['masked_ctx'] for u in arr[iva] for r in pages[u]]
        probs = clf.predict_proba(vec.transform(va_tx))[:, 1]
        k = 0
        for u in arr[iva]:
            q = pages[u]
            ps = probs[k:k + len(q)]
            k += len(q)
            mx = float(np.max(ps))
            for r, p in zip(q, ps):
                r['txt_prob'] = float(p)
                r['txt_rel'] = float(p) - mx
                r['txt_rank'] = sum(1 for x in ps if x > p) / max(len(q), 1)

    full_tx = [r['masked_ctx'] for u in train_urls for r in pages[u]]
    full_lb = [1 if r['label'] == 2 else 0 for u in train_urls for r in pages[u]]
    vec_full = TfidfVectorizer(ngram_range=(1, 2), max_features=12000, sublinear_tf=True)
    clf_full = LogisticRegression(max_iter=500, C=1.0)
    clf_full.fit(vec_full.fit_transform(full_tx), full_lb)

    for u in eval_urls:
        q = pages[u]
        ps = clf_full.predict_proba(vec_full.transform([r['masked_ctx'] for r in q]))[:, 1]
        mx = float(np.max(ps))
        for r, p in zip(q, ps):
            r['txt_prob'] = float(p)
            r['txt_rel'] = float(p) - mx
            r['txt_rank'] = sum(1 for x in ps if x > p) / max(len(q), 1)

    return vec_full, clf_full


def fit_ensemble(X_tr, y_tr, g_tr, w_tr, seeds=ENSEMBLE_SEEDS):
    models = []
    for sd in seeds:
        m = lgb.LGBMRanker(
            objective='lambdarank', n_estimators=160, learning_rate=0.05,
            num_leaves=31, max_depth=6, min_child_samples=10,
            colsample_bytree=0.8, subsample=0.8, subsample_freq=1,
            reg_lambda=2.0, label_gain=[0, 1, 5], random_state=sd, verbose=-1
        )
        m.fit(X_tr, y_tr, group=g_tr, sample_weight=w_tr)
        models.append(m)
    return models


def predict_ensemble(models, X):
    scores = np.zeros(len(X), dtype=np.float64)
    for m in models:
        scores += m.predict(X)
    return scores / max(len(models), 1)


def eval_qs(pages, urls, scores):
    idx = 0
    strict_hits = 0
    prod_hits = 0
    top3_hits = 0
    mrr = 0.0
    for u in urls:
        q = pages[u]
        sc = scores[idx:idx + len(q)]
        idx += len(q)
        order = np.argsort(-np.asarray(sc))
        gold_vs = [r['version'] for r in q if r['label'] == 2]
        if q[order[0]]['label'] == 2:
            strict_hits += 1
        if any(rank_matches(q[order[0]]['version'], gv) for gv in gold_vs):
            prod_hits += 1
        if any(q[i]['label'] == 2 for i in order[:3]):
            top3_hits += 1
        for rk, i in enumerate(order, 1):
            if q[i]['label'] == 2:
                mrr += 1.0 / rk
                break
    n = max(len(urls), 1)
    return strict_hits, prod_hits, top3_hits, len(urls), strict_hits / n, prod_hits / n, mrr / n


def main():
    pages, human_urls, silver_urls = load_pages()
    print(f"加载数据: 人工 {len(human_urls)} 页 | 银标 {len(silver_urls)} 页")

    # 1. 5 折 OOF 全面评估 (192 个人工精标页)
    arr = np.array(human_urls)
    kf = KFold(n_splits=5, shuffle=True, random_state=42)
    oof_scores = {}
    for fold, (itr, iva) in enumerate(kf.split(arr)):
        tr_u = list(arr[itr]) + silver_urls
        va_u = list(arr[iva])
        add_oof_tfidf(pages, tr_u, va_u, seed=42 + fold)
        X_tr, y_tr, g_tr, w_tr = make_xy(pages, tr_u, FEATS_61, human_w=1.0)
        X_va, _, _, _ = make_xy(pages, va_u, FEATS_61, human_w=1.0)
        models = fit_ensemble(X_tr, y_tr, g_tr, w_tr)
        sc = predict_ensemble(models, X_va)
        idx = 0
        for u in va_u:
            ln = len(pages[u])
            oof_scores[u] = sc[idx:idx + ln]
            idx += ln
    flat_oof = np.concatenate([oof_scores[u] for u in human_urls])
    sh, ph, t3, nh, sacc, pacc, mrr = eval_qs(pages, human_urls, flat_oof)
    print(f"5-Fold OOF ({nh} 页): Strict Top-1 = {sh}/{nh} ({sacc*100:.1f}%) | Prod Top-1 = {ph}/{nh} ({pacc*100:.1f}%) | Top-3 = {t3}/{nh} ({t3/nh*100:.1f}%) | MRR = {mrr:.4f}")

    # 2. 全量训练最终线上模型 (61 维 5-seed 集成)
    all_urls = human_urls + silver_urls
    vec_full, clf_full = add_oof_tfidf(pages, all_urls, [], seed=101)
    X_all, y_all, g_all, w_all = make_xy(pages, all_urls, FEATS_61, human_w=1.0)
    final_models = fit_ensemble(X_all, y_all, g_all, w_all)

    joblib.dump({'models': final_models, 'n_features': len(FEATS_61), 'version': '61d-5seed'}, 'data/lgb-rank3.joblib')
    joblib.dump(FEATS_61, 'data/lgb-rank3-cols.joblib')
    joblib.dump({'vectorizer': vec_full, 'clf': clf_full, 'masked': True}, 'data/lgb-rank3-tfidf.joblib')
    print("已保存线上模型 (61维 5-seed 集成): data/lgb-rank3.joblib, data/lgb-rank3-cols.joblib, data/lgb-rank3-tfidf.joblib")


if __name__ == '__main__':
    main()

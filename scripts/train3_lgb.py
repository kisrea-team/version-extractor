#!/usr/bin/env python3
"""训练页面内版本排序模型 (40 维结构特征 + 6 维泛化归族特征 + 3 维轻量 TF-IDF 上下文特征 = 49 维)
数据源: 人工精标 (data/human-with-ctx.jsonl) + Homebrew 银标 (data/silver-with-ctx.jsonl)
产物:
  - data/lgb-rank3.joblib
  - data/lgb-rank3-cols.joblib
  - data/lgb-rank3-tfidf.joblib
"""
import json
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
FEATS_49 = FEATS_40 + FEATS_FAMILY_6 + ['txt_prob', 'txt_rel', 'txt_rank']


def load_pages():
    h_rows = [json.loads(l) for l in open('data/human-with-ctx.jsonl', encoding='utf-8') if l.strip()]
    s_rows = [json.loads(l) for l in open('data/silver-with-ctx.jsonl', encoding='utf-8') if l.strip()]
    pages = defaultdict(list)
    for r in h_rows + s_rows:
        pages[r['url']].append(r)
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
        tr_tx = [r['ctx_text'] for u in arr[itr] for r in pages[u]]
        tr_lb = [1 if r['label'] == 2 else 0 for u in arr[itr] for r in pages[u]]
        vec = TfidfVectorizer(ngram_range=(1, 2), max_features=12000, sublinear_tf=True)
        clf = LogisticRegression(max_iter=500, C=1.0)
        clf.fit(vec.fit_transform(tr_tx), tr_lb)

        va_tx = [r['ctx_text'] for u in arr[iva] for r in pages[u]]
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

    full_tx = [r['ctx_text'] for u in train_urls for r in pages[u]]
    full_lb = [1 if r['label'] == 2 else 0 for u in train_urls for r in pages[u]]
    vec_full = TfidfVectorizer(ngram_range=(1, 2), max_features=12000, sublinear_tf=True)
    clf_full = LogisticRegression(max_iter=500, C=1.0)
    clf_full.fit(vec_full.fit_transform(full_tx), full_lb)

    for u in eval_urls:
        q = pages[u]
        ps = clf_full.predict_proba(vec_full.transform([r['ctx_text'] for r in q]))[:, 1]
        mx = float(np.max(ps))
        for r, p in zip(q, ps):
            r['txt_prob'] = float(p)
            r['txt_rel'] = float(p) - mx
            r['txt_rank'] = sum(1 for x in ps if x > p) / max(len(q), 1)

    return vec_full, clf_full


def eval_qs(pages, urls, scores):
    idx = 0
    hits = 0
    mrr = 0.0
    for u in urls:
        q = pages[u]
        sc = scores[idx:idx + len(q)]
        idx += len(q)
        order = np.argsort(-np.asarray(sc))
        if q[order[0]]['label'] == 2:
            hits += 1
        for rk, i in enumerate(order, 1):
            if q[i]['label'] == 2:
                mrr += 1.0 / rk
                break
    return hits, len(urls), hits / max(len(urls), 1), mrr / max(len(urls), 1)


def main():
    pages, human_urls, silver_urls = load_pages()
    print(f"加载数据: 人工 {len(human_urls)} 页 | 银标 {len(silver_urls)} 页")

    # 1. 严格留出验证
    rng = np.random.RandomState(42)
    h_shuf = list(human_urls)
    rng.shuffle(h_shuf)
    n_h = len(h_shuf)
    n_te = int(0.15 * n_h)
    n_va = int(0.15 * n_h)
    h_te, h_va, h_tr = h_shuf[:n_te], h_shuf[n_te:n_te + n_va], h_shuf[n_te + n_va:]

    add_oof_tfidf(pages, h_tr + silver_urls, h_va + h_te, seed=42)
    X_tr, y_tr, g_tr, w_tr = make_xy(pages, h_tr + silver_urls, FEATS_49, human_w=1.0)
    X_va, _, _, _ = make_xy(pages, h_va, FEATS_49, human_w=1.0)
    X_te, _, _, _ = make_xy(pages, h_te, FEATS_49, human_w=1.0)

    eval_model = lgb.LGBMRanker(
        objective='lambdarank', n_estimators=160, learning_rate=0.05,
        num_leaves=31, max_depth=6, min_child_samples=10,
        colsample_bytree=0.8, subsample=0.8, subsample_freq=1,
        reg_lambda=2.0, label_gain=[0, 1, 5], random_state=42, verbose=-1
    )
    eval_model.fit(X_tr, y_tr, group=g_tr, sample_weight=w_tr)
    hv, nv, accv, mrrv = eval_qs(pages, h_va, eval_model.predict(X_va))
    h, n, acc, mrr = eval_qs(pages, h_te, eval_model.predict(X_te))
    print(f"留出人工验证 ({nv} 页): Top-1 = {hv}/{nv} ({accv*100:.1f}%) | MRR = {mrrv:.3f}")
    print(f"留出人工测试 ({n} 页): Top-1 = {h}/{n} ({acc*100:.1f}%) | MRR = {mrr:.3f}")

    # 2. 全量训练最终线上模型 (192 人工 + 2003 银标)
    all_urls = human_urls + silver_urls
    vec_full, clf_full = add_oof_tfidf(pages, all_urls, [], seed=101)
    X_all, y_all, g_all, w_all = make_xy(pages, all_urls, FEATS_49, human_w=1.0)

    final_model = lgb.LGBMRanker(
        objective='lambdarank', n_estimators=160, learning_rate=0.05,
        num_leaves=31, max_depth=6, min_child_samples=10,
        colsample_bytree=0.8, subsample=0.8, subsample_freq=1,
        reg_lambda=2.0, label_gain=[0, 1, 5], random_state=42, verbose=-1
    )
    final_model.fit(X_all, y_all, group=g_all, sample_weight=w_all)

    joblib.dump(final_model, 'data/lgb-rank3.joblib')
    joblib.dump(FEATS_49, 'data/lgb-rank3-cols.joblib')
    joblib.dump({'vectorizer': vec_full, 'clf': clf_full}, 'data/lgb-rank3-tfidf.joblib')
    print("已保存线上模型 (49维): data/lgb-rank3.joblib, data/lgb-rank3-cols.joblib, data/lgb-rank3-tfidf.joblib")


if __name__ == '__main__':
    main()

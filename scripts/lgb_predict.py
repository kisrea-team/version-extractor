#!/usr/bin/env python3
"""LightGBM candidate filter and page-ranker inference entry point.

One-shot mode (default):
  stdin: {"mode": "filter"|"rank", "rows": [[...], ...], "ctx_texts": [...] (optional)}
  stdout: {"probs": ...} or {"scores": ...}

Persistent worker mode (--worker):
  Reads one JSON request per line from stdin and writes one JSON response per line to stdout.
  Models are loaded once and kept warm in memory across requests.
"""
import json
import os
import re
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass


def mask_ctx_text(ctx):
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


class ModelCache:
    def __init__(self, base):
        self.base = base
        self._models = {}
        self._tfidf = None
        self._tfidf_loaded = False

    def get_model(self, mode):
        if mode not in self._models:
            import joblib
            if mode == 'rank':
                model_path = os.path.join(self.base, '..', 'data', 'lgb-rank3.joblib')
            else:
                model_path = os.path.join(self.base, '..', 'data', 'lgb-filter-nodl.joblib')
            self._models[mode] = joblib.load(model_path)
        return self._models[mode]

    def get_tfidf(self):
        if not self._tfidf_loaded:
            self._tfidf_loaded = True
            import joblib
            tfidf_path = os.path.join(self.base, '..', 'data', 'lgb-rank3-tfidf.joblib')
            if os.path.exists(tfidf_path):
                self._tfidf = joblib.load(tfidf_path)
        return self._tfidf


def get_expected_dim(model_obj):
    if isinstance(model_obj, dict) and 'models' in model_obj:
        if 'n_features' in model_obj:
            return int(model_obj['n_features'])
        return getattr(model_obj['models'][0], 'n_features_in_', 61)
    return getattr(model_obj, 'n_features_in_', 49)


def predict_rank_obj(model_obj, rank_rows):
    if isinstance(model_obj, dict) and 'models' in model_obj:
        models = model_obj['models']
        acc = None
        for m in models:
            s = m.predict(rank_rows)
            acc = s if acc is None else (acc + s)
        return (acc / max(len(models), 1)).tolist()
    return model_obj.predict(rank_rows).tolist()


def enrich_rank_rows(cache, model_obj, rows, ctx_texts):
    if not rows:
        return rows
    expected_dim = get_expected_dim(model_obj)
    if len(rows[0]) >= expected_dim:
        return rows
    bundle = cache.get_tfidf()
    if not bundle or not ctx_texts or len(ctx_texts) != len(rows):
        return [list(r) + [0.0, 0.0, 0.0] for r in rows]
    vec = bundle['vectorizer']
    clf = bundle['clf']
    texts = [mask_ctx_text(t) for t in ctx_texts] if bundle.get('masked') else ctx_texts
    probs = clf.predict_proba(vec.transform(texts))[:, 1].tolist()
    mx = max(probs) if probs else 0.0
    n = max(len(probs), 1)
    enriched = []
    for r, p in zip(rows, probs):
        rk = sum(1 for x in probs if x > p) / n
        enriched.append(list(r) + [float(p), float(p) - mx, float(rk)])
    return enriched


def handle_payload(cache, payload):
    mode = payload.get('mode', 'filter')
    rows = payload.get('rows', [])
    ctx_texts = payload.get('ctx_texts')
    if mode not in ('filter', 'rank'):
        raise ValueError('unknown mode')
    if not rows:
        return {'scores' if mode == 'rank' else 'probs': []}
    model = cache.get_model(mode)
    if mode == 'rank':
        rank_rows = enrich_rank_rows(cache, model, rows, ctx_texts)
        scores = predict_rank_obj(model, rank_rows)
        if not all(isinstance(score, (int, float)) for score in scores):
            raise ValueError('non-numeric rank score')
        return {'scores': scores}
    probs = model.predict_proba(rows).tolist()
    return {'probs': probs}


def run_worker(cache):
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        try:
            payload = json.loads(raw)
            out = handle_payload(cache, payload)
        except Exception as exc:
            out = {'error': str(exc)}
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + '\n')
        sys.stdout.flush()


def main():
    base = os.path.dirname(os.path.abspath(__file__))
    cache = ModelCache(base)
    if '--worker' in sys.argv:
        run_worker(cache)
        return

    raw = sys.stdin.read().strip()
    if not raw:
        sys.stderr.write('empty-input\n')
        sys.exit(2)
    try:
        payload = json.loads(raw)
        out = handle_payload(cache, payload)
        sys.stdout.write(json.dumps(out, ensure_ascii=False))
    except Exception as exc:
        sys.stderr.write(f'lgb-failed: {exc}\n')
        sys.exit(3)


if __name__ == '__main__':
    main()

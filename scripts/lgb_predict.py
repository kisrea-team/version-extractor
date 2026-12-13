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
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass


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


def enrich_rank_rows(cache, model, rows, ctx_texts):
    if not rows:
        return rows
    expected_dim = getattr(model, 'n_features_in_', 49)
    if len(rows[0]) >= expected_dim:
        return rows
    bundle = cache.get_tfidf()
    if not bundle or not ctx_texts or len(ctx_texts) != len(rows):
        return [list(r) + [0.0, 0.0, 0.0] for r in rows]
    vec = bundle['vectorizer']
    clf = bundle['clf']
    probs = clf.predict_proba(vec.transform(ctx_texts))[:, 1].tolist()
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
        scores = model.predict(rank_rows).tolist()
        if not all(isinstance(score, (int, float)) for score in scores):
            raise ValueError('non-numeric rank score')
        return {'scores': scores}
    probs = model.predict_proba(rows).tolist()
    return {'probs': probs}


def run_worker(cache):
    # Pre-warm models on startup? Lazy-load on first call avoids slowing startup if a model is absent.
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

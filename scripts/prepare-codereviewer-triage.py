"""
Download and stratified-sample Microsoft CodeReviewer Quality Estimation (cls)
for V4 Sys1 Stage-1 binary ordered value pre-training:
  - 1.0 = worth_review (human reviewer left a review comment)
  - 0.0 = low_value (no review comment needed)

Output:
  datasets/codereviewer-qe/triage-stage1-train.jsonl (target 9,000 balanced samples)
  datasets/codereviewer-qe/triage-stage1-val.jsonl   (target 1,000 balanced samples)
"""

from __future__ import annotations

import json
import os
import random
from collections import defaultdict
from huggingface_hub import hf_hub_download

os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")

REPO_ID = "fasterinnerlooper/codereviewer"
RAW_DIR = "datasets/codereviewer-qe/raw"
OUT_TRAIN = "datasets/codereviewer-qe/triage-stage1-train.jsonl"
OUT_VAL = "datasets/codereviewer-qe/triage-stage1-val.jsonl"

CORE_LANGS = ("py", "java", "go", "js", "ts", "rb")
EXCLUDED_MARTIAN_PROJS = ("calcom", "cal.com", "discourse", "grafana", "keycloak", "sentry")

OPTIONS = [
    {
        "label": "worth_review",
        "description": "High incremental review value: likely contains a real functional, security, concurrency, data, or API defect worth deep full-repo inspection",
    },
    {
        "label": "low_value",
        "description": "Low incremental review value: clean, routine, cosmetic, or unlikely to yield a real defect worth deep inspection",
    },
]


def normalize_lang(raw: str | None) -> str:
    s = (raw or "").strip().lower()
    mapping = {
        "python": "py",
        "py": "py",
        "java": "java",
        "go": "go",
        "golang": "go",
        "javascript": "js",
        "js": "js",
        "typescript": "ts",
        "ts": "ts",
        "ruby": "rb",
        "rb": "rb",
    }
    return mapping.get(s, s)


def infer_lang(row: dict) -> str:
    raw_lang = normalize_lang(row.get("lang"))
    if raw_lang:
        return raw_lang
    text = f"{row.get('oldf') or ''}\n{row.get('patch') or ''}"
    if "func " in text and (":=" in text or "package " in text):
        return "go"
    if ("public class " in text or "@Override" in text or "private final " in text) and ";" in text:
        return "java"
    if ("def " in text and ":\n" in text) or "self." in text or "elif " in text:
        return "py"
    if "=>" in text or "const " in text or "module.exports" in text or "interface " in text:
        return "js"
    if ("def " in text and "\nend" in text) or "attr_accessor" in text or "do |" in text:
        return "rb"
    return "other"


def format_sample(row: dict, idx: int) -> dict:
    lang = infer_lang(row)
    patch = str(row.get("patch") or "").strip()
    y = int(row.get("y", 0))

    lines = patch.splitlines()
    adds = sum(1 for ln in lines if ln.startswith("+") and not ln.startswith("+++"))
    dels = sum(1 for ln in lines if ln.startswith("-") and not ln.startswith("---"))

    patch_excerpt = patch[:1200]
    prefix = f"Language: {lang}\nChanged hunk (+{adds}/-{dels})"

    prompt = (
        f"Assess the incremental code review value of inspecting this {lang} diff (+{adds}/-{dels}).\n"
        f"Diff:\n{patch_excerpt}\n"
        f"Does this change likely contain a real defect or risky logic worth deep full-repo inspection?"
    )
    return {
        "pr_id": f"cr-{lang}-{row.get('id', idx)}",
        "task_type": "triage_value",
        "lang": lang,
        "prefix": prefix,
        "prompt": prompt,
        "options": OPTIONS,
        "soft_target": 1.0 if y == 1 else 0.0,
        "label_index": 0 if y == 1 else 1,
    }


def load_buckets(paths: list[str]) -> dict[str, dict[int, list[dict]]]:
    buckets: dict[str, dict[int, list[dict]]] = defaultdict(lambda: {0: [], 1: []})
    for path in paths:
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                row = json.loads(line)
                proj = str(row.get("proj") or "").lower()
                if any(ex in proj for ex in EXCLUDED_MARTIAN_PROJS):
                    continue
                lang = infer_lang(row)
                if lang not in CORE_LANGS:
                    continue
                patch = str(row.get("patch") or "").strip()
                if len(patch) < 20:
                    continue
                y = 1 if int(row.get("y", 0)) == 1 else 0
                buckets[lang][y].append(row)
    return buckets


def sample_balanced(
    buckets: dict[str, dict[int, list[dict]]],
    total_target: int,
    seed: int,
) -> list[dict]:
    rng = random.Random(seed)
    langs = [l for l in CORE_LANGS if min(len(buckets[l][0]), len(buckets[l][1])) > 0]
    for l in langs:
        rng.shuffle(buckets[l][0])
        rng.shuffle(buckets[l][1])

    per_lang_pairs = {l: 0 for l in langs}
    max_pairs = {l: min(len(buckets[l][0]), len(buckets[l][1])) for l in langs}
    target_pairs = total_target // 2
    remaining = target_pairs

    active = list(langs)
    while remaining > 0 and active:
        share = max(1, remaining // len(active))
        next_active = []
        for l in active:
            room = max_pairs[l] - per_lang_pairs[l]
            take = min(room, share, remaining)
            per_lang_pairs[l] += take
            remaining -= take
            if per_lang_pairs[l] < max_pairs[l]:
                next_active.append(l)
        if len(next_active) == len(active) and remaining > 0 and share == 1:
            break
        active = next_active

    # Fill any leftover remainder 1 by 1
    while remaining > 0:
        progressed = False
        for l in langs:
            if per_lang_pairs[l] < max_pairs[l] and remaining > 0:
                per_lang_pairs[l] += 1
                remaining -= 1
                progressed = True
        if not progressed:
            break

    out: list[dict] = []
    idx = 0
    print(f"Sampling target={total_target} -> actual={sum(per_lang_pairs.values())*2}:")
    for l in langs:
        n = per_lang_pairs[l]
        print(f"  {l:5s}: +{n} / -{n} (avail +{len(buckets[l][1])}/-{len(buckets[l][0])})")
        for row in buckets[l][1][:n]:
            out.append(format_sample(row, idx))
            idx += 1
        for row in buckets[l][0][:n]:
            out.append(format_sample(row, idx))
            idx += 1
    rng.shuffle(out)
    return out


def main():
    os.makedirs(RAW_DIR, exist_ok=True)
    train_files = []
    for i in range(4):
        p = hf_hub_download(
            REPO_ID,
            f"quality/cls-train-chunk-{i}.jsonl",
            repo_type="dataset",
            local_dir=RAW_DIR,
        )
        train_files.append(p)
    val_file = hf_hub_download(
        REPO_ID,
        "quality/cls-valid.jsonl",
        repo_type="dataset",
        local_dir=RAW_DIR,
    )

    print("Loading train buckets...")
    train_buckets = load_buckets(train_files)
    train_samples = sample_balanced(train_buckets, total_target=9000, seed=42)

    print("Loading val buckets...")
    val_buckets = load_buckets([val_file])
    val_samples = sample_balanced(val_buckets, total_target=1000, seed=43)

    with open(OUT_TRAIN, "w", encoding="utf-8") as f:
        for s in train_samples:
            f.write(json.dumps(s, ensure_ascii=False) + "\n")
    with open(OUT_VAL, "w", encoding="utf-8") as f:
        for s in val_samples:
            f.write(json.dumps(s, ensure_ascii=False) + "\n")
    print(f"Wrote {len(train_samples)} train -> {OUT_TRAIN}")
    print(f"Wrote {len(val_samples)} val   -> {OUT_VAL}")


if __name__ == "__main__":
    main()

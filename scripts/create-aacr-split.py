#!/usr/bin/env python3
"""Create a deterministic PR-level split for AACR-Bench.

The same PR can occur in both positive_samples.json and negative_samples.json.
This script assigns the PR URL once, then keeps every row for that PR in the
same split to prevent cross-split leakage.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from collections import Counter
from pathlib import Path
from typing import Any


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--dataset",
        type=Path,
        default=Path("aacr-bench-main/dataset"),
        help="Directory containing positive_samples.json and negative_samples.json",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("benchmark-results/aacr-pr-split.json"),
    )
    parser.add_argument("--seed", type=int, default=20261103)
    parser.add_argument("--dev", type=float, default=0.70)
    parser.add_argument("--validation", type=float, default=0.15)
    parser.add_argument("--test", type=float, default=0.15)
    return parser.parse_args()


def load_rows(dataset: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for split_name in ("positive", "negative"):
        path = dataset / f"{split_name}_samples.json"
        with path.open(encoding="utf-8") as handle:
            samples = json.load(handle)
        for index, sample in enumerate(samples):
            rows.append(
                {
                    "source": f"{split_name}_samples.json",
                    "index": index,
                    "label": split_name,
                    "sample": sample,
                }
            )
    return rows


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> None:
    args = parse_args()
    proportions = {"development": args.dev, "validation": args.validation, "test": args.test}
    if any(value < 0 for value in proportions.values()) or abs(sum(proportions.values()) - 1) > 1e-9:
        raise SystemExit("--dev、--validation 和 --test 必须是非负数且总和为 1")

    rows = load_rows(args.dataset)
    prs: dict[str, dict[str, Any]] = {}
    for row in rows:
        sample = row["sample"]
        url = sample["githubPrUrl"]
        current = prs.setdefault(
            url,
            {
                "githubPrUrl": url,
                "repository": "/".join(url.rstrip("/").split("/")[3:5]),
                "sourceCommit": sample["source_commit"],
                "targetCommit": sample["target_commit"],
                "language": sample.get("project_main_language", "unknown"),
                "rows": [],
                "references": [],
                "referenceKeys": set(),
            },
        )
        if (current["sourceCommit"], current["targetCommit"]) != (
            sample["source_commit"],
            sample["target_commit"],
        ):
            raise SystemExit(f"同一 PR 的提交号不一致: {url}")
        current["rows"].append({"source": row["source"], "index": row["index"], "label": row["label"]})
        for comment in sample.get("comments", []):
            if not comment.get("path") or not comment.get("note", "").strip():
                continue
            reference = {
                key: comment[key]
                for key in ("path", "note", "category", "context", "from_line", "to_line")
                if key in comment
            }
            reference_key = tuple(
                str(reference.get(key, ""))
                for key in ("path", "from_line", "to_line", "category", "note")
            )
            if reference_key not in current["referenceKeys"]:
                current["referenceKeys"].add(reference_key)
                current["references"].append(reference)

    total = len(prs)
    target_counts = {
        "development": round(total * proportions["development"]),
        "validation": round(total * proportions["validation"]),
        "test": round(total * proportions["test"]),
    }
    target_counts["test"] = total - target_counts["development"] - target_counts["validation"]

    # Stable hash ordering avoids dependence on filesystem or JSON ordering.
    # First allocate each language proportionally, then fill rounding remainders
    # by largest fractional part so every language is represented in the holdouts.
    by_language: dict[str, list[dict[str, Any]]] = {}
    for item in prs.values():
        by_language.setdefault(item["language"], []).append(item)
    language_counts: dict[str, dict[str, int]] = {}
    remainders: list[tuple[float, str, str]] = []
    for language, items in sorted(by_language.items()):
        language_counts[language] = {}
        for split_name, proportion in proportions.items():
            exact = len(items) * proportion
            count = int(exact)
            language_counts[language][split_name] = count
            remainders.append((exact - count, language, split_name))

    remaining = {
        split_name: target_counts[split_name]
        - sum(counts[split_name] for counts in language_counts.values())
        for split_name in proportions
    }
    for _, language, split_name in sorted(
        remainders,
        key=lambda value: (-value[0], value[1], value[2]),
    ):
        if remaining[split_name] <= 0:
            continue
        allocated = sum(language_counts[language].values())
        if allocated >= len(by_language[language]):
            continue
        language_counts[language][split_name] += 1
        remaining[split_name] -= 1

    if any(remaining.values()):
        raise SystemExit(f"无法完成分层配额: {remaining}")

    assignments: dict[str, list[dict[str, Any]]] = {name: [] for name in proportions}
    for language, items in sorted(by_language.items()):
        ordered = sorted(
            items,
            key=lambda item: hashlib.sha256(
                f"{args.seed}:{item['githubPrUrl']}".encode()
            ).hexdigest(),
        )
        cursor = 0
        for split_name in ("development", "validation", "test"):
            count = language_counts[language][split_name]
            assignments[split_name].extend(ordered[cursor : cursor + count])
            cursor += count

    for items in assignments.values():
        items.sort(key=lambda item: item["githubPrUrl"])

    args.output.parent.mkdir(parents=True, exist_ok=True)
    records_dir = args.output.parent / f"{args.output.stem}-records"
    records_dir.mkdir(parents=True, exist_ok=True)
    split_metadata: dict[str, dict[str, Any]] = {}
    for split_name, items in assignments.items():
        split_metadata[split_name] = {
            "prCount": len(items),
            "rows": sum(len(item["rows"]) for item in items),
            "pullRequests": [],
        }
        for item in items:
            reference_file = f"{split_name}/{hashlib.sha256(item['githubPrUrl'].encode()).hexdigest()}.json"
            reference_path = records_dir / reference_file
            reference_path.parent.mkdir(parents=True, exist_ok=True)
            reference_payload = {
                "format": "aacr-pr-references-v1",
                "split": split_name,
                "githubPrUrl": item["githubPrUrl"],
                "sourceCommit": item["sourceCommit"],
                "targetCommit": item["targetCommit"],
                "references": item["references"],
            }
            with reference_path.open("w", encoding="utf-8") as handle:
                json.dump(reference_payload, handle, ensure_ascii=False, indent=2)
                handle.write("\n")
            split_metadata[split_name]["pullRequests"].append(
                {
                    "githubPrUrl": item["githubPrUrl"],
                    "repository": item["repository"],
                    "sourceCommit": item["sourceCommit"],
                    "targetCommit": item["targetCommit"],
                    "language": item["language"],
                    "referenceFile": reference_file,
                    "referenceSha256": sha256_file(reference_path),
                }
            )

    output = {
        "format": "aacr-pr-split-v2",
        "seed": args.seed,
        "ratios": proportions,
        "source": {
            "positive": "dataset/positive_samples.json",
            "negative": "dataset/negative_samples.json",
            "sha256": {
                "positive": sha256_file(args.dataset / "positive_samples.json"),
                "negative": sha256_file(args.dataset / "negative_samples.json"),
            },
        },
        "policy": "Split by githubPrUrl; all rows for one PR stay in one split.",
        "recordsDirectory": records_dir.name,
        "splits": split_metadata,
    }
    with args.output.open("w", encoding="utf-8") as handle:
        json.dump(output, handle, ensure_ascii=False, indent=2)
        handle.write("\n")

    print(f"写入 {args.output}")
    for name, items in assignments.items():
        print(f"{name}: {len(items)} PR, {sum(len(item['rows']) for item in items)} rows")
        print(f"  languages: {dict(sorted(Counter(item['language'] for item in items).items()))}")


if __name__ == "__main__":
    main()

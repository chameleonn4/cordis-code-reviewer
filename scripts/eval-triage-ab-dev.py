"""
Fast Held-Out Dev A/B Evaluation: Zero-Shot vs Stage-1 Only vs Stage-1 + Stage-2.

Evaluates strictly on the 7 held-out Dev Val PRs (87 files) in
`datasets/martian-offline/runs/dev-v4-counterfactual-triage-val.jsonl`
that were NEVER seen during Stage 2 training.
"""

from __future__ import annotations

import gc
import json
import math
import os
from collections import defaultdict

import torch
from peft import PeftModel
from safetensors.torch import load_file
from transformers.models.qwen3_5.modeling_qwen3_5 import Qwen3_5Model

import sys
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "services", "sys1-engine"))
from train_karpo_v4_triage import (  # noqa: E402
    KarpoValueHelper,
    collate_left_pad,
    compute_binary_auroc,
    compute_ece,
    forward_split,
    load_jsonl,
)

MODEL_PATH = "model/karpo-decision-4B"
VAL_PATH = "datasets/martian-offline/runs/dev-v4-counterfactual-triage-val.jsonl"
STAGE1_DIR = "services/sys1-engine/checkpoints/karpo-4b-v4-stage1"
STAGE2_DIR = "services/sys1-engine/checkpoints/karpo-4b-v4-triage"


def score_model(
    base_lm,
    ro_weight: torch.Tensor,
    split_idx: int,
    val_rows: list[dict],
    val_encoded: list[tuple[torch.Tensor, int, float]],
    pad_token_id: int,
    device: str,
    lora_dir: str | None,
    name: str,
):
    if lora_dir:
        peft_lm = PeftModel.from_pretrained(base_lm, lora_dir, is_trainable=False)
        text_model = peft_lm.get_base_model()
        temp_path = os.path.join(lora_dir, "calibration_temperature.json")
        temp = 1.0
        if os.path.isfile(temp_path):
            with open(temp_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
                temp = float(cfg.get("triage", cfg.get("temperature", 1.0)))
    else:
        peft_lm = None
        text_model = base_lm
        temp = 1.0

    text_model.eval()
    probs_raw: list[float] = []
    probs_cal: list[float] = []

    with torch.no_grad():
        for start in range(0, len(val_encoded), 4):
            batch = val_encoded[start : start + 4]
            input_ids, attn_mask, mpos, _ = collate_left_pad(batch, pad_token_id, device)
            logits_b = forward_split(text_model, input_ids, attn_mask, mpos, ro_weight, split_idx, False)[:, :2]
            p_raw = torch.softmax(logits_b.float(), dim=-1)[:, 0].cpu().tolist()
            p_cal = torch.softmax((logits_b.float() / temp), dim=-1)[:, 0].cpu().tolist()
            probs_raw.extend(p_raw)
            probs_cal.extend(p_cal)

    if peft_lm is not None:
        base_lm = peft_lm.unload()
        del peft_lm
        torch.cuda.empty_cache()

    # Metrics
    auroc_pairs = [(p, 1 if r["soft_target"] >= 0.5 else 0) for p, r in zip(probs_cal, val_rows)]
    auroc = compute_binary_auroc(auroc_pairs)
    brier_raw = sum((p - r["soft_target"]) ** 2 for p, r in zip(probs_raw, val_rows)) / len(val_rows)
    brier_cal = sum((p - r["soft_target"]) ** 2 for p, r in zip(probs_cal, val_rows)) / len(val_rows)
    ece_cal = compute_ece(auroc_pairs)

    # Per-PR Top-50% full-repo Bug Recall (on soft_target == 1.0 bug files)
    by_pr = defaultdict(list)
    for p, r in zip(probs_cal, val_rows):
        by_pr[r["pr_id"]].append((p, r["soft_target"]))
    total_bugs = sum(1 for r in val_rows if r["soft_target"] >= 0.99)
    caught_top50 = 0
    for pr_id, items in by_pr.items():
        ranked = sorted(items, key=lambda x: x[0], reverse=True)
        k = max(1, math.ceil(len(ranked) * 0.5))
        caught_top50 += sum(1 for _, y in ranked[:k] if y >= 0.99)

    # Skip precision & bug leak at threshold p < 0.22 (equiv to P(low_value) > 0.78)
    skipped = [(p, r["soft_target"]) for p, r in zip(probs_cal, val_rows) if p < 0.22]
    skip_cnt = len(skipped)
    skip_clean_noise = sum(1 for _, y in skipped if y == 0.0)
    skip_bug_leaks = sum(1 for _, y in skipped if y >= 0.99)

    print(
        f"{name:<18} | temp={temp:5.2f} | AUROC={auroc:.4f} | Brier={brier_raw:.4f}->{brier_cal:.4f} | "
        f"ECE={ece_cal:.4f} | Top50%_BugRecall={caught_top50}/{total_bugs} ({100*caught_top50/max(1,total_bugs):.1f}%) | "
        f"Skip(p<0.22)={skip_cnt}/{len(val_rows)} (pure0={skip_clean_noise}, bugLeak={skip_bug_leaks})"
    )
    return base_lm


def main():
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16 if device == "cuda" else torch.float32
    helper = KarpoValueHelper(MODEL_PATH, max_prefix_tokens=384)
    val_rows = load_jsonl(VAL_PATH)
    val_encoded = [helper.encode_sample(r) for r in val_rows]
    pad_token_id = helper.tokenizer.pad_token_id if helper.tokenizer.pad_token_id is not None else helper.tokenizer.eos_token_id

    full_model = Qwen3_5Model.from_pretrained(MODEL_PATH, dtype=dtype, attn_implementation="sdpa", low_cpu_mem_usage=True)
    base_lm = full_model.language_model
    if hasattr(full_model, "visual"):
        del full_model.visual
    del full_model
    gc.collect()
    base_lm.to(device)
    base_lm.requires_grad_(False)

    ro_raw = load_file(os.path.join(MODEL_PATH, "readout.safetensors"))["weight"].float().to(device)
    ro_weight = ro_raw[:2].detach()
    split_idx = max(0, len(base_lm.layers) - 6)

    print(f"\n=== Held-Out Dev Val A/B Comparison ({len(val_rows)} files across 7 PRs) ===")
    base_lm = score_model(base_lm, ro_weight, split_idx, val_rows, val_encoded, pad_token_id, device, None, "1. Zero-Shot")
    base_lm = score_model(base_lm, ro_weight, split_idx, val_rows, val_encoded, pad_token_id, device, STAGE1_DIR, "2. Stage-1 Only")
    base_lm = score_model(base_lm, ro_weight, split_idx, val_rows, val_encoded, pad_token_id, device, STAGE2_DIR, "3. Stage-1+Stage-2")


if __name__ == "__main__":
    main()

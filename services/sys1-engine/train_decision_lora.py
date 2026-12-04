"""
Offline Decision-LoRA Calibration Trainer for Qwen3-4B on RTX 5070 Ti (16GB VRAM).

Replicates Agnes Sys1 1.0 decision-calibration training on the Dev split ONLY:
- Extracts answer-position logits over candidate option tokens {A, B, C, ...}
- Optimizes joint calibration loss: L = CrossEntropy + lambda_brier * BrierScore
- Applies cyclic option-order permutation augmentation to eliminate letter/position bias
- Computes held-out Dev validation ECE, Brier Score, and Accuracy before saving LoRA adapter
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
from pathlib import Path

import torch
import torch.nn.functional as F
from peft import LoraConfig, get_peft_model
from transformers import AutoModelForCausalLM, AutoTokenizer

from server import OPTION_LABELS, OptionSpec, _brier_loss, _format_question_suffix


def compute_ece(probs_list: list[float], labels: list[int], n_bins: int = 10) -> float:
    """Expected Calibration Error for binary positive probability."""
    if not probs_list:
        return 0.0
    total = len(probs_list)
    ece = 0.0
    for b in range(n_bins):
        lo = b / n_bins
        hi = (b + 1) / n_bins
        idxs = [i for i, p in enumerate(probs_list) if (lo <= p < hi) or (b == n_bins - 1 and p == 1.0)]
        if not idxs:
            continue
        avg_conf = sum(probs_list[i] for i in idxs) / len(idxs)
        avg_acc = sum(labels[i] for i in idxs) / len(idxs)
        ece += (len(idxs) / total) * abs(avg_conf - avg_acc)
    return ece


def load_samples(path: Path) -> list[dict]:
    samples: list[dict] = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                samples.append(json.loads(line))
    return samples


def eval_split(model, tokenizer, letter_ids, samples: list[dict], max_prefix_tokens: int, device: str) -> dict:
    model.eval()
    correct = 0
    total = 0
    briers: list[float] = []
    ces: list[float] = []
    bin_probs: list[float] = []
    bin_labels: list[int] = []

    with torch.no_grad():
        for ex in samples:
            opts = [OptionSpec(**o) for o in ex["options"]]
            k = len(opts)
            target = int(ex["label_index"])
            prefix_ids = tokenizer(
                ex["prefix"], return_tensors="pt", truncation=True, max_length=max_prefix_tokens
            )["input_ids"].to(device)
            suffix_ids = tokenizer(
                _format_question_suffix(ex["prompt"], opts), return_tensors="pt", add_special_tokens=False
            )["input_ids"].to(device)
            full_ids = torch.cat([prefix_ids, suffix_ids], dim=1)
            out = model(input_ids=full_ids, use_cache=False)
            logits = out.logits[0, -1, :].float()
            opt_ids = [letter_ids[OPTION_LABELS[i]] for i in range(k)]
            probs = F.softmax(logits[opt_ids], dim=-1)

            pred = int(torch.argmax(probs).item())
            if pred == target:
                correct += 1
            total += 1
            ces.append(float(-torch.log(torch.clamp(probs[target], min=1e-8)).item()))
            briers.append(float(_brier_loss(probs, target).item()))
            if k == 2:
                bin_probs.append(float(probs[0].item()))
                bin_labels.append(1 if target == 0 else 0)

    return {
        "n": total,
        "accuracy": correct / max(1, total),
        "ce": sum(ces) / max(1, len(ces)),
        "brier": sum(briers) / max(1, len(briers)),
        "ece": compute_ece(bin_probs, bin_labels) if bin_probs else None,
    }


def main():
    parser = argparse.ArgumentParser(description="Train CE+Brier Decision-LoRA for Sys1 Qwen3-4B")
    parser.add_argument("--model-path", type=str, required=True)
    parser.add_argument("--train-jsonl", type=str, required=True)
    parser.add_argument("--output-dir", type=str, required=True)
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--lr", type=float, default=1.5e-4)
    parser.add_argument("--lora-r", type=int, default=8)
    parser.add_argument("--lora-alpha", type=int, default=16)
    parser.add_argument("--lambda-brier", type=float, default=1.0)
    parser.add_argument("--grad-accum", type=int, default=8)
    parser.add_argument("--max-prefix-tokens", type=int, default=1024)
    parser.add_argument("--val-ratio", type=float, default=0.15)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    random.seed(args.seed)
    torch.manual_seed(args.seed)

    samples = load_samples(Path(args.train_jsonl))
    if len(samples) < 10:
        raise ValueError(f"Need at least 10 calibration samples, got {len(samples)}")

    # Split by PR ID to avoid leaking same-PR hunks between train and val
    pr_ids = sorted({str(s.get("pr_id", i)) for i, s in enumerate(samples)})
    rng = random.Random(args.seed)
    rng.shuffle(pr_ids)
    n_val_prs = max(2, int(len(pr_ids) * args.val_ratio))
    val_pr_set = set(pr_ids[:n_val_prs])
    raw_train = [s for i, s in enumerate(samples) if str(s.get("pr_id", i)) not in val_pr_set]
    val_samples = [s for i, s in enumerate(samples) if str(s.get("pr_id", i)) in val_pr_set]

    # Class-balanced resampling strictly INSIDE train split only (never touches val!)
    buckets: dict[str, list[dict]] = {}
    for s in raw_train:
        key = f"{s.get('task_type', 'gate')}:{s['label_index']}"
        buckets.setdefault(key, []).append(s)
    train_samples: list[dict] = []
    target_per_bucket = {"gate:0": 96, "gate:1": 96, "triage:0": 56, "triage:1": 64, "triage:2": 56}
    for key, items in sorted(buckets.items()):
        want = target_per_bucket.get(key, min(64, len(items)))
        if len(items) >= want:
            train_samples.extend(rng.sample(items, want))
        else:
            reps = want // len(items)
            rem = want % len(items)
            train_samples.extend(items * reps + rng.sample(items, rem))
    rng.shuffle(train_samples)
    val_gate = [s for s in val_samples if s.get("task_type") == "gate" or len(s["options"]) == 2]
    val_triage = [s for s in val_samples if s.get("task_type") == "triage" or len(s["options"]) == 3]

    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16 if device == "cuda" else torch.float32
    print(
        f"[train-lora] raw_train={len(raw_train)} -> balanced_train={len(train_samples)} | "
        f"val={len(val_samples)} (gate={len(val_gate)}, triage={len(val_triage)}) | device={device}"
    )

    tokenizer = AutoTokenizer.from_pretrained(args.model_path, trust_remote_code=True)
    base_model = AutoModelForCausalLM.from_pretrained(
        args.model_path,
        torch_dtype=dtype,
        low_cpu_mem_usage=True,
        device_map={"": 0} if device == "cuda" else None,
        trust_remote_code=True,
    )
    base_model.gradient_checkpointing_enable()

    lora_cfg = LoraConfig(
        r=args.lora_r,
        lora_alpha=args.lora_alpha,
        lora_dropout=0.05,
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj"],
        bias="none",
        task_type="CAUSAL_LM",
    )
    model = get_peft_model(base_model, lora_cfg)
    model.print_trainable_parameters()

    letter_ids = {l: tokenizer.encode(l, add_special_tokens=False)[-1] for l in OPTION_LABELS}

    before = eval_split(model, tokenizer, letter_ids, val_samples, args.max_prefix_tokens, device)
    before_gate = eval_split(model, tokenizer, letter_ids, val_gate, args.max_prefix_tokens, device) if val_gate else None
    before_triage = eval_split(model, tokenizer, letter_ids, val_triage, args.max_prefix_tokens, device) if val_triage else None
    print(f"[train-lora] BEFORE val_all={json.dumps(before)}")
    if before_gate:
        print(f"[train-lora] BEFORE val_gate={json.dumps(before_gate)}")
    if before_triage:
        print(f"[train-lora] BEFORE val_triage={json.dumps(before_triage)}")

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.01)
    best_brier = float("inf")
    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    for epoch in range(1, args.epochs + 1):
        model.train()
        rng.shuffle(train_samples)
        optimizer.zero_grad(set_to_none=True)
        running_loss = 0.0
        steps = 0

        for idx, ex in enumerate(train_samples, start=1):
            opts = [OptionSpec(**o) for o in ex["options"]]
            k = len(opts)
            target = int(ex["label_index"])

            # Option-order permutation augmentation
            perm = list(range(k))
            rng.shuffle(perm)
            perm_opts = [opts[p] for p in perm]
            perm_target = perm.index(target)

            prefix_ids = tokenizer(
                ex["prefix"], return_tensors="pt", truncation=True, max_length=args.max_prefix_tokens
            )["input_ids"].to(device)
            suffix_ids = tokenizer(
                _format_question_suffix(ex["prompt"], perm_opts), return_tensors="pt", add_special_tokens=False
            )["input_ids"].to(device)
            full_ids = torch.cat([prefix_ids, suffix_ids], dim=1)

            out = model(input_ids=full_ids, use_cache=False)
            logits = out.logits[0, -1, :].float()
            opt_ids = [letter_ids[OPTION_LABELS[i]] for i in range(k)]
            probs = F.softmax(logits[opt_ids], dim=-1)

            ce = -torch.log(torch.clamp(probs[perm_target], min=1e-8))
            brier = _brier_loss(probs, perm_target)
            loss = (ce + args.lambda_brier * brier) / args.grad_accum
            loss.backward()
            running_loss += float((ce + args.lambda_brier * brier).item())
            steps += 1

            if idx % args.grad_accum == 0 or idx == len(train_samples):
                torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                optimizer.step()
                optimizer.zero_grad(set_to_none=True)

        val_metrics = eval_split(model, tokenizer, letter_ids, val_samples, args.max_prefix_tokens, device)
        val_gate_m = eval_split(model, tokenizer, letter_ids, val_gate, args.max_prefix_tokens, device) if val_gate else None
        val_triage_m = eval_split(model, tokenizer, letter_ids, val_triage, args.max_prefix_tokens, device) if val_triage else None
        print(
            f"[train-lora] Epoch {epoch}/{args.epochs} | train_loss={running_loss / max(1, steps):.4f} | "
            f"val_all={json.dumps(val_metrics)}"
        )
        if val_gate_m:
            print(f"[train-lora]   val_gate={json.dumps(val_gate_m)}")
        if val_triage_m:
            print(f"[train-lora]   val_triage={json.dumps(val_triage_m)}")
        if val_metrics["brier"] < best_brier:
            best_brier = val_metrics["brier"]
            model.save_pretrained(out_dir)
            with open(out_dir / "calibration_report.json", "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "before": before,
                        "before_gate": before_gate,
                        "before_triage": before_triage,
                        "best_val": val_metrics,
                        "best_val_gate": val_gate_m,
                        "best_val_triage": val_triage_m,
                        "best_epoch": epoch,
                    },
                    f,
                    indent=2,
                )
            print(f"[train-lora] Saved improved Decision-LoRA to {out_dir} (brier={best_brier:.4f})")


if __name__ == "__main__":
    main()

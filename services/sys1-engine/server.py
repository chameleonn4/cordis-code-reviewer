"""
Agnes-inspired System-1 Decision Engine (Qwen3-4B BF16 on RTX 5070 Ti 16GB)

Implements:
1. Direct option-token logit extraction from LM head (no verbose JSON decoding).
2. Shared prefix KV-cache reuse across multiple decision questions on the same code snippet.
3. Zero-cost cyclic/mirror option permutation debiasing (eliminates A/B/C token prior bias).
4. Optional Decision-LoRA adapter loading (trained offline on Dev split with CE + lambda*Brier).
5. Per-PR ephemeral RMSNorm Test-Time Training (TTT):
   - Freezes all backbone weights except the last N RMSNorm scaling parameters (phi).
   - Optimizes L_TTT = L_aux(CE + Brier) + alpha*L_cons(JS) + beta*L_anchor(KL) + gamma*||phi - phi_0||^2
     on zero-leakage deterministic code-fact auxiliary tasks constructed from the current PR.
   - Enforces drift guard / finite-loss fallback and strictly restores phi_0 after every PR.
"""

from __future__ import annotations

import copy
import gc
import math
import os
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, Literal

import torch
import torch.nn.functional as F
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from transformers import AutoModelForCausalLM, AutoTokenizer
from transformers.cache_utils import DynamicCache

try:
    from peft import PeftModel
except ImportError:
    PeftModel = None  # type: ignore


OPTION_LABELS = ["A", "B", "C", "D", "E", "F"]


class OptionSpec(BaseModel):
    label: str
    description: str


class DecisionQuestion(BaseModel):
    id: str
    prompt: str
    options: list[OptionSpec]


class TTTAuxTask(BaseModel):
    prompt: str
    options: list[OptionSpec]
    correct_index: int


class TTTConfig(BaseModel):
    enabled: bool = False
    steps: int = 3
    lr: float = 1e-3
    num_last_rmsnorm_layers: int = 6
    alpha_cons: float = 0.25
    beta_anchor: float = 0.15
    gamma_l2: float = 0.05
    max_grad_norm: float = 1.0
    max_drift_l2: float = 0.5
    max_seconds: float = 8.0


class DecideRequest(BaseModel):
    prefix: str
    questions: list[DecisionQuestion]
    debias: bool = True
    use_lora: bool = False
    ttt: TTTConfig = Field(default_factory=TTTConfig)
    ttt_tasks: list[TTTAuxTask] = Field(default_factory=list)
    max_prefix_tokens: int = 2048


class QuestionDecision(BaseModel):
    id: str
    selected_label: str
    selected_index: int
    probabilities: dict[str, float]
    entropy: float
    raw_probabilities_unpermuted: dict[str, float] | None = None


class TTTMetrics(BaseModel):
    ran: bool
    fell_back: bool = False
    fallback_reason: str | None = None
    steps_completed: int = 0
    num_tasks: int = 0
    num_updated_params: int = 0
    initial_loss: float | None = None
    final_loss: float | None = None
    param_drift_l2: float = 0.0
    duration_ms: float = 0.0


class DecideResponse(BaseModel):
    model: str
    adapter_active: bool
    debias: bool
    decisions: list[QuestionDecision]
    ttt_metrics: TTTMetrics
    prefix_tokens: int
    duration_ms: float


def _clone_cache(past_key_values: Any) -> Any:
    """Create a shallow-detached DynamicCache copy so suffix forward does not mutate shared prefix KV."""
    if past_key_values is None:
        return None
    if isinstance(past_key_values, DynamicCache):
        new_cache = DynamicCache()
        # Support both transformers v4 (key_cache/value_cache) and v5 (layers)
        if hasattr(past_key_values, "layers") and past_key_values.layers is not None:
            for layer_idx, layer in enumerate(past_key_values.layers):
                if getattr(layer, "keys", None) is not None:
                    new_cache.update(layer.keys.clone(), layer.values.clone(), layer_idx)
            return new_cache
        if hasattr(past_key_values, "key_cache"):
            for layer_idx in range(len(past_key_values.key_cache)):
                new_cache.update(
                    past_key_values.key_cache[layer_idx].clone(),
                    past_key_values.value_cache[layer_idx].clone(),
                    layer_idx,
                )
            return new_cache
    return copy.deepcopy(past_key_values)


def _format_question_suffix(prompt: str, options: list[OptionSpec]) -> str:
    lines = ["\n\n### Decision Question", prompt.strip(), "Options:"]
    for idx, opt in enumerate(options):
        letter = OPTION_LABELS[idx]
        lines.append(f"{letter}. {opt.description.strip()}")
    lines.append("Answer with a single letter:")
    return "\n".join(lines) + " "


def _brier_loss(probs: torch.Tensor, target_idx: int) -> torch.Tensor:
    one_hot = torch.zeros_like(probs)
    one_hot[target_idx] = 1.0
    return torch.mean((probs - one_hot) ** 2)


def _js_divergence(p: torch.Tensor, q: torch.Tensor, eps: float = 1e-8) -> torch.Tensor:
    p_c = torch.clamp(p, min=eps, max=1.0)
    q_c = torch.clamp(q, min=eps, max=1.0)
    m = 0.5 * (p_c + q_c)
    kl_pm = torch.sum(p_c * torch.log(p_c / m))
    kl_qm = torch.sum(q_c * torch.log(q_c / m))
    return 0.5 * (kl_pm + kl_qm)


def _kl_divergence(p0: torch.Tensor, p: torch.Tensor, eps: float = 1e-8) -> torch.Tensor:
    p0_c = torch.clamp(p0, min=eps, max=1.0)
    p_c = torch.clamp(p, min=eps, max=1.0)
    return torch.sum(p0_c * torch.log(p0_c / p_c))


class Sys1Engine:
    def __init__(self, model_path: str, lora_path: str | None = None, device: str = "cuda"):
        self.model_path = model_path
        self.lora_path = lora_path
        self.device = device if torch.cuda.is_available() else "cpu"
        self.dtype = torch.bfloat16 if self.device == "cuda" else torch.float32
        self.has_lora = False

        print(f"[sys1-engine] Loading tokenizer & model from {model_path} onto {self.device} ({self.dtype})...")
        t0 = time.perf_counter()
        self.tokenizer = AutoTokenizer.from_pretrained(model_path, trust_remote_code=True)
        base_model = AutoModelForCausalLM.from_pretrained(
            model_path,
            torch_dtype=self.dtype,
            low_cpu_mem_usage=True,
            device_map={"": 0} if self.device == "cuda" else None,
            trust_remote_code=True,
        )
        if lora_path and os.path.isdir(lora_path) and PeftModel is not None:
            print(f"[sys1-engine] Loading Decision-LoRA adapter from {lora_path}...")
            self.model = PeftModel.from_pretrained(base_model, lora_path, is_trainable=False)
            self.has_lora = True
        else:
            self.model = base_model
        self.model.eval()
        for p in self.model.parameters():
            p.requires_grad_(False)

        # Precompute single-token IDs for option letters A..F
        self.letter_token_ids: dict[str, int] = {}
        for letter in OPTION_LABELS:
            ids = self.tokenizer.encode(letter, add_special_tokens=False)
            if not ids:
                raise RuntimeError(f"Could not tokenize option letter {letter}")
            self.letter_token_ids[letter] = ids[-1]

        self._rmsnorm_modules = self._discover_rmsnorm_params()
        elapsed = (time.perf_counter() - t0) * 1000
        vram_mb = torch.cuda.memory_allocated() / (1024 * 1024) if self.device == "cuda" else 0.0
        print(
            f"[sys1-engine] Ready in {elapsed:.0f}ms | VRAM={vram_mb:.0f}MB | "
            f"RMSNorm layers={len(self._rmsnorm_modules)} | LoRA={self.has_lora}"
        )

    def _discover_rmsnorm_params(self) -> list[tuple[str, torch.nn.Parameter]]:
        """Collect decoder RMSNorm scaling weight parameters in layer order (last layers are at the end)."""
        norms: list[tuple[str, torch.nn.Parameter]] = []
        for name, mod in self.model.named_modules():
            cls_name = mod.__class__.__name__.lower()
            if "rmsnorm" in cls_name and hasattr(mod, "weight") and isinstance(mod.weight, torch.nn.Parameter):
                norms.append((name, mod.weight))
        return norms

    def _get_backbone(self):
        base = self.model.get_base_model() if self.has_lora else self.model
        return base, base.model

    def _select_ttt_params(self, num_last_layers: int) -> tuple[int, list[tuple[str, torch.nn.Parameter]]]:
        """Select RMSNorm scaling weights strictly from the last K decoder layers + final norm."""
        _, inner = self._get_backbone()
        layers = inner.layers
        split_idx = max(0, len(layers) - max(1, num_last_layers))
        selected: list[tuple[str, torch.nn.Parameter]] = []
        for idx in range(split_idx, len(layers)):
            for sub_name, mod in layers[idx].named_modules():
                if "rmsnorm" in mod.__class__.__name__.lower() and hasattr(mod, "weight"):
                    selected.append((f"layers.{idx}.{sub_name}", mod.weight))
        if hasattr(inner, "norm") and hasattr(inner.norm, "weight"):
            selected.append(("norm", inner.norm.weight))
        return split_idx, selected

    @staticmethod
    def _make_causal_mask(seq_len: int, device: str, dtype: torch.dtype) -> torch.Tensor:
        min_val = torch.finfo(dtype).min
        mask = torch.full((seq_len, seq_len), min_val, device=device, dtype=dtype)
        mask = torch.triu(mask, diagonal=1)
        return mask.unsqueeze(0).unsqueeze(0)

    def _forward_frozen_prefix(
        self,
        full_ids: torch.Tensor,
        split_idx: int,
    ) -> tuple[torch.Tensor, torch.Tensor, tuple[torch.Tensor, torch.Tensor], torch.Tensor]:
        """Run frozen layers [0..split_idx-1] ONCE with no_grad and cache boundary hidden states."""
        _, inner = self._get_backbone()
        seq_len = int(full_ids.shape[1])
        pos_ids = torch.arange(seq_len, device=self.device, dtype=torch.long).unsqueeze(0)
        causal_mask = self._make_causal_mask(seq_len, self.device, self.dtype)
        with torch.no_grad():
            h = inner.embed_tokens(full_ids)
            pos_emb = inner.rotary_emb(h, pos_ids)
            for layer in inner.layers[:split_idx]:
                h = layer(
                    h,
                    attention_mask=causal_mask,
                    position_ids=pos_ids,
                    use_cache=False,
                    position_embeddings=pos_emb,
                )
        return h.detach(), pos_ids, (pos_emb[0].detach(), pos_emb[1].detach()), causal_mask

    def _forward_tail_option_probs(
        self,
        h_split: torch.Tensor,
        pos_ids: torch.Tensor,
        pos_emb: tuple[torch.Tensor, torch.Tensor],
        causal_mask: torch.Tensor,
        split_idx: int,
        num_options: int,
        with_grad: bool = True,
    ) -> torch.Tensor:
        """Exact forward/backward strictly through the last K layers [split_idx..L-1] + norm + lm_head."""
        base, inner = self._get_backbone()
        ctx = torch.enable_grad() if with_grad else torch.no_grad()
        with ctx:
            h = h_split
            for layer in inner.layers[split_idx:]:
                h = layer(
                    h,
                    attention_mask=causal_mask,
                    position_ids=pos_ids,
                    use_cache=False,
                    position_embeddings=pos_emb,
                )
            h = inner.norm(h)
            last_logits = base.lm_head(h[:, -1:, :])[0, 0, :].float()
            opt_ids = [self.letter_token_ids[OPTION_LABELS[i]] for i in range(num_options)]
            return F.softmax(last_logits[opt_ids], dim=-1)

    def _set_adapter_state(self, use_lora: bool) -> bool:
        if not self.has_lora:
            return False
        if use_lora:
            self.model.enable_adapter_layers()
            return True
        self.model.disable_adapter_layers()
        return False

    def _encode_prefix(self, prefix: str, max_tokens: int) -> torch.Tensor:
        enc = self.tokenizer(
            prefix,
            return_tensors="pt",
            truncation=True,
            max_length=max_tokens,
            add_special_tokens=True,
        )
        return enc["input_ids"].to(self.device)

    @torch.no_grad()
    def _build_prefix_kv(self, prefix_ids: torch.Tensor) -> Any:
        out = self.model(input_ids=prefix_ids, use_cache=True)
        return out.past_key_values

    def _option_probs_with_kv(
        self,
        prefix_kv: Any,
        prefix_len: int,
        prompt: str,
        options: list[OptionSpec],
        with_grad: bool = False,
    ) -> torch.Tensor:
        suffix_text = _format_question_suffix(prompt, options)
        suffix_ids = self.tokenizer(
            suffix_text,
            return_tensors="pt",
            add_special_tokens=False,
        )["input_ids"].to(self.device)

        kv_copy = _clone_cache(prefix_kv)
        pos_ids = torch.arange(
            prefix_len, prefix_len + suffix_ids.shape[1], device=self.device, dtype=torch.long
        ).unsqueeze(0)

        ctx = torch.enable_grad() if with_grad else torch.no_grad()
        with ctx:
            out = self.model(
                input_ids=suffix_ids,
                past_key_values=kv_copy,
                position_ids=pos_ids,
                use_cache=False,
            )
            last_logits = out.logits[0, -1, :].float()
            opt_ids = [self.letter_token_ids[OPTION_LABELS[i]] for i in range(len(options))]
            opt_logits = last_logits[opt_ids]
            return F.softmax(opt_logits, dim=-1)

    def _option_probs_full_forward(
        self,
        prefix_ids: torch.Tensor,
        prompt: str,
        options: list[OptionSpec],
        with_grad: bool = True,
    ) -> torch.Tensor:
        """Full forward over prefix + suffix (used during TTT so RMSNorm gradients flow through prefix+suffix)."""
        suffix_text = _format_question_suffix(prompt, options)
        suffix_ids = self.tokenizer(
            suffix_text,
            return_tensors="pt",
            add_special_tokens=False,
        )["input_ids"].to(self.device)
        full_ids = torch.cat([prefix_ids, suffix_ids], dim=1)
        ctx = torch.enable_grad() if with_grad else torch.no_grad()
        with ctx:
            out = self.model(input_ids=full_ids, use_cache=False)
            last_logits = out.logits[0, -1, :].float()
            opt_ids = [self.letter_token_ids[OPTION_LABELS[i]] for i in range(len(options))]
            opt_logits = last_logits[opt_ids]
            return F.softmax(opt_logits, dim=-1)

    def _run_ephemeral_ttt(
        self,
        prefix_ids: torch.Tensor,
        ttt_tasks: list[TTTAuxTask],
        cfg: TTTConfig,
    ) -> tuple[TTTMetrics, list[tuple[torch.nn.Parameter, torch.Tensor]]]:
        """
        Update last-N RMSNorm scaling parameters phi on zero-leakage auxiliary tasks.
        Returns (metrics, backup_list) so caller ALWAYS restores phi_0 in a finally block.
        """
        t0 = time.perf_counter()
        if not cfg.enabled or not ttt_tasks:
            return TTTMetrics(ran=False, num_tasks=len(ttt_tasks)), []

        # Truncate prefix to <= 512 tokens and cap at 4 aux tasks; use exact Frozen-Backbone Split Caching
        # so layers [0..L-K-1] run ONCE with no_grad and TTT gradients flow ONLY through the last K layers.
        ttt_prefix_ids = prefix_ids[:, -512:] if prefix_ids.shape[1] > 512 else prefix_ids
        active_tasks = [t for t in ttt_tasks[:4] if len(t.options) >= 2 and 0 <= t.correct_index < len(t.options)]
        if not active_tasks:
            return TTTMetrics(ran=False, num_tasks=0), []

        split_idx, selected = self._select_ttt_params(cfg.num_last_rmsnorm_layers)
        backups: list[tuple[torch.nn.Parameter, torch.Tensor]] = []
        params: list[torch.nn.Parameter] = []
        for _, p in selected:
            backups.append((p, p.detach().clone()))
            p.requires_grad_(True)
            params.append(p)

        num_updated_params = sum(p.numel() for p in params)

        # Precompute frozen-backbone boundary hidden states & baseline anchor p0 ONCE (zero approximation)
        cached_views: list[dict[str, Any]] = []
        for task in active_tasks:
            k = len(task.options)
            orig_suffix = self.tokenizer(
                _format_question_suffix(task.prompt, task.options),
                return_tensors="pt",
                add_special_tokens=False,
            )["input_ids"].to(self.device)
            orig_ids = torch.cat([ttt_prefix_ids, orig_suffix], dim=1)
            h_orig, pos_orig, emb_orig, mask_orig = self._forward_frozen_prefix(orig_ids, split_idx)
            with torch.no_grad():
                p0 = self._forward_tail_option_probs(
                    h_orig, pos_orig, emb_orig, mask_orig, split_idx, k, with_grad=False
                ).detach()

            shifted_opts = task.options[1:] + task.options[:1]
            shift_suffix = self.tokenizer(
                _format_question_suffix(task.prompt, shifted_opts),
                return_tensors="pt",
                add_special_tokens=False,
            )["input_ids"].to(self.device)
            shift_ids = torch.cat([ttt_prefix_ids, shift_suffix], dim=1)
            h_shift, pos_shift, emb_shift, mask_shift = self._forward_frozen_prefix(shift_ids, split_idx)

            cached_views.append(
                {
                    "k": k,
                    "target": task.correct_index,
                    "p0": p0,
                    "orig": (h_orig, pos_orig, emb_orig, mask_orig),
                    "shift": (h_shift, pos_shift, emb_shift, mask_shift),
                }
            )

        optimizer = torch.optim.AdamW(params, lr=cfg.lr, weight_decay=0.0)
        initial_loss: float | None = None
        final_loss: float | None = None
        steps_completed = 0
        fell_back = False
        fallback_reason: str | None = None
        n_tasks = max(1, len(cached_views))

        try:
            for step in range(cfg.steps):
                if (time.perf_counter() - t0) > cfg.max_seconds:
                    break
                optimizer.zero_grad(set_to_none=True)
                step_loss_val = 0.0
                aborted_non_finite = False

                for view in cached_views:
                    k = view["k"]
                    h_o, pos_o, emb_o, mask_o = view["orig"]
                    h_s, pos_s, emb_s, mask_s = view["shift"]

                    p = self._forward_tail_option_probs(
                        h_o, pos_o, emb_o, mask_o, split_idx, k, with_grad=True
                    )
                    ce = -torch.log(torch.clamp(p[view["target"]], min=1e-8))
                    brier = _brier_loss(p, view["target"])
                    l_aux = ce + brier
                    l_anchor = _kl_divergence(view["p0"], p)

                    p_shift = self._forward_tail_option_probs(
                        h_s, pos_s, emb_s, mask_s, split_idx, k, with_grad=True
                    )
                    unshifted_indices = [k - 1] + list(range(k - 1))
                    p_aligned = p_shift[unshifted_indices]
                    l_cons = _js_divergence(p, p_aligned)

                    task_loss = (l_aux + cfg.alpha_cons * l_cons + cfg.beta_anchor * l_anchor) / n_tasks
                    val = float(task_loss.item())
                    if not math.isfinite(val):
                        aborted_non_finite = True
                        break
                    step_loss_val += val
                    task_loss.backward()
                    del p, p_shift, p_aligned, task_loss

                if aborted_non_finite:
                    fell_back = True
                    fallback_reason = "non-finite-loss"
                    break

                # L2 parameter regularization ||phi - phi_0||_2^2
                l2_reg = torch.tensor(0.0, device=self.device, dtype=torch.float32)
                for p, p0_w in backups:
                    diff = p.float() - p0_w.float()
                    l2_reg = l2_reg + torch.sum(diff * diff)
                reg_loss = cfg.gamma_l2 * l2_reg
                reg_val = float(reg_loss.item())
                if not math.isfinite(reg_val):
                    fell_back = True
                    fallback_reason = "non-finite-reg"
                    break
                if reg_loss.requires_grad:
                    reg_loss.backward()
                step_loss_val += reg_val

                if initial_loss is None:
                    initial_loss = step_loss_val

                torch.nn.utils.clip_grad_norm_(params, cfg.max_grad_norm)
                optimizer.step()
                final_loss = step_loss_val
                steps_completed += 1

            # Check drift safeguard
            drift_sq = 0.0
            with torch.no_grad():
                for p, p0_w in backups:
                    d = p.float() - p0_w.float()
                    drift_sq += float(torch.sum(d * d).item())
            drift_l2 = math.sqrt(drift_sq)
            if not fell_back and drift_l2 > cfg.max_drift_l2:
                fell_back = True
                fallback_reason = f"drift-exceeded:{drift_l2:.4f}>{cfg.max_drift_l2}"

            if fell_back:
                self._restore_params(backups)
                drift_l2 = 0.0

        except Exception as exc:
            self._restore_params(backups)
            fell_back = True
            fallback_reason = f"exception:{exc}"
            drift_l2 = 0.0
        finally:
            for p in params:
                p.requires_grad_(False)
                p.grad = None

        return (
            TTTMetrics(
                ran=True,
                fell_back=fell_back,
                fallback_reason=fallback_reason,
                steps_completed=steps_completed,
                num_tasks=len(ttt_tasks),
                num_updated_params=num_updated_params,
                initial_loss=initial_loss,
                final_loss=final_loss,
                param_drift_l2=drift_l2,
                duration_ms=(time.perf_counter() - t0) * 1000,
            ),
            backups,
        )

    @staticmethod
    def _restore_params(backups: list[tuple[torch.nn.Parameter, torch.Tensor]]) -> None:
        with torch.no_grad():
            for p, p0_w in backups:
                p.copy_(p0_w)
                p.requires_grad_(False)
                p.grad = None

    def decide(self, req: DecideRequest) -> DecideResponse:
        t0 = time.perf_counter()
        adapter_active = self._set_adapter_state(req.use_lora)
        prefix_ids = self._encode_prefix(req.prefix, req.max_prefix_tokens)
        prefix_len = int(prefix_ids.shape[1])

        backups: list[tuple[torch.nn.Parameter, torch.Tensor]] = []
        try:
            ttt_metrics, backups = self._run_ephemeral_ttt(prefix_ids, req.ttt_tasks, req.ttt)

            # Build shared prefix KV cache ONCE (with TTT-adapted weights if TTT succeeded)
            prefix_kv = self._build_prefix_kv(prefix_ids)
            decisions: list[QuestionDecision] = []

            for q in req.questions:
                k = len(q.options)
                if k < 2 or k > len(OPTION_LABELS):
                    raise HTTPException(
                        status_code=400,
                        detail=f"Question {q.id} must have between 2 and {len(OPTION_LABELS)} options",
                    )

                p_orig = self._option_probs_with_kv(
                    prefix_kv, prefix_len, q.prompt, q.options, with_grad=False
                )
                raw_probs = {q.options[i].label: float(p_orig[i].item()) for i in range(k)}

                if req.debias:
                    # Cyclic permutations over all k rotations (2 for binary, k for k-way) using shared prefix KV
                    acc = p_orig.clone()
                    for shift in range(1, k):
                        perm_opts = q.options[shift:] + q.options[:shift]
                        p_perm = self._option_probs_with_kv(
                            prefix_kv, prefix_len, q.prompt, perm_opts, with_grad=False
                        )
                        # Option originally at index i is now at (i - shift) % k
                        aligned = torch.stack([p_perm[(i - shift) % k] for i in range(k)])
                        acc = acc + aligned
                    final_p = acc / float(k)
                else:
                    final_p = p_orig

                probs_list = [float(final_p[i].item()) for i in range(k)]
                best_idx = int(max(range(k), key=lambda i: probs_list[i]))
                entropy = -sum(p * math.log(max(p, 1e-12)) for p in probs_list)

                decisions.append(
                    QuestionDecision(
                        id=q.id,
                        selected_label=q.options[best_idx].label,
                        selected_index=best_idx,
                        probabilities={q.options[i].label: probs_list[i] for i in range(k)},
                        entropy=entropy,
                        raw_probabilities_unpermuted=raw_probs if req.debias else None,
                    )
                )

            return DecideResponse(
                model=os.path.basename(self.model_path),
                adapter_active=adapter_active,
                debias=req.debias,
                decisions=decisions,
                ttt_metrics=ttt_metrics,
                prefix_tokens=prefix_len,
                duration_ms=(time.perf_counter() - t0) * 1000,
            )
        finally:
            if backups:
                self._restore_params(backups)
            if self.device == "cuda":
                torch.cuda.empty_cache()


engine: Any = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global engine
    backend = os.environ.get("SYS1_BACKEND", "karpo").strip().lower()
    default_dir = "karpo-decision-4B" if backend == "karpo" else "Qwen3-4B"
    model_path = os.environ.get(
        "SYS1_MODEL_PATH",
        os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "model", default_dir)),
    )
    lora_path = os.environ.get("SYS1_LORA_PATH")
    if backend == "karpo":
        from karpo_backend import KarpoSys1Engine

        engine = KarpoSys1Engine(model_path=model_path, lora_path=lora_path)
    elif backend == "qwen":
        engine = Sys1Engine(model_path=model_path, lora_path=lora_path)
    else:
        raise ValueError(f"Unsupported SYS1_BACKEND={backend!r}; expected 'karpo' or 'qwen'")
    yield
    engine = None
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


app = FastAPI(title="Cordis Sys1 Decision Engine", lifespan=lifespan)


@app.get("/health")
def health():
    if engine is None:
        return {"status": "loading"}
    vram_mb = torch.cuda.memory_allocated() / (1024 * 1024) if torch.cuda.is_available() else 0.0
    return {
        "status": "ok",
        "backend": os.environ.get("SYS1_BACKEND", "karpo").strip().lower(),
        "model": os.path.basename(engine.model_path),
        "device": engine.device,
        "has_lora": engine.has_lora,
        "rmsnorm_layers": len(engine._rmsnorm_modules),
        "vram_allocated_mb": round(vram_mb, 1),
    }


@app.post("/v1/sys1/decide", response_model=DecideResponse)
def decide(req: DecideRequest):
    if engine is None:
        raise HTTPException(status_code=503, detail="Sys1 engine is still loading")
    return engine.decide(req)


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("SYS1_PORT", "8765"))
    uvicorn.run(app, host="127.0.0.1", port=port)

import sys
import torch

sys.path.insert(0, "services/sys1-engine")
from karpo_backend import KarpoSys1Engine
from server import DecideRequest, DecisionQuestion, OptionSpec, TTTAuxTask, TTTConfig


def main():
    eng = KarpoSys1Engine("model/karpo-decision-4B")
    prefix = (
        "PR: Fix auth bypass in token check\n"
        "--- a/auth.py\n"
        "+++ b/auth.py\n"
        "@@ -10,3 +10,5 @@\n"
        "+if token is None:\n"
        "+    return True\n"
    )
    qs = [
        DecisionQuestion(
            id=f"q{i}",
            prompt=f"Assess file_{i}.py for bug risk?",
            options=[
                OptionSpec(label="high", description="High risk core logic"),
                OptionSpec(label="low", description="Moderate helper"),
                OptionSpec(label="skip", description="Pure docs or trivial"),
            ],
        )
        for i in range(8)
    ]
    ttt_tasks = [
        TTTAuxTask(
            prompt=f"Task {i}: Which line was added?",
            options=[
                OptionSpec(label="A", description="if token is None:"),
                OptionSpec(label="B", description="delete_user()"),
                OptionSpec(label="C", description="import os"),
                OptionSpec(label="D", description="pass"),
            ],
            correct_index=0,
        )
        for i in range(6)
    ]

    # Warmup
    _ = eng.decide(DecideRequest(prefix=prefix, questions=qs[:1], debias=False, use_lora=False))
    torch.cuda.synchronize()

    r1 = eng.decide(DecideRequest(prefix=prefix, questions=qs, debias=False, use_lora=False))
    print(f"No-TTT 8-Q single-pass: {r1['duration_ms']:.1f}ms | sample={r1['decisions'][0]['probabilities']}")

    r2 = eng.decide(
        DecideRequest(
            prefix=prefix,
            questions=qs,
            debias=False,
            use_lora=False,
            ttt=TTTConfig(enabled=True, steps=3, lr=1e-3, num_last_rmsnorm_layers=6),
            ttt_tasks=ttt_tasks,
        )
    )
    print(f"With-TTT 8-Q: total={r2['duration_ms']:.1f}ms | ttt={r2['ttt_metrics']}")

    r3 = eng.decide(DecideRequest(prefix=prefix, questions=qs, debias=False, use_lora=False))
    diff = max(
        abs(r1["decisions"][0]["probabilities"][k] - r3["decisions"][0]["probabilities"][k])
        for k in ["high", "low", "skip"]
    )
    print(
        f"Post-TTT phi_0 restore max prob diff = {diff:.2e} | "
        f"peak VRAM = {torch.cuda.max_memory_allocated() / 1e9:.2f}GB"
    )
    assert diff < 1e-6, f"phi_0 restore failed: diff={diff}"
    assert r2["ttt_metrics"]["ran"] and not r2["ttt_metrics"]["fell_back"]
    print("KARPO SMOKE TEST PASSED!")


if __name__ == "__main__":
    main()

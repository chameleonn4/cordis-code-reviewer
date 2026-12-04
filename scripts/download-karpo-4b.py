"""Download MachinePulseAI/karpo-decision-4B into ./model/karpo-decision-4B via mirror (Xet disabled for stability)."""
import os
import time
from pathlib import Path

os.environ["HF_ENDPOINT"] = os.environ.get("HF_ENDPOINT", "https://hf-mirror.com")
os.environ["HF_HUB_DISABLE_XET"] = "1"

from huggingface_hub import snapshot_download

ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / "model" / "karpo-decision-4B"
TARGET.mkdir(parents=True, exist_ok=True)

print(f"[download] Downloading MachinePulseAI/karpo-decision-4B -> {TARGET} (endpoint={os.environ['HF_ENDPOINT']}, xet=off)")
t0 = time.perf_counter()
snapshot_download(
    repo_id="MachinePulseAI/karpo-decision-4B",
    local_dir=str(TARGET),
    max_workers=4,
)
print(f"[download] Done in {time.perf_counter() - t0:.1f}s -> {TARGET}")

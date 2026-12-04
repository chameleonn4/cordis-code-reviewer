"""Download Qwen3-4B into ./model/Qwen3-4B using hf-mirror (China mirror)."""
import os
import time
from pathlib import Path

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_ENABLE_HF_TRANSFER", "1")

from huggingface_hub import snapshot_download

ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / "model" / "Qwen3-4B"
TARGET.mkdir(parents=True, exist_ok=True)

print(f"[download] Downloading Qwen/Qwen3-4B via {os.environ['HF_ENDPOINT']} -> {TARGET}")
t0 = time.perf_counter()
snapshot_download(
    repo_id="Qwen/Qwen3-4B",
    local_dir=str(TARGET),
    resume_download=True,
    max_workers=4,
)
print(f"[download] Done in {time.perf_counter() - t0:.1f}s -> {TARGET}")

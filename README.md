# Cordis × Agnes Dual-System Self-Evolving Code Reviewer

基于 **Cordis 插件微内核** 与 **快慢双系统自演化架构（System 1 本地原生决策小脑 × System 2 深度推理大脑 × Per-PR RMSNorm TTT × 系统级 RSI）** 的全仓库 PR 代码审查系统。

在 **Martian Offline Code Review Benchmark（50 个真实多语言 GitHub PR / 173 条专家黄金评论，涵盖 TypeScript / Python / Go / Ruby / Java）+ 16 个 Clean PR 客观负样本** 上完成严格零泄露盲测消融：
- **V3 高召回与双系统温度校准演进（标签 `v3-pre-test-freeze`）**：通过 High-Recall 大脑提示词、PR 跨文件变更全景图（PR Change Map）、两阶段 `BM25 → karpo-4B find_relevant` 检索与局部 Hunk 门控，**`V3-BASE` 将 Frozen Test Core Recall 从 V2 `M1` 的 `30.3%` 大幅推高至 `52.6%`（`+22.4pp`, 95% CI `[+11.9pp, +32.9pp]`）、Core F1 提升至 `37.6%`**；叠加 `flash-linear-attention` 加速与区分度主导+1维温度缩放的 `karpo-decision-4B` 小脑后，**`V3-FAST` 在保持 Strict F1 全场最高 `38.2%` / Core F1 `36.5%` 的同时实现 Brain Tokens `-22.4%`、P50 净耗时 `-15.8%`（`41.0s`）、Brier `0.2192`**，**`V3-COEVOLVED` 进一步实现精确率 `41.2%` 与 Clean 零误报率 `87.5% (7/8)`**（完整报告见 [reports/martian-v3-ablation-report.md](reports/martian-v3-ablation-report.md)）。
- **V2 基线双系统消融**：相比全仓库纯大脑（`M1`），引入原生双向判别式决策模型 **`MachinePulseAI/karpo-decision-4B`** 作为本地小脑后，在 Frozen Test 集上实现 **单 PR 净耗时 `-51.5% ~ -52.7%`、Brain LLM Token 节省 `-47.8% ~ -47.9%`（均通过 2,000 次配对 Bootstrap 95% 置信区间统计显著性检验）**，同时 **Strict F1 最高达 `38.5%`（`M2`）、Core Precision 最高达 `65.2%`（`M4`，误报直降 79.5%）**。

---

## 核心架构

```mermaid
flowchart LR
    PR["GitHub PR Diff + Bare Repo Snapshot"] --> TTT["Zero-Leakage Per-PR TTT Tasks"]
    PR --> S1["System 1 本地小脑<br/>karpo-decision-4B (BF16, 8.1GB VRAM)<br/>单前向批量 Readout + 6L 校准 + 分层缓存 RMSNorm TTT"]
    TTT -.->|"3-Step 临时自适应 (PR 后严格还原 φ₀)"| S1
    S1 -->|"skip (0 Brain Tokens)"| DROP["直接跳过低风险文件"]
    S1 -->|"diff-only (中风险)"| BRAIN["System 2 深度审查大脑<br/>ReviewBrainAgent (bcilite, 并发 10)"]
    S1 -->|"full-repo (高风险)"| REPO["RepoContextRetrieverService<br/>完整文件 + 跨文件导入定义 + 同模块调用方"]
    REPO --> BRAIN
    BRAIN --> L1["L1 确定性证据校验<br/>EvidenceVerifierService"]
    L1 --> L2["L2 System 1 概率门控<br/>P(RealBug) 校准打分与排序"]
    L2 --> OUT["Top-N 高信噪比审查评论"]
    OUT -.->|"仅在 Dev 集闭环演化"| RSI["RsiEvolverService<br/>bcilab-pro (TCP AIMD 并发 4) + 台账门控"]
    RSI -.->|"冻结 spec-v2"| BRAIN
```

### 关键工程亮点
1. **Cordis 声明式插件装配**：所有核心能力（`RepoContextRetrieverService`、`Sys1DecisionService`、`ReviewBrainAgent`、`EvidenceVerifierService`、`DualSystemOrchestratorService`、`JudgeLLMService`、`MartianEvaluationService`、`RsiEvolverService`）均以 Cordis Service/Plugin 通过 [packages/core/cordis.yml](packages/core/cordis.yml) 装配，支持独立隔离上下文与生命周期清理。
2. **原生双向判别式决策小脑（`karpo-decision-4B`）**：裁剪视觉塔后常驻显存仅 **8.13 GB**（RTX 5070 Ti 16 GB），复现 `karpo-joint-preview-v1` 双向全注意力掩码与 fp32 Readout 批量打分，**8 题单前向仅 `359 ms`**（无自回归解码），并通过顶层 6 层（`layers 26..31`）冻结 Readout 校准微调 + 分层缓存梯度检查点 3 步 RMSNorm TTT（`0/32` 回退，PR 后 `φ₀` 误差 `0.00e+00`）实现无截断全量校准显著领先同参数语言模型 `Qwen3-4B`。
3. **全仓库跨文件符号与调用链检索**：[RepoContextRetrieverService](packages/core/src/plugins/services/repo-context-retriever.ts) 基于裸仓库浅克隆（`--filter=blob:none --depth=2`），通过 `git show` 与有界同模块 `git grep` 无锁并发提取完整 Head 文件、跨文件导入定义与调用方片段，由 System 1 动态路由按需触发。
4. **LLM TCP AIMD 自适应并发与净耗时度量**：[LLMService](packages/core/src/plugins/services/llm.ts) 共享协调器实现 429 乘性降速（`4→2→1`）、`300–800ms` 错峰唤醒防惊群与加性恢复；并通过等待区间并集归并（`mergeWaitIntervalsDuration`）精确扣除 429/瞬断退避，输出真实净耗时。

---

## V3 高召回与温度校准 Frozen Test 盲测消融（33 PR，标签 `v3-pre-test-freeze`，严格 0% 泄露）

采用拉丁方 PR 级交错配对运行，完整统计与 2,000 次配对 Bootstrap 95% 置信区间见 [reports/martian-v3-ablation-report.md](reports/martian-v3-ablation-report.md)，冻结规格见 [packages/core/specs/spec-v3-karpo-rsi.frozen.json](packages/core/specs/spec-v3-karpo-rsi.frozen.json)。

| 实验组 | 配置说明 | Core P | Core R | **Core F1** | Strict F1 | ΔCore Recall vs V2 M1 (95% CI) | Clean 零误报率 | P50 净耗时 | Brain Tokens (vs V3-BASE) | Brier ↓ / AUROC ↑ |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **V2 M1** | V2 全仓库纯大脑参考基线 | 37.1% | 30.3% | 33.3% | 33.6% | 基线 | 50.0% (4/8) | — | 43,987 | — |
| **V3-BASE** | High-Recall 大脑 + PR Change Map + 全仓库（无小脑） | 29.2% | **52.6%** | **37.6%** | 38.0% | **+22.4pp** `[+11.9pp, +32.9pp]` | 25.0% (2/8) | 48.7s | 56,958 (基线) | — |
| **V3-FAST** | High-Recall + 温度校准 `karpo-4B` + `find_relevant`（无 TTT） | 37.5% | 35.5% | **36.5%** | **38.2%** | +5.3pp `[-7.1pp, +17.7pp]` | 62.5% (5/8) | **41.0s (-15.8%)** | **44,203 (-22.4%)** | **0.2192** / 0.6250 |
| **V3-COEVOLVED** | 校准 `karpo-4B` + 共享 PR TTT + Dev 5-Fold CV 冻结规格 | **41.2%** | 27.6% | 33.1% | 36.2% | -2.6pp `[-11.5pp, +5.6pp]` | **87.5% (7/8)** | 50.9s | **45,329 (-20.4%)** | 0.2431 / 0.6112 |

---

## V2 Frozen Test 盲测消融结果（33 PR，严格 0% 泄露）

完整实验报告与 2,000 次 PR 级配对 Bootstrap 95% 置信区间见 [reports/martian-v2-ablation-report.md](reports/martian-v2-ablation-report.md)。

### 1. 效率收益对比（以全仓库纯大脑 `M1` 为基线）
| 实验组 | 配置说明 | 单 PR 平均净耗时 | **净耗时降幅 vs M1 (95% CI)** | 单 PR 平均 Brain Tokens | **Token 节省率 vs M1 (95% CI)** | TTT 均值 / 回退 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **M0** | 纯 Diff 大脑（无仓库检索、无小脑） | `34.9s` | `-32.0%` [-62.6%, +37.6%] | `21,549` | `-51.0%` [-53.7%, -48.0%] | — |
| **M1** | 全仓库跨文件纯大脑（无小脑） | `51.4s` | 基线 (0.0%) | `43,987` | 基线 (0.0%) | — |
| **M2** | 全仓库 + `karpo-4B` 零样本小脑 | **`24.9s`** | **`-51.5%`** `[-68.5%, -21.1%]` | **`22,959`** | **`-47.8%`** `[-52.6%, -42.2%]` | — |
| **M3** | 全仓库 + `karpo-4B` 6L 校准小脑 | **`24.3s`** | **`-52.7%`** `[-69.4%, -25.1%]` | **`22,922`** | **`-47.9%`** `[-50.8%, -44.4%]` | — |
| **M4** | 全仓库 + `karpo-4B` 6L + TTT + RSI | `47.0s` | `-8.5%` [-57.0%, +87.6%] | **`24,344`** | **`-44.7%`** `[-48.3%, -40.3%]` | `3.12s (0/32)` |
| **M4-LLM** | 全仓库 + `Qwen3-4B` LoRA + TTT + RSI | `40.8s` | `-20.6%` [-64.4%, +73.9%] | `20,069` | `-54.4%` [-60.0%, -50.2%] | `1.98s (0/32)` |

### 2. 缺陷检出质量与无截断全量 L1 校准对比
| 实验组 | Core P | Core R | **Core F1** | Core F0.5 | **Strict F1** | Clean 零误报率 | 校准样本 N | **ECE ↓** | **Brier ↓** | **AUROC ↑** |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **M0** | 38.2% | 27.6% | 32.1% | 35.5% | 35.0% | 62.5% (5/8) | 0 | — | — | — |
| **M1** | 37.1% | **30.3%** | 33.3% | 35.5% | 33.6% | 50.0% (4/8) | 0 | — | — | — |
| **M2** | 47.7% | 27.6% | **35.0%** | 41.7% | **38.5%** | 87.5% (7/8) | 109 | 0.2284 | 0.2715 | 0.6747 |
| **M3** | 55.2% | 21.1% | 30.5% | 41.7% | 34.0% | 50.0% (4/8) | 92 | 0.1935 | 0.2416 | **0.6863** |
| **M4** | **65.2%** | 19.7% | 30.3% | **44.6%** | 34.1% | 87.5% (7/8) | 64 | **0.1697** | **0.2275** | 0.6738 |
| **M4-LLM** | 53.1% | 22.4% | 31.5% | 41.7% | 33.3% | **100.0% (8/8)** | 74 | 0.3559 | 0.3593 | 0.5965 |

---

## 快速开始与复现指南

### 1. 环境准备与测试（无需 API Key）
```powershell
pnpm install
cd packages/core
..\..\node_modules\.bin\tsc.cmd
..\..\node_modules\.bin\tsc.cmd -p tsconfig.check.json
.\node_modules\.bin\vitest.cmd run
```

### 2. 准备 Martian 基准与 66 PR 裸仓库快照
```powershell
node scripts/prepare-martian-dataset.mjs
node scripts/fetch-martian-repos.mjs
```

### 3. 启动本地 System 1 决策服务（`karpo-decision-4B` 或 `Qwen3-4B`）
```powershell
# 启动原生双向决策模型 karpo-decision-4B（支持 base / calibrated 实时切换）
$env:SYS1_BACKEND='karpo'
$env:SYS1_MODEL_PATH='D:\小型CordisAgent实践\cordis-code-reviewer\model\karpo-decision-4B'
$env:SYS1_LORA_PATH='D:\小型CordisAgent实践\cordis-code-reviewer\services\sys1-engine\checkpoints\karpo-4b-cal-v1'
services\sys1-engine\.venv\Scripts\python.exe -u services\sys1-engine\server.py
```

### 4. Dev 集校准微调、RSI 演化与 Frozen Test 消融复现
```powershell
# 1) Dev 集顶层 6 层早停校准训练（严格 0% Test 泄露）
services\sys1-engine\.venv\Scripts\python.exe -u services\sys1-engine\train_karpo_calibrator.py `
  --model model/karpo-decision-4B `
  --data datasets/martian-offline/runs/dev-cal-v2.jsonl `
  --extra-gate-data datasets/martian-offline/runs/dev-cal.jsonl `
  --out services/sys1-engine/checkpoints/karpo-4b-cal-v1 `
  --epochs 12 --patience 3 --split-idx 26 --lr-lora 4e-5 --grad-accum 16

# 2) Dev 集 RSI 演化
cd packages/core
node --expose-internals --import tsx scripts/rsi-evolve.ts --arm M4 --rounds 2 --run-id rsi-dev-v2-karpo --concurrency 10

# 3) V2 Frozen Test 消融与配对 Bootstrap 报告生成
node --expose-internals --import tsx scripts/benchmark-martian.ts --arm M2 --split test --run-id test-v2-m2 --concurrency 10
node --expose-internals --import tsx scripts/benchmark-martian.ts --arm M4 --split test --run-id test-v2-m4 --spec specs/spec-v2-karpo-rsi.frozen.json --concurrency 10
cd ..\..
node scripts/summarize-ablation.mjs --prefix test-v2 --mode v2 --out reports/martian-v2-ablation-report.md

# 4) V3 Dev 5-Fold CV 阈值校准、PR 级拉丁方交错 Frozen Test 与报告生成
node scripts/tune-thresholds-dev-cv.mjs --report datasets/martian-offline/runs/dev-v3-coevolved-untrunc.json --spec datasets/martian-offline/runs/rsi/v3-dual-loop/best-spec.json --out-spec packages/core/specs/spec-v3-karpo-rsi.frozen.json
node --expose-internals --import tsx packages/core/scripts/benchmark-martian.ts --interleaved V3-BASE,V3-FAST,V3-COEVOLVED --split test --run-prefix test-v3 --coevolved-spec packages/core/specs/spec-v3-karpo-rsi.frozen.json --concurrency 10
node scripts/summarize-v3-ablation.mjs --out reports/martian-v3-ablation-report.md
```

---

## 目录结构
- `packages/core/src/plugins/services/repo-context-retriever.ts`：全仓库跨文件符号与调用链检索服务
- `packages/core/src/plugins/services/sys1-decision.ts`：System 1 决策客户端与三级路由/门控插件
- `packages/core/src/plugins/agents/review-brain-agent.ts`：System 2 单次聚焦深度缺陷审查大脑插件
- `packages/core/src/plugins/services/dual-system-orchestrator.ts`：双系统编排器与净耗时归并引擎
- `packages/core/src/plugins/services/llm.ts`：支持 TCP AIMD 乘性降速与错峰唤醒的共享 LLM 调度服务
- `packages/core/src/plugins/services/martian-evaluation.ts`：Martian 语义去重、异构裁判与无截断校准评测服务
- `packages/core/src/plugins/services/rsi-evolver.ts`：Dev 集故障诊断与台账门控 RSI 演化服务
- `packages/core/specs/spec-v2-karpo-rsi.frozen.json`：冻结的 V2 Dev RSI 最优审查策略
- `packages/core/specs/spec-v3-karpo-rsi.frozen.json`：冻结的 V3 Dev 5-Fold CV 校准与 RSI 最优审查策略
- `services/sys1-engine/`：Python FastAPI 决策推理引擎（`karpo_backend.py` / `server.py` / `train_karpo_calibrator.py`）
- `scripts/tune-thresholds-dev-cv.mjs`：Dev 集 PR 级 5-Fold 交叉验证阈值与分诊联合校准脚本
- `scripts/summarize-v3-ablation.mjs`：V3 Frozen Test 2,000 次配对 Bootstrap 汇总脚本
- `reports/martian-v2-ablation-report.md`：Frozen Test V2 完整 6 组消融实验报告
- `reports/martian-v3-ablation-report.md`：Frozen Test V3 完整消融实验与 V2/V3 对比报告

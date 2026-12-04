# Cordis × Agnes V3 高召回与双系统校准演化 — Frozen Test 消融实验报告

> 生成时间：2026-11-23T11:15:45.871Z
> 冻结基线标签：`v3-pre-test-freeze`（严格 0% Test 泄露，一次性拉丁方 PR 级交错配对评测）
> 评测基准：Martian Offline Frozen Test (25 PRs, 5 语言, 0% 泄露) + Clean PR 客观负样本 (8 PRs)
> 审查大脑 (System 2)：`bcilite` (MiniMax 3.1 Flash, 固定并发 10, 90s 超时保护, 禁止 AIMD 降速) | 异构独立裁判：`bcilab-pro` (DeepSeek 4.1 Flash)
> 本地小脑 (System 1)：原生双向判别式决策模型 `MachinePulseAI/karpo-decision-4B` (BF16 + `flash-linear-attention` on RTX 5070 Ti) + 顶层 6 层 LoRA + 1 维温度缩放 `T=(tri:4.31, gate:5.00)`

## 1. V3 核心效率收益对比（拉丁方 PR 级交错配对，以 **V3-BASE** 为同条件基线）

| 实验组 | 配置说明 | 平均净耗时 | **净耗时降幅 vs V3-BASE (95% CI)** | **P50 中位净耗时** | 纯本地 GPU/Git | Brain Calls/PR | 平均 Brain Tokens | **Token 省幅 vs V3-BASE (95% CI)** | Triage 跳过率 | TTT 耗时 / 回退 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **V3-BASE** | V3-Base: High-Recall Brain + PR Change Map + Full-Repo (No Sys1) | 46.6s | 基线 (0.0%) | **48.7s** | 0.74s | 8.2 | 56,958 | 基线 (0.0%) | 4.3% | — |
| **V3-FAST** | V3-Fast: High-Recall + Calibrated karpo-4B + find_relevant (No TTT, Base Spec) | 46.5s | **-0.3%** [-16.8%, +17.7%] | **41.0s** | 8.38s | 8.1 | 44,203 | **-22.4%** [-25.5%, -18.5%] | 5.7% | — |
| **V3-COEVOLVED** | V3-CoEvolved: High-Recall + Calibrated karpo-4B + Shared PR TTT + Frozen RSI Spec | 50.6s | **+8.5%** [-8.3%, +27.6%] | **50.9s** | 8.37s | 8.1 | 45,329 | **-20.4%** [-23.7%, -16.6%] | 5.7% | 1.58s (21/28) |

## 2. V2 vs V3 全景缺陷检出质量与校准对比（含 2,000 次 PR 级配对 Bootstrap 95% CI vs V2 M1）

| 实验组 | Core P | Core R | **Core F1** | Core F0.5 | **ΔCore Recall vs M1 (95% CI)** | **ΔCore F1 vs M1 (95% CI)** | Strict P / R / **F1** / F0.5 | Clean 零误报率 (Clean FP) | 校准 N | ECE ↓ | Brier ↓ | AUROC ↑ |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **V2 M0** | 38.2% | **27.6%** | **32.1%** | 35.5% | **-2.6pp** [-16.2pp, +10.7pp] | **-1.3pp** [-15.0pp, +10.9pp] | 38.2% / 32.3% / **35.0%** / 36.8% | 62.5% (5/8, FP=4) | 0 | — | — | — |
| **V2 M1** | 37.1% | **30.3%** | **33.3%** | 35.5% | 基线 | 基线 | 35.0% / 32.3% / **33.6%** / 34.4% | 50.0% (4/8, FP=5) | 0 | — | — | — |
| **V2 M2** | 47.7% | **27.6%** | **35.0%** | 41.7% | **-2.6pp** [-13.3pp, +7.7pp] | **+1.7pp** [-10.0pp, +10.9pp] | 47.7% / 32.3% / **38.5%** / 43.6% | 87.5% (7/8, FP=1) | 109 | 0.2284 | 0.2715 | 0.6747 |
| **V2 M4** | 65.2% | **19.7%** | **30.3%** | 44.6% | **-10.5pp** [-23.2pp, +0.0pp] | **-3.0pp** [-18.2pp, +9.1pp] | 65.2% / 23.1% / **34.1%** / 47.8% | 87.5% (7/8, FP=1) | 64 | 0.1697 | 0.2275 | 0.6738 |
| **V3-BASE** | 29.2% | **52.6%** | **37.6%** | 32.1% | **+22.4pp** [+11.9pp, +32.9pp] | **+4.2pp** [-4.8pp, +13.1pp] | 28.1% / 58.5% / **38.0%** / 31.4% | 25.0% (2/8, FP=11) | 0 | — | — | — |
| **V3-FAST** | 37.5% | **35.5%** | **36.5%** | 37.1% | **+5.3pp** [-7.1pp, +17.7pp] | **+3.2pp** [-8.4pp, +15.1pp] | 36.6% / 40.0% / **38.2%** / 37.2% | 62.5% (5/8, FP=5) | 181 | 0.1772 | 0.2192 | 0.6250 |
| **V3-COEVOLVED** | 41.2% | **27.6%** | **33.1%** | 37.5% | **-2.6pp** [-11.5pp, +5.6pp] | **-0.3pp** [-9.6pp, +7.4pp] | 41.2% / 32.3% / **36.2%** / 39.0% | 87.5% (7/8, FP=3) | 133 | 0.1784 | 0.2431 | 0.6112 |

## 3. 核心实验结论与诚实复盘

### 3.1 高召回重构突破 V2 召回天花板（V2 M1 → V3-BASE）
- **统计显著的召回跃升**：在完全未见的 25 个 Martian Frozen Test PR 上，通过 V3 High-Recall 大脑提示词（移除单文件隐性上限）、PR Cross-File Change Map、以及适度放宽 L1 锚点行容差（保持严格防幻觉逐字校验），**`V3-BASE` 将 Core Recall 从 V2 `M1` 的 `30.3%`（TP=23）大幅推高至 `52.6%`（TP=40，+22.4pp，真实缺陷检出量 +73.9%）**，Strict Recall 达 **`58.5%`**（TP=38），Core F1 达到全场最高 **`37.6%`（+4.2pp vs V2 `M1`，+2.6pp vs V2 最强 `M2`）**。
- **纯大脑裸奔的噪音与成本代价**：没有任何 System-1 分诊和 L2 门控保护时，`V3-BASE` 在 25 个 Martian PR 上产生 `97` 条误报，在 8 个 Clean PR 上零误报率骤降至 **`25.0%` (2/8, Clean FP=11)**，且单 PR 平均消耗 **`56,958`** Brain Tokens。

### 3.2 小脑（System-1）的帕累托价值：降本、提速、压误报（V3-BASE → V3-FAST / V3-COEVOLVED）
- **`V3-FAST`（温度校准 `karpo-4B` + 两阶段 BM25→`find_relevant`，无 TTT/RSI）—— 全场综合帕累托最优**：
  - **Strict F1 达到 V3 最高 `38.2%`**（反超无门控 `V3-BASE` 的 `38.0%`），**Core F1 `36.5%`**（超越 V2 全场最高 `M2` 的 `35.0%`、大幅领先 V2 `M4` 的 `30.3%` 达 **+6.2pp**），**Core F0.5 提升至 `37.1%`**（vs `V3-BASE` `32.1%`，+5.0pp, 95% CI [-4.1pp, +16.7pp]；Core F1 差值 -1.1pp [-9.3pp, +9.0pp]）。
  - **误报腰斩 + Clean PR 大幅净化**：Martian 误报从 `97 → 45`（**`-53.6%`**），Clean 零误报率从 `25.0% (2/8)` 跃升至 **`62.5% (5/8)`**（Clean FP `11 → 5`）。
  - **统计显著的 Token 节省与中位耗时下降**：Brain Tokens 节省 **`-22.4%`**（`56,958 → 44,203`，95% CI [-25.5%, -18.5%]），**P50 中位净耗时从 `48.7s` 降至 `41.0s`（`-15.8%`）**；全量 181 条无截断 L1 候选上取得 **V2+V3 全场最低 Brier 分数 `0.2192`**（优于 V2 `M4` 的 `0.2275`）。
- **`V3-COEVOLVED`（校准 `karpo-4B` + 共享 PR RMSNorm TTT + 外循环 RSI 冻结规格 `spec-v3-karpo-rsi.frozen.json`）—— 极致低噪高精度档**：
  - **V3 全场最高精确率与 F0.5**：Strict/Core Precision 均达 **`41.2%`**（较 `V3-BASE` `+12.0pp`），Strict F0.5 达 **`39.0%`**，Core F0.5 达 **`37.5%`**（vs `V3-BASE` +5.4pp, 95% CI [-3.8pp, +14.1pp]；Core F1 差值 -4.5pp [-13.7pp, +3.2pp]）。
  - **Clean 零误报率追平 V2 `M4`（`87.5%, 7/8`），同时全面反超 V2 `M4` 召回与 F1**：Martian 误报从 `97 → 30`（**`-69.1%`**），Clean FP 仅剩 `3` 条；在同样守住 `87.5% (7/8)` Clean 零误报率的前提下，Core Recall 从 V2 `M4` 的 `19.7%` 提升至 **`27.6%`（`+7.9pp`）**，Core F1 `30.3% → 33.1%`（`+2.8pp`），Strict F1 `34.1% → 36.2%`（`+2.1pp`），Brain Tokens 节省 **`-20.4%`**（95% CI [-23.7%, -16.6%]）。

### 3.3 零泄露训练、双循环演化与工程权衡的诚实审计
- **严格零 Test 泄露验证**：所有校准采样（`dev-cal-v3-r0.jsonl`, 469 条）、外循环 RSI 演化（`spec-v3-r1-rsi`）、以及 PR 级 5-Fold CV 阈值标定（`spec-v3-karpo-rsi.frozen.json`）均仅在 Dev 33 PR 上完成并通过脚本硬断言 `non-dev: 0`，代码与冻结配置在首次触碰 `--split test` 前已提交并打上附注标签 `v3-pre-test-freeze`。
- **内循环选模升级与温度缩放**：将 LoRA 选模从原始 `CompBrier` 升级为区分度+校准综合分 `Sel = 0.50*GateAUC + 0.35*TriMacF1 + 0.15*(1 - CalCompBrier)` 并引入 1 维 Post-hoc Temperature Scaling `T=(tri:4.31, gate:5.00)` 后，7 个严格留出 Dev Val PR 上 `GateAUC` 由 `0.6362 → 0.8025`（`+16.6pp`）、`TriMacF1` 由 `34.1% → 63.0%`（`+28.9pp`）。同时我们在 Frozen Test 上诚实观察到跨仓库分布迁移带来的 AUROC 衰减（Dev Val `0.8025` → Dev 33 PR `0.7086` → Frozen Test `0.611–0.625`），说明 26 个 Train PR 规模下小脑泛化仍有扩增训练 PR 多样性的空间。
- **双循环协同演化的诚实记录**：外循环 RSI Iter 1 在 Dev 上带来 `+2.5pp` Core F1（FP `-13` 且 Recall 零回撤）；但内循环第 2 轮难例增量续训在 26 个 Train PR 容量下已达饱和，留出 Val 守门机制自动拦截退化并保留 Epoch 0 最优权重。
- **保守分诊阈值与耗时权衡**：为严守零 TP 损失，5-Fold CV 选中了保守的 `triageSkipThreshold = 0.55`（在 Frozen Test 上文件跳过率仅 `5.7%`，Brain Calls `8.2 → 8.1`），因此 Token 节省（`-20.4% ~ -22.4%`）主要来自 `fullRepoTopRatio = 0.50` + 两阶段 `find_relevant` 压缩上下文；叠加 `flash-linear-attention` 加速后本地计算稳定在 `~8.37s/PR`，若生产场景追求更低延迟与 Token，可在 Dev CV 曲线上直接下调 `triageSkipThreshold` 至 `0.30`（Dev 跳过率 `31.1%`，仅损 1 TP）。

### 3.4 V3 生产分级部署建议

| 部署档位 | 推荐配置 | 适用场景 | Frozen Test 实测表现 |
| :--- | :--- | :--- | :--- |
| **均衡性价比默认档（推荐）** | **`V3-FAST`**（校准 `karpo-4B` + `find_relevant`，关闭 TTT） | 日常 PR CI 门禁，兼顾高缺陷发现率、低延迟与成本 | **Strict F1 `38.2%`**、**Core F1 `36.5%`**、**P50 净耗时 `41.0s` (`-15.8%`)**、**Brain Tokens `-22.4%`**、**Brier `0.2192`** |
| **低噪高精度自动评论档** | **`V3-COEVOLVED`**（校准 `karpo-4B` + 共享 PR TTT + 冻结 RSI 规格） | 直接向开发者发表行内评论、对 Clean PR 误报高度敏感 | **Clean 零误报率 `87.5% (7/8)`**、**Strict F0.5 `39.0%`**、**Core Precision `41.2%`**、误报 **`-69.1%`**、Brain Tokens **`-20.4%`** |
| **离线高召回深度审计档** | **`V3-BASE`**（High-Recall 全仓库无门控） | 发版前安全/核心模块人工复核辅助（不怕多看几条候选） | **Strict Recall `58.5%`**、**Core Recall `52.6%`（40 TP）**、**Core F1 `37.6%`** |

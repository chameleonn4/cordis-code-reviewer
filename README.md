# Cordis × Agnes 双系统代码审查 Agent

一个基于 **Cordis 插件微内核** 与 **快慢双系统协同架构** 的多语言 Pull Request 自动代码审查系统。项目用本地轻量决策模型（`karpo-decision-4B`）做前置文件分诊，用云端推理大模型（`MiniMax 3.1 Flash`，`low` 推理强度）做聚焦缺陷分析，再配合确定性反幻觉校验器消除编造代码的误报。

---

## 系统架构

```mermaid
flowchart LR
    PR["输入 PR Diff"] --> RULE["基础规则过滤<br/>锁文件 / 图片 / 多语言包"]
    RULE --> S1["System 1 本地小脑<br/>Sys1DecisionService · karpo-decision-4B<br/>单前向 A/B/C 三选一风险分诊 (RTX 5070 Ti)"]
    S1 -- "P(skip) > 0.64<br/>纯文档 / 样式 / 模板" --> DROP["直接跳过<br/>0 Brain Tokens"]
    S1 -- "P(skip) ≤ 0.64<br/>high 与 low 合并送审" --> S2["System 2 云端审查大脑<br/>ReviewBrainAgent · MiniMax 3.1 Flash (low 推理强度, 并发 10)<br/>spec-v0 克制聚焦提示词 + 同 PR 兄弟改动摘要"]
    S2 --> L1["纯反幻觉 L1 校验器<br/>EvidenceVerifierService<br/>仅核验引用代码在目标文件中逐字存在"]
    L1 --> AGG["ReviewAggregator<br/>确定性去重与排序 → 输出审查报告"]
```

---

## 项目背景与设计思路

直接把整个 PR 丢给大模型做 Code Review 通常会遇到三个现实问题：
1. **成本与噪音倒挂**：PR 里常混有大量 `.adoc` 文档、样式表、模板和外围配置，硬喂给云端大模型既浪费 Token，又容易在这些非核心文件上挑出无关紧要的误报。
2. **大模型幻觉与越界**：生成式模型偶尔会凭印象改写代码、编造不存在的调用，或者把跨文件参考代码的行号张冠李戴到当前文件上。
3. **复杂组件容易在小样本上过拟合**：如果盲目叠加微调门控、测试时训练和二次终审大模型，不仅延迟翻倍，在跨仓库泛化时还经常把真缺陷一起误杀。

为此，本项目把整个审查流程拆成职责清晰、通过 Cordis 插件装配的三层协作链路：

- **System 1 本地决策小脑（[sys1-decision.ts](packages/core/src/plugins/services/sys1-decision.ts) + [karpo_backend.py](services/sys1-engine/karpo_backend.py)）**  
  采用原生双向判别式决策模型 `MachinePulseAI/karpo-decision-4B`（裁剪视觉塔后常驻显存约 `8.1 GB`），无需自回归解码，单次前向即可批量为多个文件打分。  
  我们在分诊上采用**“三选项提示、二值执行”**设计：给模型出 `A: high / B: low / C: skip` 三选一选择题，因为 Softmax 要求三项概率之和为 `100%`，中间项 `B: low`（辅助代码/测试代码）会吸收掉原本容易被误推向跳过的灰色文件，把 `P(skip)` 纯化为只针对纯文档、样式与模板；下游执行时将 `high` 和 `low` 统一送大脑审查，仅跳过 `P(skip) > 0.64` 的低价值文件。
- **System 2 聚焦审查大脑（[review-brain-agent.ts](packages/core/src/plugins/agents/review-brain-agent.ts)）**  
  采用 `spec-v0-baseline` 精准克制提示词，只盯四类实质性硬伤（功能逻辑错误、安全漏洞、并发与资源泄漏、数据/接口契约破坏），明确禁止报代码风格与猜测性防御建议，鼓励干净代码返回空数组 `[]`，并在 2–6 个文件的小中型 PR 上轻量附带同 PR 兄弟文件的 Diff 供核对接口契约。
- **纯反幻觉 L1 校验器（[evidence-verifier.ts](packages/core/src/plugins/services/evidence-verifier.ts)）**  
  只做一件事：检查大脑引用的代码片段（`evidence`）折叠空白后是否在当前目标文件源码中逐字真实存在。取消了死板的 `±3` 行改动距离拦截，既能 100% 拦住凭空编造和串文件幻觉，又不会误杀跨行联动的真缺陷。
- **工程调度底座（[llm.ts](packages/core/src/plugins/services/llm.ts) + [cordis.yml](packages/core/cordis.yml)）**  
  所有服务（检索、分诊、审查、校验、聚合、评测裁判）均以 Cordis `Service` 插件方式声明式装配，共享进程级 TCP AIMD 并发控制（遇 429 自动降速与错峰重试）和精确扣除外部等待的净耗时度量。

---

## 实验演进：我们做了哪些实验，为什么要做这么多轮？

这个项目的最终架构并不是一开始拍脑袋定出来的，而是经历了 **V2 → V3 → V4 → 最终极简版（`v1.0.0`）** 四轮系统性消融，遵循“**先做加法探索上限，再靠盲测数据做减法**”的思路收敛出来的。

所有端到端实验均在 **Martian Offline Code Review Benchmark**（50 个真实多语言 GitHub PR，涵盖 TypeScript / Python / Go / Ruby / Java，配 16 个无缺陷 Clean PR 客观负样本；严格按 Dev 33 PR / Frozen Test 33 PR 切分，0% Test 泄露）上完成：

### 1. 四轮探索与架构裁剪脉络

| 阶段 | 核心尝试 | Frozen Test 关键结论 | 留给最终版的经验 / 取舍 |
| :--- | :--- | :--- | :--- |
| **V2 双系统基线** | 引入 `karpo-decision-4B` 三级路由 + 6 层 LoRA 校准 + 在线 RMSNorm TTT + RSI 演化（[详见历史消融](reports/ablation-history.md#一v2-消融验证-karpo-decision-4b-原生决策模型-vs-qwen3-4b)） | 原生决策模型在概率校准（ECE `0.17` vs `Qwen3-4B` `0.36`）和排序（AUROC `0.69` vs `0.60`）上显著优于同尺寸生成模型；相比全仓库纯大脑节省约 `48%` Token | 验证了 `karpo-4B` 作为本地小脑的可行性；但也暴露出纯全仓库上下文 Token 翻倍、在线 TTT 带来约 `22s/PR` 延迟 |
| **V3 高召回与温度校准** | 放开大脑提示词上限（High-Recall）+ PR 跨文件变更全景图 + 两阶段检索 + 温度缩放（[详见历史消融](reports/ablation-history.md#二v3-消融高召回猎手提示词与无-ttt-验证)） | Core Recall 从 `30.3%` 推高至 `52.6%`；**无 TTT 的 `V3-FAST` 在 F1（`36.5%`）、Brier（`0.219`）和耗时（`41.0s`）上全面反超带 TTT 的 `V3-COEVOLVED`** | 实证**砍掉在线 RMSNorm TTT**；同时发现全覆盖高召回提示词会导致误报暴涨 |
| **V4 对抗式 Critic 与两阶段微调** | 新增 `bciflash` PR 级对抗终审 Critic + 128K 多语言检索 + 微软 `CodeReviewer QE` 跨数据集微调（[详见历史消融](reports/ablation-history.md#三v4-探索pr-级对抗式-critic-与微软跨数据集两阶段微调)） | Critic 在 Dev 上将 F1 推至 `43.0%`，但迁移到 Test 时 AUROC 下滑、误杀 `16` 个真缺陷且耗时飙至 `143.6s`；同时发现微软微调权重在同域 AUROC 升至 `0.750`，但在 Martian Dev 真实缺陷分诊上反跌至 `0.599`（因原数据将大量风格评论标为正样本） | 实证**砍掉后置重型 Critic 与同集调参阈值**；放弃有标签偏移的外部微调，改用零样本原生 Karpo（Martian Dev 真实缺陷 `AUROC = 0.7555`）+ 稳健阈值平移（`0.64`） |
| **最终版 `v1.0.0`（W11 C1）** | 回归极简：**零样本 Karpo 前置分诊（`tau=0.64`）+ `E0` 克制大脑 + 纯反幻觉 L1**（[报告](docs/W11-C1-组会验收证明与实验报告.md)） | 在 `DeepSeek V4.1 Flash 1017`（`medium` 推理强度）裁判拉丁方交错盲测下取得全场最高 **Strict F1 `45.5%`（`+11.0pp` 统计显著）**、**Core F1 `42.0%`**，误报直降 `26%`，额外跳过 9 个非核心文件 **0 漏杀** | 确定最终交付架构：零训练过拟合风险、低延迟、高信噪比 |

### 2. 最终定型版本（`v1.0.0`）Frozen Test 对照结果

测试条件：33 个 Frozen Test PR（25 个含专家 Golden 缺陷 PR + 8 个 Clean PR），拉丁方 PR 级交错配对，统一使用 `MiniMax 3.1 Flash`（`low` 推理强度，并发 10）审查大脑、`spec-v0-baseline` 提示词、纯反幻觉 L1 与 `DeepSeek V4.1 Flash 1017`（`medium` 推理强度，并发 4）独立裁判，配 2,000 次配对 Bootstrap 95% 置信区间：

| 方案 | Strict P / R / **F1** | Core P / R / **F1** | Core TP / FP / FN | 文件跳过率 | 平均 Brain Tokens / PR | 中位净耗时 (P50) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`C1-E0`（单系统基线）** | 32.4% / 36.9% / **34.5%** | 34.2% / 34.2% / **34.2%** | 26 / 50 / 50 | 4.3% (12/282) | 25,182 | 23.1s |
| **`C1-KARPO`（最终极简双系统）** | **44.8%** / **46.2%** / **45.5%** | **44.8%** / **39.5%** / **42.0%** | **30** / **37** / 46 | **7.4% (21/282)** | **24,229 (-3.8%)** | **22.2s (-4.0%)** |
| **配对差值 (95% CI)** | **+11.0pp** `[+2.3, +18.5]` | **+7.8pp** `[-1.1, +15.8]` | **ΔP: +10.6pp** `[+2.0, +19.8]` | 多跳 9 文件（**0 漏杀**） | `[-9.5%, +1.0%]` | 本地分诊 1.9s/PR |

> 在含升级文档或样式模板的 PR 上收益尤其直观：例如 `clean-keycloak-55302` 自动跳过 `.adoc` 文档，单次节省 **`43.2%`** Brain Token 并直接消除单系统基线的误报；`martian-keycloak-04` 跳过 3 份配置文档节省 **`17.9%`** Token。

---

## 快速开始与使用指南

### 1. 环境要求
- **Node.js** `>= 20` 与 **pnpm**（运行 Cordis 主框架、审查编排与评测）
- **Python 3.11+ 与支持 CUDA 的显卡**（可选，用于本地运行 `karpo-decision-4B` 小脑，常驻约 `8.1 GB` 显存；不启动本地服务时也可通过 `C1-E0` 单系统模式运行）

### 2. 安装依赖并运行单元测试（无需 API Key）
```powershell
pnpm install

# 运行全部 9 个测试文件（89 项用例：Cordis 生命周期、反幻觉 L1、调度与限流等）
Set-Location packages/core
node node_modules/vitest/vitest.mjs run
Set-Location ../..
```

### 3. 配置环境变量
复制 `.env.example` 为 `.env`，按实际使用的模型通道填写密钥：
```env
# System 2 审查大脑（MiniMax 3.1 Flash, low 推理强度）与独立裁判（DeepSeek V4.1 Flash 1017, medium 推理强度）
BCILAB_LITE_KEY=your_brain_api_key
BCILAB_PRO_KEY=your_judge_api_key
JUDGE_LLM_PROVIDER=bcilabpro

# 本地 System 1 小脑服务地址
SYS1_ENDPOINT=http://127.0.0.1:8765
```

### 4. 启动本地 System 1 小脑服务
将 `MachinePulseAI/karpo-decision-4B` 权重下载至 `model/karpo-decision-4B/` 后启动推理服务：
```powershell
$env:SYS1_BACKEND='karpo'
$env:SYS1_MODEL_PATH='D:\path\to\cordis-code-reviewer\model\karpo-decision-4B'
services\sys1-engine\.venv\Scripts\python.exe -u services\sys1-engine\server.py
```
启动后访问 `http://127.0.0.1:8765/health` 返回 `status: "ok"` 即就绪。

### 5. 运行审查演示与复现最终对照实验
```powershell
# 1) 启动 Cordis 官方插件底座自检
pnpm start:cordis

# 2) 准备 Martian 离线基准数据集
node scripts/prepare-martian-dataset.mjs

# 3) 复现最终版单系统 (C1-E0) vs 极简双系统 (C1-KARPO) 交错配对测试
$env:JUDGE_LLM_PROVIDER='bcilabpro'
node --env-file=.env --expose-internals --import tsx packages/core/scripts/benchmark-martian.ts `
  --interleaved C1-E0,C1-KARPO --split test --concurrency 10

# 4) 计算 2,000 次配对 Bootstrap 95% 置信区间并提取典型案例
node scripts/summarize-w11-c1.mjs
```

---

## 项目目录与文档导航

```text
cordis-code-reviewer/
├── packages/core/
│   ├── cordis.yml                                # Cordis 声明式插件装配清单
│   ├── src/plugins/services/
│   │   ├── dual-system-orchestrator.ts           # 双系统主编排器（分诊 → 审查 → L1 → 聚合）
│   │   ├── sys1-decision.ts                      # System 1 本地小脑客户端与分诊路由
│   │   ├── evidence-verifier.ts                  # L1 确定性反幻觉校验器
│   │   ├── llm.ts / judge-llm.ts                 # TCP AIMD 并发调度与独立裁判通道
│   │   └── martian-evaluation.ts                 # 去重、语义对齐裁判与评测统计
│   ├── src/plugins/agents/review-brain-agent.ts  # System 2 审查大脑与提示词模板
│   ├── scripts/benchmark-martian.ts              # 离线基准与拉丁方交错评测入口
│   └── tests/                                    # 9 组单元测试（89 项用例）
├── services/sys1-engine/                         # Python FastAPI 本地决策引擎（karpo-4B）
├── scripts/summarize-w11-c1.mjs                  # 配对 Bootstrap 统计与案例提取脚本
├── reports/
│   └── ablation-history.md                       # V2 / V3 / V4 历史消融实验总览
└── docs/
    ├── architecture.md                           # Cordis 插件架构与双系统核心设计说明
    └── W11-C1-组会验收证明与实验报告.md           # 最终定型版本完整实验与验收报告
```

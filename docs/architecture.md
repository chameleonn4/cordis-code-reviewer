# 系统架构与工程设计说明

本项目基于 **Cordis 插件微内核**（`cordis 3.x`）构建，采用 **Agnes 快慢双系统协同架构** 完成多语言 Pull Request 自动代码审查。所有核心能力均封装为独立 `Service` 插件，通过 [packages/core/cordis.yml](../packages/core/cordis.yml) 声明式装配。

---

## 1. 整体协作链路

```mermaid
flowchart LR
    PR["PR Unified Diff"] --> RULE["基础规则过滤<br/>锁文件 / 图片 / 语言包"]
    RULE --> S1["Sys1DecisionService<br/>本地 karpo-decision-4B<br/>A/B/C 三选项单前向分诊"]
    S1 -- "P(skip) > 0.64" --> DROP["跳过审查 (0 Token)"]
    S1 -- "P(skip) ≤ 0.64" --> S2["ReviewBrainAgent<br/>MiniMax 3.1 Flash (low 推理强度)<br/>spec-v0 聚焦提示词"]
    S2 --> L1["EvidenceVerifierService<br/>纯反幻觉源码逐字核验"]
    L1 --> AGG["ReviewAggregator<br/>确定性去重与优先级排序"]
```

---

## 2. Cordis 插件装配与核心服务职责

| Cordis 服务名 | 源码位置 | 核心职责与协作边界 |
| :--- | :--- | :--- |
| `llm` (`LLMService`) | [llm.ts](../packages/core/src/plugins/services/llm.ts) | 统一管理 OpenAI 兼容大模型通道，内置进程级 TCP AIMD 并发控制（遇 429 乘性降速、300–800ms 错峰唤醒防惊群、连续成功后加性恢复）与精确外等时长区间记录 |
| `judgeLlm` (`JudgeLLMService`) | [judge-llm.ts](../packages/core/src/plugins/services/judge-llm.ts) | 仅离线评测使用的独立裁判服务（`DeepSeek V4.1 Flash 1017`，`medium` 推理强度），运行在隔离的子 `Context` 中，不覆盖主流程 `ctx.llm` |
| `sys1Decision` (`Sys1DecisionService`) | [sys1-decision.ts](../packages/core/src/plugins/services/sys1-decision.ts) | 对接本地 FastAPI 推理引擎（`services/sys1-engine/`），执行前置文件风险分诊；**只过滤低价值文件，不改写或截断大脑输出** |
| `reviewBrainAgent` (`ReviewBrainAgent`) | [review-brain-agent.ts](../packages/core/src/plugins/agents/review-brain-agent.ts) | System 2 审查智能体，按 `spec-v0-baseline` 聚焦四类实质性缺陷（功能逻辑、安全、并发/资源、数据与 API 契约），在 2–6 文件 PR 上轻量附带同 PR 兄弟文件 Diff 作契约对照 |
| `evidenceVerifier` (`EvidenceVerifierService`) | [evidence-verifier.ts](../packages/core/src/plugins/services/evidence-verifier.ts) | L1 确定性校验器；最终版采用 `ANTI_HALLUCINATION_ONLY_OPTIONS`，仅校验基础结构与引用代码在目标文件源码片段中逐字存在，消除编造代码和跨文件串行幻觉 |
| `reviewAggregator` (`ReviewAggregator`) | [review-aggregator.ts](../packages/core/src/plugins/services/review-aggregator.ts) | 对多文件审查结果做确定性去重、置信度与严重度综合排序，并执行每 PR 最多 8 条的输出上限控制 |
| `dualSystemOrchestrator` (`DualSystemOrchestratorService`) | [dual-system-orchestrator.ts](../packages/core/src/plugins/services/dual-system-orchestrator.ts) | 主编排器，串联分诊、并发审查（Semaphore 控并发）、L1 校验、聚合与外部等待区间并集归并（`mergeWaitIntervalsDuration`），输出真实净耗时 |
| `martianEvaluation` (`MartianEvaluationService`) | [martian-evaluation.ts](../packages/core/src/plugins/services/martian-evaluation.ts) | 离线基准评测器，实现候选评论语义去重、与 Golden 缺陷的语义对齐、Strict/Core/All 分档 F1 计算与 Clean PR 特异性统计 |

---

## 3. 关键设计细节

### 3.1 本地小脑为何采用“三选项提示、二值执行”
本地小脑使用原生双向判别式决策模型 `MachinePulseAI/karpo-decision-4B`（加载时裁剪视觉塔，RTX 5070 Ti 上 BF16 常驻显存约 `8.1 GB`），通过 `<|fim_suffix|>` 标记位与 `readout.weight` 线性头一次前向批量读出各选项得分，无自回归解码开销。

在分诊提示词中保留 `A: high / B: low / C: skip` 三个选项，而非直接合并为二选一：
- **Softmax 分票缓冲**：三项概率之和必须为 `100%`，`B: low`（明确描述为辅助代码、次要边界与测试代码）会吸收掉灰色文件的绝大部分概率，使 `P(skip)` 纯化为只针对纯文档、注释、样式与模板；
- **执行侧合并**：凡 `P(skip) <= 0.64`（无论判为 `high` 还是 `low`）均送入大脑审查，在 Dev 437 个文件上跳过 `19.0%` 文件的同时保持 `98.0%`（`49/50`）真缺陷文件保留率。

### 3.2 纯反幻觉 L1 与 `diff-only` 上下文的协同
- 早期 `RELAXED_VERIFY_OPTIONS` 要求发现行号距离改动行在 `±3` 行以内（`scope` 校验），容易误杀“修改函数签名、缺陷暴露在同文件其他行”的真问题；
- 最终版切换为 `ANTI_HALLUCINATION_ONLY_OPTIONS`，取消行距与小窗口限制，仅核验引用代码在供给的目标文件 Diff 片段中逐字存在。由于 `diff-only` 模式下目标文件片段天然只包含改动块上下文，既能 100% 拦住代码幻觉，又不会对几百行外的未改动存量代码产生大量误报。

### 3.3 公平净耗时度量
并发请求大模型时，若直接累加各请求的 429 冷却等待时间会导致重复扣除。编排器收集所有请求的 `[waitStartMs, waitEndMs]` 外部等待区间，先合并重叠区间再从端到端墙钟时间（`wallDurationMs`）中扣除，得到可公平对比的真实净耗时（`durationMs`）。

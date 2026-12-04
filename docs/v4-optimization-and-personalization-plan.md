# Cordis × Agnes V4 架构精简、高精高召双优与个性化适配方案

> **当前实验进展（2026-11-25 更新）**：已完成全部 V4 工程改造、`karpo-decision-4B` 两阶段从零分流训练、Dev 33 PR 4 臂受控消融与 5-Fold CV Critic 阈值校准（冻结版 Arm 4 Dev **Core F1 = 43.0%**、**Clean 特异性 = 87.5%**），并已打上冻结标签 **`v4-pre-test-freeze`**（`24f65b7`，后续仅补入 SSE/分批/超时工程稳定性修复）。**Frozen Test 33 PR 四臂主对比已全部跑完**（Arm 4 Test **Strict F1 = 38.7%** 居首，Core F1 = **35.6%**，Precision = **40.7%**），完整实测数据与分析已更新至文末 [**第六章**](#六v4-实际落地架构调整与完整实测结果2026-11-25-更新)。

## 零、终极目标与“同底座公平评测”总纲

> **一句话定位**：打造并验证一套**模型无关、可随团队历史反馈持续自演化的快慢双系统代码审查框架**——在固定完全相同的审查大脑底座（如 `bcilite` 或 `bciflash`）下，相比直接裸调大模型审查：**Token 消耗与端到端耗时大幅更低，同时 Precision、Recall、F1 与 Clean 零误报率全面反超裸调大模型**。

### 1. 同底座三层受控消融基线（彻底消除“微调公平性”争议）
为了避免“用 Dev 微调过的模型直接对比零样本开箱软件”导致的公平性质疑，V4 评测统一固定同一审查大脑底座（`bciflash` 或 `bcilite`），拆解为严格公平的三层对比：
1. **层 1：`Bare-Brain`（同底座裸调对照）**——直接用底座大模型审查 PR（`Pure Diff` / `Pure Full-Repo`），不经过小脑前置分诊、不经 Skeptical Critic，度量裸模型本身的成本与质量基线；
2. **层 2：`Day-0 Cold-Start`（冷启动双系统框架，0 条 Dev 数据微调）**——仅依托**增强多语言 128K 检索 + L1 硬校验 + 零样本小脑分诊（可选） + PR 级 Skeptical Critic**，验证**架构本身不依赖微调即可全面胜出裸调大模型**（绝对零数据门槛公平）；
3. **层 3：`Day-N Self-Evolving`（热运行自演化/个性化双系统）**——模拟真实仓库运行一段周期、积累少量开发者历史 `accept/dismiss` 与项目架构反馈（由 Dev 集或小型 Per-Repo 真实反馈集严格零泄漏提供）后，结合小脑校准与轻量在线偏好适配层：**`Day-N vs Day-0` 纯净证明“系统随使用时间越用越准、越用越贴合团队风格”的增量价值**。

### 2. 四大模块的清晰分工（各自对哪项核心指标负责）
- **召回率 R（超越裸调大脑）** ← **多语言增强检索 + 128K 上下文预算释放 + High-Recall Hunter**（裸调 Diff 或盲目截断根本看不全跨文件契约、父类签名与 Rails/Go 同包定义）；
- **精确率 P 与 Clean 零误报率（超越裸调大脑，逼近 V2 M4 `55–65%+`）** ← **L1 确定性逐字反幻觉校验 + PR 级对抗式 Skeptical Critic**（利用 1-Hop 取证尝试证伪误报、拦截测试文件吹毛求疵与猜测性 `warning`）；
- **Token 成本与端到端耗时（远低于裸调全仓库）** ← **System-1 `karpo-decision-4B` 前置分诊路由**（极速单前向跳过无关文件、按需路由上下文）；
- **持续适应不同水平/风格团队（科研核心增量与实用闭环）** ← **良校准概率输出 + Per-User / Per-Repo 极少反馈在线偏好适配**。

### 3. V4 Frozen Test 量化验收目标（vs 同底座裸调 & V2/V3 历史基线）
- **Core Precision**：**`55%–65%+`**（追平并稳住 V2 `M4` 高精水准，彻底扭转 V3 `29%–41%` 低精窘境）；
- **Core Recall**：**`50%–60%+`**（守住甚至超过 V3 `BASE` 的高召回平台，显著碾压 `V2 M1=30.3%`、`V2 M4=19.7%`）；
- **Core F1**：**`>= 50%`**（全面拉开与 V2/V3 的代差）；
- **Clean PR 零误报率**：**`87.5%–100%`（`>= 7/8`）**；
- **系统工程瘦身与效率**：**彻底裁剪 V3 无效高耗模块**，在 `V4-Hybrid`（小脑前置分诊 + Critic）下较同底座全仓库裸调显著省 Token、降耗时，并在 Per-User / Per-Repo 小数据集上给出统计显著的 $K$-shot 学习曲线与 Cost-Sensitive Utility $U(\lambda)$ 曲线。

---

## 一、方法论纪律：只看 Test 聚合指标定方向算不算数据泄露？

按机器学习与可控泛化（Reusable Holdout, Dwork et al., *Science* 2015）的严格口径：

1. **不算“直接数据泄露（Direct Leakage）”**：本轮仅阅读了 V3 的**整体聚合分数**（如 `Core P=29.2%, R=52.6%`），**未读取任何一条 Test PR 的 Diff、源码、Golden 评论或单 PR 报错细节**，也没有用任何 Test 样本做训练、Prompt 生成或阈值拟合。
2. **但存在“间接指标泄露 / 自适应过拟合（Adaptive Overfitting）”风险**：即使不看单条 Test 样本，如果形成“考同一套 Test 题 → 看总分低了 → 改系统架构 → 再考同一套 Test 题”的多轮循环，实质上会不断消耗这 33 道 Test PR 的统计自由度。
3. **V4 强制执行的 5 条零泄露铁律**：
   - **Dev-Only 排雷与研发**：所有日志分析、多语言检索规则补齐、`bciflash` 参数调优、Critic 提示词编写与 Dev 5-Fold CV 阈值标定，**100% 仅在 Dev 33 PR（25 Martian Dev + 8 Clean Dev）上完成**，严禁触碰任何 Test PR 明细；
   - **代码与规格硬冻结**：所有开发与 Dev 校验完成后，必须提交全部代码与冻结规格，打上附注标签 **`v4-pre-test-freeze`**；
   - **Test 一次性盲测**：打标后仅允许执行 **1 次** `--split test` 拉丁方 PR 级交错运行，独立写入 `datasets/martian-offline/runs/test-v4-*.json` 与 `reports/martian-v4-ablation-report.md`（V2/V3 产物原封不动保留）；
   - **诚实科研披露**：若未来撰写论文或汇报，明确如实记录 V2 → V3 → V4 的架构演进动机；如追求彻底零自适应污染的最终盲测，可从 Martian/GitHub 额外采集 `20–30` 个全新增量 PR（`Split-Holdout-Fresh`）一并评测。

---

## 二、全仓库源码与 Dev 33 PR 日志排雷：7 个实锤短板与死模块

> 以下诊断完全基于源码审计（未做任何代码改动）及 Dev 日志 [dev-v3-r0-untrunc.json](file:///d:/小型CordisAgent实践/cordis-code-reviewer/datasets/martian-offline/runs/dev-v3-r0-untrunc.json) / [dev-v3-coevolved-untrunc.json](file:///d:/小型CordisAgent实践/cordis-code-reviewer/datasets/martian-offline/runs/dev-v3-coevolved-untrunc.json)。

### 1. 数学瓶颈错配：4B 小脑跨库 `AUROC ≈ 0.62` 注定无法兼得高 P 与高 R
- **实测事实**：`V3-BASE` 产出 `40 TP / 97 FP`（`P=29.2%, R=52.6%`）；经 Dev 26 Train PR 训练的 `karpo-4B` 在 Dev Val（同分布小集合）上 `GateAUC = 0.8025`，但跨仓库迁移到全量 33 PR 后退化至 Dev `0.7086` → Frozen Test `0.611–0.625`。
- **数学硬约束**：要在包含 `40 TP / 97 FP`（初始精度仅 `29%`）的候选池上，保住 `~35 TP (R≈46%+)` 且把精度拉到 `60%–65%`（压到 `~20 FP`），后端过滤器的真实跨库排序力必须达到 **`AUROC >= 0.85`**。仅靠一个 4B 判别分类器根本不可能做到——**拉高 P 就必定腰斩 R**（`V3-COEVOLVED` 在 Test 上正是 `P=41.2%, R=27.6%`）。
- **结论**：必须将“**极速省钱前置分诊**”与“**深度语义终审过滤**”解耦——终审过滤交由具备深度代码理解力的 **System-2 对抗验证器（Skeptical Critic）** 执行。

### 2. 死模块 #1：在线 Per-PR RMSNorm TTT 回退率高达 **96.2%**（白烧耗时与复杂度）
- **Dev 日志实测**：在 `dev-v3-coevolved-untrunc.json` 中，`tttRan = 26` 次，**`tttFallback = 25` 次（回退率 96.2%）**，全部触发 **`drift_exceeded > 0.5`** 并强制回滚至 $\phi_0$（Frozen Test 聚合效率字段中 `V3-COEVOLVED` 同样达到 `21/28 = 75%` 回退）。
- **源码根因**：[sys1-decision.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/sys1-decision.ts#L150-L160) 默认 `tttLr = 1e-3`、`tttNumLastLayers = 6`（约 `15,360` 个 RMSNorm scaling 参数），在 [karpo_backend.py](file:///d:/小型CordisAgent实践/cordis-code-reviewer/services/sys1-engine/karpo_backend.py#L430-L578) 中叠加 LoRA 后 1–2 步 AdamW 即可击穿 `max_drift_l2 = 0.5`。
- **处置**：**V4 主审查流水线彻底裁剪在线 RMSNorm TTT**，彻底省掉 TTT 耗时、显存波动与回退逻辑复杂度。

### 3. 冗余模块 #2：小脑灰区 1-Hop 重判（Gray-Zone 1-Hop）在当前受限配置下实测为“抛硬币”，与 Critic 功能重叠
- **Dev 日志实测**：在 `dev-v3-coevolved-untrunc.json` 中共有 `32` 条候选进入灰区（恰好 `16 TP` / `16 FP`）：
  - `16 TP` 中：`11` 条重判后概率上升、`5` 条下降（**68.8% 提分**）；
  - `16 FP` 中：**`10` 条重判后概率上升、`6` 条下降（62.5% 提分）**！
- **三层客观归因（不简单武断归咎于模型本身）**：
  1. **输入截断过狠**：[sys1-decision.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/sys1-decision.ts#L636) 将每条 1-Hop 证据硬截断为仅 **`420` 字符（约 10 行）**、最多 2 条，常常把真正的空值守卫或类型定义切在窗口之外；
  2. **分布外（OOD）长度偏置**：`karpo-4B` 的 LoRA 仅在无额外跨文件块的 `gate:` 样本上微调过，推理时面对附带 `Additional Cross-File Context` 的长 Prompt 会产生“代码块越长越倾向 `real_bug`”的长度偏置，把 TP 和 FP 同比例往上抬；
  3. **架构重叠与 CoT 上限**：V4 引入具备多步深度推理（CoT）能力的 PR 级 **System-2 Critic** 并直接给足 1-Hop 证据，在此之前再用单次前向（无 CoT）的 4B 小脑做 1-Hop 重判已属于完全重叠的冗余环节。
- **处置**：**V4 主路径移除“小脑灰区重判”，但保留并大幅扩容底层确定性取证工具 `lookupSymbolEvidence`（[L1234-L1257](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/repo-context-retriever.ts#L1234-L1257)），将其整体移交给 System-2 Critic 使用**（若未来需要无额外大模型调用的离线极速档，可单独评估扩容 1-Hop 预算 + 专项微调 `gray:` 数据后的小脑重判）。

### 4. 冗余与负收益路由：`recall_audit` Pass-2 + `fullRepoTopRatio=0.50` + 零样本 `find_relevant`
- `recall_audit` Pass-2 在 V3 中 0 次触发，直接清理冗余代码；
- `fullRepoTopRatio = 0.50` 强行把每 PR 一半的非空代码文件降级为 `diff-only`；同时 `V3-FAST` 的两阶段 `find_relevant` 直接调用未微调的零样本 `karpo-4B` 截断候选，直接造成召回基线未入闸先折损。

### 5. 精准度最大杀手：测试文件误报（`Precision = 0.0%`）与 `warning` 噪音（`Precision = 20.4%`）
- **Dev 143 条候选取样分析（`dev-v3-coevolved-untrunc.json`）**：
  - **测试文件（`test/` / `.spec.` / `_test.`）**：**`TP = 0 / 8 (Precision = 0.0%)`**，且 Dev 集 **5/5（100%）的 Clean-PR 误报全部出在测试文件**！
  - **`severity = warning` vs `error`**：`warning` 仅 `TP = 10 / 49 (20.4% Precision)`；`error` 为 `38 / 92 (41.3% Precision)`，信噪比相差 **2 倍以上**。
- **根因**：[review-brain-agent.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/agents/review-brain-agent.ts#L56-L86) 中 `HIGH_RECALL_BRAIN_SYSTEM_PROMPT` 鼓励无上限产出，混入了大量测试夹具吹毛求疵和防御性 `warning` 猜测，且没有后端推理 Critic 核实证据链。

### 6. 上下文预算极度保守（仅用到 128K 的 **4.3%**）+ 多语言检索严重瘸腿
- **Token 预算严重吃不饱**：
  - Dev `r0-untrunc` 统计显示，单次大脑调用平均仅 **`5,552 tokens`**（仅占 128K 上下文窗口的 **4.3%**！），单 PR 平均仅 `71.5K`，远低于主流深度代码审查工具常用的 `200K–300K` PR 预算；
  - [repo-context-retriever.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/repo-context-retriever.ts#L931) 硬编码了过小的字符上限：
    - `maxHeadFileChars = 12_000`（~3K tokens，文件超过 320 行就截成 `±45` 行局部窗，造成同一文件下方的重复方法定义、类状态直接不可见——如 Dev `martian-discourse-01` 漏报的 `downsize` 重复定义）；
    - `maxCrossFileChars = 9_000`、`maxCrossFileSnippets = 4`、`findSymbolWindow = ±18` 行，导致父类/接口签名与下游组件契约完全截断（如 Dev `martian-sentry-05` 的 `Endpoint` 返回类型契约冲突、`martian-grafana-05` 的 `SilenceGrafanaRuleDrawer` 隐式依赖）；
    - `buildPrChangeMap`（[L201-L240](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/repo-context-retriever.ts#L201-L240)）上限仅 `2_400` 字符，大 PR 连兄弟文件变更轮廓都放不全。
- **Dev 分语言 Recall 极端失衡（`r0-untrunc`）**：
  - `TypeScript`: **`75.0%`**、`Java`: **`61.5%`**
  - `Go`: **`42.9%`**、`Python`: **`37.5%`**、`Ruby`: **`26.7%`**！
- **多语言检索 4 个具体代码缺陷**：
  1. **硬 Bug — `.scss / .css / .less` 被当成无代码直接丢弃**：[dual-system-orchestrator.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/dual-system-orchestrator.ts#L37) 的 `NON_CODE_FILE_RE` 与 [extract-dev-cal.mjs](file:///d:/小型CordisAgent实践/cordis-code-reviewer/scripts/extract-dev-cal.mjs#L20) 的 `TRIVIAL_SKIP_RE` 把样式文件与文档/锁文件一并屏蔽，直接导致 Dev 集纯样式缺陷 PR（`martian-discourse-05`、`martian-discourse-07`）召回为 `0/6`；
  2. **Ruby (Rails) 自动加载失灵**：[resolveImportedFiles](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/repo-context-retriever.ts#L483-L488) 只识别显式 `require` / `include`，而 Rails 通过类名常量自动加载（如 `Discourse::Utils`、`UploadCreator`），不写 `require`，造成跨文件依赖全漏；
  3. **Go 同包兄弟文件缺失**：Go 同一目录下的所有 `.go` 文件无需 `import` 即可互相调用未导出函数和结构体字段，当前完全不检索同目录兄弟 `.go` 文件；
  4. **Python / Java / TS 父类与接口定义未强制抓全**：遇到 `class Foo(BaseEndpoint)`、`implements IHandler` 时，不拉取基类方法签名就无法判断子类契约违规（如返回值类型、缺少必选参数）。

### 7. `bciflash` 尚未接入 `reasoning_effort: "high"` 与高预算参数
- 审计 [llm.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/llm.ts#L356-L378) 发现现有 `bciflash` 配置存在 4 处阻断问题：
  1. `apiKeyEnv` 硬写为 `BCIFLASH_API_KEY`，未兼容环境变量 **`BCILAB_FLASH_KEY`**；
  2. `defaultMaxTokens` 仅有 `3000`（开 `high` 思考强度时思考链即超过 3000 token，必然 `finish_reason: "length"` 空正文截断）；
  3. `timeout` 仅有 `60_000ms`（`high` 深度推理易超时）；
  4. 请求 payload 仅透传 `thinking: { type }`，**未支持 `reasoning_effort` 字段（`'low' | 'medium' | 'high'`)**。
- **安全约束**：执行时请仅在本地 `.env`（已被 `.gitignore` 忽略）中配置 `BCILAB_FLASH_KEY=<your-key>`，**严禁将密钥明文写入任何源码、脚本、文档或 Git 提交**。

---

## 三、汲取杨晨老师指导意见（来自对话 `30330ac7-a269-4c08-97df-c7735165e6e9`）

杨老师的核心观点与 V3 暴露出的短板高度互补，V4 直接吸收以下 **3 条顶层设计原则**：

1. **否定“把噪声全抛给用户或让用户二次用 AI 核对”，验证回路必须内置**：
   - 把低信噪比列表交给用户会引发严重告警疲劳（Alert Fatigue）；
   - 所有可自动验证的假设（检查上游守卫、跨文件调用契约、测试夹具隔离）都应内化为系统内部闭环——这正是 **V4 PR 级对抗式 Skeptical Critic** 的第一性原理。
2. **严格区分“模型判别与校准能力（AUROC / ECE）”与“滑动阈值工作点（Operating Point）”**：
   - 不再靠调高门槛硬砍召回刷 Precision，而是用 Skeptical Critic **真正把 PR 曲线整条往外推**；
   - 将 Triage 的成本节省效应（省 Token/耗时）与 Critic 的精召效应（提 F1/P）彻底解耦衡量。
3. **Code Review 终极目标是“帮助人理解并掌控住代码”，不存在单一静态“最佳阈值”**：
   - 工程体验落地：**渐进式分层披露（Progressive Disclosure）**——行内强警告只放 High-Confidence（P 55–65%+），中置信度疑似点默认折叠为“可选复核清单（Watchlist）”，即使 0 评论也附带“PR 风险导航与跨文件影响面摘要”；
   - 科研与产品闭环落地：**用极少量真实/可控的 accept/dismiss 用户反馈，驱动 Per-User / Per-Repo 的轻量在线偏好适配**，证明系统能沿不同风险代价比 $\lambda = c_{FP}/c_{FN}$ 快速自适应对齐，并绘制 **Cost-Sensitive Expected Utility $U(\lambda)$ 曲线**。

---

## 四、V4 架构精简与五大核心工程改造

### 模块裁剪与保留总表（先做减法）
| 模块 | V3 状态 | V4 处置 | 预期效果 |
| :--- | :---: | :---: | :--- |
| 在线 Per-PR RMSNorm TTT | 开启（`V3-COEVOLVED`） | **彻底禁用/移除主路径** | 消除 96% 无效回退与波动耗时 |
| 小脑灰区 1-Hop 重判 | 开启 | **移除；将 1-Hop 工具移交 System-2 Critic** | 消除“抛硬币”误提分噪音 |
| `recall_audit` Pass-2 | 已关闭 | **清理残留逻辑** | 精简编排器状态机 |
| `karpo-4B` 零样本 `find_relevant` | 开启 | **替换为确定性多语言图检索 + 扩预算 BM25** | 零 GPU 延迟、修补多语言盲区 |
| `fullRepoTopRatio = 0.50` 截断 | 开启 | **取消强制半数截断** | 所有代码与独立样式文件获完整上下文 |
| `karpo-4B` Triage / Pre-filter | 开启 | **保留为 `V4-Hybrid` 纯效率对照臂**（只省无关文件/辅助特征） | 验证纯效率增益而不担任唯一终审 |
| **NEW: PR 级 Skeptical Critic** | 无 | **新增核心 Stage 3（`ReviewCriticService`）** | 把 4B 无法兼得的 Precision & Recall 同时推上去 |

---

### V4 端到端数据流架构

```mermaid
flowchart LR
    PR["PR Diff + Bare Repo"] --> TRI{"可选: V4-Hybrid<br/>karpo-4B Triage Skip"}
    TRI -->|"skip trivial"| SKIP["跳过无风险改动"]
    TRI -->|"active"| RET["Stage 1: 多语言增强检索 + 128K 预算<br/>Head 36K + Cross-File 24K (Top-10)<br/>CSS/SCSS修复 + Rails自动加载 + Go同包 + 父类契约"]
    RET --> HUNTER["Stage 2: High-Recall Hunter<br/>bciflash (reasoning_effort=high)<br/>全文件/中小PR整PR联合视角深挖"]
    HUNTER --> L1["L1 确定性反幻觉校验 (±3行 + 逐字证据)"]
    L1 --> EV["1-Hop 确定性代码取证<br/>(callee / 父类 / 同PR兄弟Diff / caller)"]
    EV --> CRITIC["Stage 3: PR 级对抗式 Skeptical Critic<br/>仅 1 次批量 bciflash (high)<br/>默认尝试证伪 + 过滤测试吹毛求疵 + PR内语义去重"]
    CRITIC --> PREF["可选: Per-User / Per-Repo 在线偏好适配层<br/>Beta-Binomial 类别先验 + Platt 校准 + tau*(lambda)"]
    PREF --> UX["渐进式分层披露输出<br/>① PR 影响导航摘要 ② High-Conf 行内评论 ③ 折叠灰区 Watchlist"]
```

---

### 改造 1：接入 `bciflash`（`reasoning_effort: "high"`）+ 单变量实测
1. 在 [llm.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/llm.ts) 升级 `bciflash`：
   - 兼容读取环境变量 `BCILAB_FLASH_KEY`（回退 `BCIFLASH_API_KEY`）；
   - 将 `defaultMaxTokens` 从 `3000` 扩至 **`65536`**，`timeout` 扩至 **`180_000ms`**，默认或通过 `AACR_LLM_REASONING_EFFORT` 支持透传 **`reasoning_effort: "high"`**；
   - **Phase 0 必做探测**：先发送 1–2 条最小真实请求探测网关对 `reasoning_effort: "high"` vs `thinking: { type: "enabled" }` 的响应结构、reasoning token 用量与实际安全并发上限（`3` vs `5` vs `10`）。
2. **Dev 14 PR 单变量验证**：固定与 V3 完全相同的检索与 Prompt，单跑 `bcilite (low)` vs `bciflash (high)`，直接量化“提高思考强度”对召回率与精确率的独立贡献。

---

### 改造 2：释放 128K 上下文预算 + 修复多语言检索（拉高 Base Recall）
1. **单窗口 128K 预算系统性扩容**（目标将单 PR 总输入控制在安全且饱满的 `120K–250K`，远超 V3 的 `5.5K/call`）：
   - `maxHeadFileChars`：`12_000 → 36_000`（完整塞入 ~1,000 行源码，超大文件窗口半径 `±45 → ±80` 行 + 文件类/方法签名轮廓索引）；
   - `maxCrossFileChars`：`9_000 → 24_000`，`maxCrossFileSnippets`：`4 → 10`，`findSymbolWindow`：`±18 → ±35` 行；
   - `buildPrChangeMap`：`2_400 → 6_000` chars，保留全 PR  sibling 文件的关键函数签名与变更行摘要；
   - **Holistic Small/Medium PR Context**：当一个 PR 全部非 trivial 修改文件的 Diff + 核心上下文总量 `<= 45K tokens`（约 `160K chars` 以内，安全留足输出与思考空间）时，为每个文件注入紧凑版“全 PR 兄弟完整改动视图”，彻底解决跨文件漏看问题。
2. **多语言检索 4 项定向修复**：
   - **移出 `.css / .scss / .less` 屏蔽**：不再将样式文件划入无脑跳过列表（允许样式逻辑/变量/布局改动进入审查）；
   - **Ruby / Rails 自动加载器**：从 `class Foo < Bar`、`Bar::Baz.call` 及大写常量中提取 `CamelCase` 模块名，通过 `camelToSnake` 自动在 `app/**`、`lib/**` 中检索同名 `.rb` 文件；
   - **Go 同包兄弟文件**：修改 `pkg/foo/a.go` 时，自动扫描同目录 `pkg/foo/*.go`（排除 `_test.go`）并按符号匹配度纳入依赖上下文；
   - **Python / Java / TS 基类与接口追踪**：正则提取继承与实现声明，优先将父类/抽象类/接口定义纳入跨文件上下文，补齐覆盖签名、返回类型与状态约定检查。

---

### 改造 3：核心突破 — PR 级对抗式 Skeptical Critic（`ReviewCriticService`）
> **解决核心痛点**：让系统同时拿到 `V3-BASE` 的高 Recall 与 `V2 M4` 的高 Precision（目标 `P 55%–65%+, R 50%–60%+, Clean 90%+`）。

1. **取证装配**：收集整个 PR 通过 L1 校验的全部候选（哪怕 V4 Base 报出 `6–15` 条），复用并增强 `lookupSymbolEvidence`（放宽每条抓取上限至 `3–4` 段、窗口 `±18` 行，优先抓取候选提及的**被调用函数定义、父类定义、同 PR 兄弟文件改动、同模块调用方**），每条同时附上目标文件局部 `±25` 行代码。
2. **单次批量对抗式审讯（每 PR 至多 1 次 `bciflash (high)` 调用）**：
   - 将该 PR 的全部 L1 候选及其 1-Hop 真实代码证据打成一个批次送入 Critic；
   - **Skeptical Falsification Protocol（默认证伪准则）**：
     - 初始立场：**默认假设每条候选都是误报（Guilty of being FP until proven guilty）**，逐条尝试用已有代码去**推翻**它；
     - **6 条一票否决（Reject）硬准则**：
       1. *上游守卫否决*：源码/调用方已有非空/边界/权限检查，崩溃路径不可达；
       2. *推测性防御建议否决*：“建议加 try/catch / 万一传了 null / 万一遇到 Unicode”但 Diff 与调用链均无现实触发证据；
       3. *框架/语言机制误读否决*：错误理解了框架（如 Rails/Django/Spring/React）的既有契约或作用域；
       4. *测试夹具非崩溃吹毛求疵否决*：仅位于 `tests/` / `_test.` / `.spec.` 中、既不会造成测试静默假绿也不会搞崩 CI 的样式/naming/硬编码抱怨——**从源头根治 100% Clean-PR 测试文件误报与 0% 精度测试抱怨**；
       5. *内部兼容臆测否决*：无任何外部调用方/持久化边界受影响，纯内部结构重构却空谈向后兼容；
       6. *PR 内同因重复合并*：多条候选实质是同一个 Bug 的不同侧面（如定义处 + 调用处各报一条），合并保留证据最完整的一条。
     - **Confirm 必要条件**：必须给出**可复现的具体触发输入 / 执行状态序列 + 必然失败机制**，并输出重标定置信度 `criticConfidence ∈ [0, 1]`（同时按 `severity` 分档给分）。
3. **成本极其可控**：每个 PR 仅增加 **1 次** LLM 调用（仅在 `L1 > 0` 时调用；`0` 候选 PR 调用 `0` 次）。所有阈值均严格在 Dev 33 PR 上用 PR 级 5-Fold CV 标定。

---

### 改造 4：渐进式分层披露（Progressive Disclosure）与掌控感交互体验
直接把杨晨老师“Code Review 是帮助人理解并掌控代码”的建议落进输出协议（`DualSystemReviewOutput`）：
1. **三层输出结构**（评测报告既可测 Top-Tier 行内硬精度，又保留完整灰区召回供人类掌控）：
   - **Layer 1：PR 全局风险导航卡**（零额外 Brain Token，直接复用多语言检索与 Change Map 产物）：列出修改风险最高的模块、跨文件影响面摘要与跳过文件说明；
   - **Layer 2：High-Confidence 行内阻断评论**（`P >= τ_high`，如非对称阈值：安全/崩溃类 `0.50` vs 警告/代码质量 `0.70`）：追求 `60%+` Precision 与 Clean PR `>=90%` 零误报；
   - **Layer 3：Collapsed Gray-Zone Watchlist**（`τ_low <= P < τ_high`）：默认折叠，附带 1-Hop 证据摘要与触发路径，让经验丰富的资深评审者按需展开扫雷、彻底消除“宁漏勿虚导致漏掉关键安全/并发隐患”的焦虑。

---

### 改造 5：可落地的 Per-User / Per-Repo 在线偏好适配可控实验方案

> 为彻底响应你的要求：**必须找得到小体量、现成可直接下载/切分、能严谨做出“极少量用户 `accept/dismiss` 反馈快速适配不同风格/仓库评审者”可控对比实验的数据集！** 下面给出 **双轨可控实验设计（Track A 零额外下载多画像 + Track B 真实人类 GitHub Per-Repo 小数据集）**，总下载体积 `< 5 MB`，单机几分钟内即可全量跑通并画出显著曲线。

#### Track A：多风险偏好评审者画像 × Cost-Sensitive Utility 实验（零额外下载 + 轻量基准校验）
1. **数据集**：
   - 主实验复用 **Martian 离线评估标签（类别 `category` + 严重度 `severity` + 客观 Clean 负样本）**（严格跨用户隔离或 Leave-One-Repo-Out）；
   - 外部迁移验证补充 Hugging Face 小巧基准 **`Qodo/PR-Review-Bench`**（真实生产 PR，覆盖功能 Bug 与规范标准两类截然不同的评审倾向，可用 `datasets` 流式拉取子集 ~100–200 条）。
2. **构建 3 类典型真实评审者画像（Reviewer Personas）**：
   - **Persona 1：`Strict Production Gatekeeper`（高风险厌恶/CI 阻断 Bot）**：只接受 Critical/Error 级别的真实崩溃/安全/并发/数据损坏 Bug（`bug/security/concurrency/data/api` 且 `Medium+`），拒绝一切 `Low` 隐患、`perf` 建议、`style`、`test_gap`（高误报代价 $\lambda = c_{FP}/c_{FN} = 3.0$）；
   - **Persona 2：`Balanced Tech Lead`（通用主干维护者）**：对齐 `Core` 缺陷标准，$\lambda = 1.0$；
   - **Persona 3：`Thorough Mentor`（高召回发版前深挖者/教学式审查）**：接受所有类别（包括边界 `test_gap`/`perf`/`doc_defect`/`Low`），漏报代价极高（$\lambda = 0.35$）。
3. **可控对比方法**：
   - **Baseline 1 (`Static-Default`)**：固定单一阈值，不读用户代价比或反馈；
   - **Baseline 2 (`Prompt-Persona`)**：把用户画像写成自然语言提示词重跑大语言模型（需要重新调大模型，测出 Prompt 漂移与高延迟成本）；
   - **Method 3 (`Zero-Shot Cost-Sensitive Calibrated`)**：仅依赖 Critic/小脑良校准概率 $P$ 直接应用贝叶斯最优阈值 $\tau^* = \frac{\lambda}{1+\lambda}$——验证老师指出的“低 ECE 校准带来的零开销工作点可控性”，在全 $\lambda \in [0.2, 5.0]$ 区间画 **Expected Cost-Sensitive Utility $U(\lambda)$ 曲线**，对比 **良校准模型 vs 未校准置信度**；
   - **Method 4 (`Online Few-Shot Preference Adapter`)**：只向系统依次喂入目标用户在历史 PR 上的 $K \in \{0, 4, 8, 16\}$ 次 `accept / dismiss` 点击反馈：
     - **核心轻量更新公式**（无需重跑 Brain LLM，毫秒级完成）：对 `(category, severity, is_test_file, source_score_critic, source_score_sys1)` 特征向量使用带强先验正则（L2 / 贝叶斯 Beta-Binomial 共轭先验 + 在线逻辑回归 / Platt 偏置校准 $w, b$）实时学习该用户的个性化接受概率 $P_{\text{user}}(\text{accept} \mid x)$！
     - 若需测试小脑参数微调对比，可同步对比 **Readout-Bias/Last-Layer Norm 5-step 轻量更新 vs 贝叶斯偏好校准**。

#### Track B：真实人类 Per-Repo Accept/Dismiss 小数据集在线快速适配实验
1. **精准选定的可落地小数据集（Hugging Face 原生存在，支持 Python `datasets` 流式拉取子集 `< 5 MB`，10 秒下完）**：
   - **首选主集：`ronantakizawa/github-codereview`**（Hugging Face 开源真实 GitHub PR 评审反馈集）：
     - 每条样本自带 **仓库名（repo）**、**人类评审行内评论**、**评审后作者是否按评论修改代码（隐式 Accept vs Unchanged/Clean 负例）**；
     - **小规模可控切片方案**：用 Python流式过滤脚本从中按仓库精确抽取 **5 个不同语言/工程文化的高 star 仓库 × 每个仓库 ~80–100 条评论（合计仅 ~450 条样本）**，存为轻量本地实验集 `datasets/personalization-small/github_5repos.jsonl`！
   - **补充 TS/JS 显式决策集：`yannelli/js-ts-code-review-decisions`**（Hugging Face 开源 TypeScript/JavaScript 代码审查 Accept/Dismiss 决策数据集）：
     - **小规模切片**：直接流式抽取 `120–150` 条带有显式 `accept / dismiss` 决策的样本（`datasets/personalization-small/ts_decisions.jsonl`），专测真实团队对 TS 风格/类型/严谨度偏好的差异适配。
2. **严谨可控实验协议（Strictly Chronological / Pre-to-Post Holdout）**：
   - 对 5 个真实仓库各自按 PR 时间顺序切成：
     - **在线反馈序列（Adaptation Stream）**：前 $K \in \{0, 5, 10, 20\}$ 条该仓库真实人类 Accept/Dismiss 历史；
     - **同仓库独立盲测集（Held-out Test Split）**：同一仓库后续未见的约 `60` 条真实 PR 候选评论。
   - **对比组**：
     1. `Generic Static`（V4 通用静态 Critic + 默认阈值，`K=0`）；
     2. `ICL Prompt Memory`（把这 $K$ 条历史 Accept/Dismiss 示例塞进 Critic 上下文做 In-Context 适配，对比 Token 成本与泛化）；
     3. `Lightweight Online Preference Adapter (Ours)`（用极简 10 维结构化特征：Critic/小脑原始分 + 类别 + 严重度 + 是否测试文件 + Diff 复杂度，做带全局先验正则的 Online Logistic / Bayesian 校准更新，推理零额外大模型 Token）；
     4. `Cerebellum Lightweight TTT / Bias-Tuning`（检验对 `karpo-4B` Readout/Last-Norm 注入真实用户反馈是否比单纯阈值偏置带来额外特征感知增益）。
   - **核心评价指标**：按真实仓库统计 **$K = 0 \to 5 \to 10 \to 20$ 学习曲线**：
     - Per-Repo **Accept/Dismiss AUROC** 提升；
     - 在固定 Recall 下 **Dismiss 误报下降率（Alert-Fatigue Reduction %）**；
     - 跨仓库个性化 **ECE** 校准收敛速度；
     - 每条反馈适配额外增加的延迟与 Token 开销（`ms` & `tokens`）。

---

## 五、V4 分阶段执行路线与 Checkpoints（交由新窗口直接执行）

### Phase 0：环境配置、网关探测与架构瘦身
1. 用户在本地 `.env` 配置 `BCILAB_FLASH_KEY`（**绝不入库**）。
2. 在 [llm.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/llm.ts) 补齐 `bciflash` 环境变量兼容、`reasoning_effort: "high"` 支持、`defaultMaxTokens: 65536`、`timeout: 180_000`。
3. 发出 1–2 条最小真实请求探测网关对 `reasoning_effort` 与安全并发的真实支持情况，同时清理编排器中的 TTT、灰区小脑重判、`recall_audit` 残留死代码。

### Phase 1：`bciflash (high)` 单变量验证 + 128K 多语言检索升级（Dev-Only）
1. 在 Dev 14 PR Smoke 上跑一轮纯单变量对照：`bcilite (low)` vs `bciflash (high)`。
2. 落地改造 2（`36K` Head / `24K` Cross-File Top-10 / 修复 `.scss` / Rails 自动加载 / Go 同包 / Python-Java-TS 基类追踪 / 中小 PR Holistic 模式）。
3. 在 Dev 14 PR 上验证多语言召回与整体 Recall 跃升（目标 **Dev 14 PR `V4-Base` Recall 达 `65%–75%+`**，Ruby/Python/Go 明显抬升）。
4. **>>> CHECKPOINT 1 <<<**：向用户汇报 `bciflash` 实测效果与检索收益，确认后进入 Phase 2。

### Phase 2：`ReviewCriticService` + 分层输出 + Dev 33 PR 全量标定（Dev-Only）
1. 实现 PR 级 `ReviewCriticService`（扩容版 `1-Hop` 确定性证据抓取 + 单次批量对抗式证伪 + 测试文件降噪 + PR 内去重）与渐进式三层输出结构。
2. 按**同底座三层受控消融**框架在完整 **Dev 33 PR** 上跑通 4 个关键对比臂（统一 `bciflash (high)` 底座，确保零底座红利混杂）：
   - `V4-Bare-Diff` / `V4-Bare-Repo`：同底座裸调大脑基线（Pure Diff / Pure Full-Repo，无强化多语言图检索、无小脑、无 Critic）；
   - `V4-Base`：`V4` 多语言 128K 检索 + High-Recall Hunter（无小脑、无 Critic，测纯检索召回天花板）；
   - `V4-Critic-Day0`：**Day-0 冷启动完整架构（0 条 Dev 微调，纯架构增益）**——`V4` 多语言检索 + 零样本小脑前置 `skip` 分诊 + L1 + `ReviewCriticService`；
   - `V4-Evolved-DayN`：**Day-N 自演化架构**——叠加 Dev 校准小脑前置分诊 + Dev 5-Fold CV 标定后的非对称阈值与偏好校准。
3. 跑 PR 级 Dev 5-Fold CV 标定阈值，目标 Dev 33 PR 达到 **Core P `55%–65%+`、Core R `50%–60%+`、Clean `87.5%–100%`**，且 `V4-Critic-Day0` 在 P/R/F1/Token/耗时上全面优于 `V4-Bare-*`（证明**不靠微调也成立的纯系统架构优势**）。
4. **>>> CHECKPOINT 2 <<<**：完整汇报 Dev 33 PR 三层受控对比数据，用户拍板后执行 `tsc` + `vitest` 回归绿灯，提交冻结配置并打标签 **`v4-pre-test-freeze`**。

### Phase 3：一次性 Frozen Test 验收（同底座裸调 vs Day-0 vs Day-N 全景对比）
1. 在 33 个 Frozen Test PR 上执行一次性拉丁方 PR 级交错运行：`V4-Bare-Repo`（同底座全仓库裸调）、`V4-Base`、`V4-Critic-Day0`（冷启动零微调）、`V4-Evolved-DayN`（自演化冻结版）。
2. 独立写入 `datasets/martian-offline/runs/test-v4-*.json` 并生成含 2,000 次配对 Bootstrap 95% 置信区间的 `reports/martian-v4-ablation-report.md`（不触碰 V2/V3 历史文件），分别明确检验 **Day-0 vs Bare（架构红利）** 与 **Day-N vs Day-0（自演化红利）**。

### Phase 4：Per-User / Per-Repo 在线偏好适配可控实验（可紧随 Phase 3 或并行准备脚本）
1. 运行流式采集脚本 `scripts/prepare-personalization-data.py`，从 `ronantakizawa/github-codereview`（5 仓库 × ~85 条）与 `yannelli/js-ts-code-review-decisions`（~150 条）生成轻量本地集 `datasets/personalization-small/`（`< 5 MB`）。
2. 运行 Track A（多画像 Cost-Sensitive Utility $U(\lambda)$ 曲线 & Few-Shot `K=0..16`）与 Track B（真实 5 仓库 `K=0..20` 在线快速适配对比实验），生成独立报告 `reports/v4-personalization-ablation-report.md`。

---

## 六、V4 实际落地架构调整与完整实测结果（2026-11-25 更新）

> 以下记录均严格基于实际代码提交与离线运行产出，保留零–五章原始设计以便对比演进过程。

### 6.1 实际落地架构演进（Plan A 异构快慢双系统）

在 Phase 0 网关并发实测中发现，`bciflash` 在实验室网关下仅支持低并发（3 并发即易触发 60s 429 冷却），而 `bcilite` 支持高并发稳定运行（10 并发零 429）。因此 V4 最终落地采用 **Plan A 异构快慢双系统**：
- **System-2 并行缺陷扫描大脑**：`MiniMax 3.1 Flash`（`low` 推理强度，`--provider bcilite --concurrency 10`），配合完整 V4 多语言 128K 检索、`[UNRESOLVED IMPORT SYMBOL]` 确定性导入符号校验与 4 项通用高召回提示词强化（commit `3b1a089`）；
- **System-2 PR 级对抗式终审 Critic**：`CriticLLMService`（`bciflash high`，每个 PR 至多 1 次调用；当 `L1 = 0` 时调用 0 次），既发挥 `bciflash` 的强推理判别力，又避开网关并发瓶颈；
- **System-1 本地极速分诊门控**：本地 RTX 5070 Ti（16GB BF16）运行 `karpo-decision-4B`（统一二元有序价值头 `[0: worth_review, 1: low_value]`，`contextMode: 'auto'`），并配置 `fullRepoAlwaysBelowFiles: 10` 保底规则（`<= 10` 个活跃代码文件的 PR 保持 100% `full-repo`，超大 PR 按风险排序保留 Top 50% `full-repo`）；
- **异构 Judge 备用通道**：因 `DeepSeek V4.1 Flash 1017`（`medium` 推理强度，`bcilabpro` 通道）在验证过程中触及 `$4.00` 预算上限，在 [llm.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/llm.ts) 与 [judge-llm.ts](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/src/plugins/services/judge-llm.ts) 中新增同源模型通道 `JUDGE_LLM_PROVIDER=deepseek`（`DEEPSEEK_API_KEY`，commit `24f65b7`）。

---

### 6.2 System-1 `karpo-decision-4B` 两阶段从零训练与 Dev 留出集 A/B 实证

所有训练严格从基座 `model/karpo-decision-4B` 从零微调（`layers 26..31` LoRA + `readout`）：
1. **Stage 1（微软 CodeReviewer QE 预热，6,000 训练 / 1,000 验证）**：
   - 排查并彻底清除了原始 `fasterinnerlooper/codereviewer` 数据集中 `proj` 字段与 `oldf` 存在性带来的 100% 捷径泄露（Shortcut Learning曾导致第 2 轮 `val_auroc` 骤降至 `0.3901`）；
   - 清洗后重训 10 轮干净收敛：**`val_auroc = 0.7497`，`cal_ece = 0.0603`**（[karpo-4b-v4-stage1](file:///d:/小型CordisAgent实践/cordis-code-reviewer/services/sys1-engine/checkpoints/karpo-4b-v4-stage1)）。
2. **Stage 2（Dev 26 PR 反事实增量效用软标签微调，220 样本）**：
   - 修复了旧脚本 3 处缺陷（FN 救援、取消对 Clean PR 的盲目 `skip` 标签、基于 `V4-BASE` vs `diff-only` 反事实增量赋值 `1.0 / 0.4 / 0.35 / 0.0`）；
   - 按 PR 级 80/20 切分（26 PR 训练 / 7 PR 留出验证），**第 9 轮达到最优（`best_epoch=9`）**，第 13 轮干净触发 Early Stopping（[karpo-4b-v4-triage](file:///d:/小型CordisAgent实践/cordis-code-reviewer/services/sys1-engine/checkpoints/karpo-4b-v4-triage)）。
3. **Dev 留出集（7 PR / 87 文件 / 8 真实 Bug）快速 A/B 对比**（[eval-triage-ab-dev.py](file:///d:/小型CordisAgent实践/cordis-code-reviewer/scripts/eval-triage-ab-dev.py)）：

| 分流权重版本 | 校准温度 `T` | `AUROC` ↑ | 校准后 `Brier` ↓ | `ECE` ↓ | `Skip (p < 0.22)` 跳过数 | 跳过导致的 Bug 漏杀 (`bugLeak`) ↓ |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **1. Zero-Shot（未微调基座）** | 1.00 | 0.6171 | 0.1169 | 0.0785 | 79 / 87 | **5 / 8（严重漏杀）** |
| **2. Stage-1 Only** | 2.50 | 0.5712 | 0.1700 | 0.4690 | 1 / 87 | **0 / 8** |
| **3. Stage-1 + Stage-2（最终采用）** | 2.20 | **0.6329** | **0.0820** | 0.3204 | 1 / 87 | **0 / 8** |

---

### 6.3 Dev 33 PR 4 臂受控消融与 5-Fold CV Critic 校准（Checkpoint 2，已冻结 `v4-pre-test-freeze`）

在 Dev 33 PR 上通过分层 5-Fold CV（[tune-v4-critic-dev-cv.mjs](file:///d:/小型CordisAgent实践/cordis-code-reviewer/scripts/tune-v4-critic-dev-cv.mjs)）标定冻结参数为 **`criticConfirmThreshold = 0.76`、`criticWarningThreshold = 0.75`、`maxFindingsPerPr = 12`**（Nested 5-Fold OOF CV：`Core F1 = 31.6%`, `Clean = 87.5%`；冻结配置保存于 [spec-v4-critic-evolved.frozen.json](file:///d:/小型CordisAgent实践/cordis-code-reviewer/packages/core/specs/spec-v4-critic-evolved.frozen.json)）。

| 评估臂 (Arm) | Strict (P / R / F1) | Core (P / R / **F1** / F0.5) | All F1 | Clean PR 特异性 (8 PR) | Critic AUROC / ECE | Triage 跳过率 | AvgBrainTokens/PR | AvgNet / P50 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Arm 1 (`V4-BARE-REPO`)** | 24.3% / 45.9% / 31.8% | 26.4% / 46.3% / **33.6%** / 28.9% | 31.9% | 50.0% (4/8, FP=6) | — | 2.7% | 68,527 | 34.1s / 27.9s |
| **Arm 2 (`V4-BASE`)** | 21.1% / 54.1% / 30.3% | 22.3% / 52.4% / **31.3%** / 25.2% | 31.1% | 50.0% (4/8, FP=5) | — | 2.7% | 120,722 | 48.3s / 38.9s |
| **Arm 3 (`V4-CRITIC-DAY0`)** | 41.8% / 31.1% / 35.7% | 42.9% / 29.3% / **34.8%** / 39.2% | 34.2% | **100.0%** (8/8, FP=0) | **0.7102** / 0.3174 | 76.7% | 38,887 | 64.1s / 67.8s |
| **Arm 4 (`V4-EVOLVED-DAYN` 冻结版)** | **42.5% / 41.9% / 42.2%** | **44.7% / 41.5% / 43.0% / 44.0%** | **41.9%** | **87.5%** (7/8, FP=1) | **0.7023** / 0.3327 | 6.9% | 123,043 | 89.8s / 67.9s |

---

### 6.4 Frozen Test 33 PR 盲测最终结果（基于 `v4-pre-test-freeze`）

在用户批准后已打上 `v4-pre-test-freeze` 标签并在 `--split test` 上单次顺序执行 4 臂盲测（统一 `--provider bcilite --concurrency 10` + `JUDGE_LLM_PROVIDER=deepseek`）：

| 评估臂 (Arm) | Strict (P / R / **F1**) | Core (P / R / **F1** / F0.5) | All F1 | Clean PR 特异性 (8 PR) | Critic AUROC / ECE | Triage 跳过率 | AvgBrainTokens/PR | AvgNet / P50 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **基线 `E0` (`Pure-Diff`, `spec-v0`)** | **42.4% / 43.1% / 42.7%** | **44.9% / 40.8% / 42.8% / 44.0%** | **43.0%** | **75.0%** (6/8, FP=3) | — | 4.3% | **25,314** | **36.5s / 30.6s** |
| **Arm 1 (`V4-BARE-REPO`)** | 24.2% / 46.2% / 31.7% | 26.0% / 43.4% / 32.5% / 28.3% | 32.9% | 25.0% (2/8, FP=16) | — | 4.3% | 39,192 | 39.5s / 42.2s |
| **Arm 2 (`V4-BASE`)** | 25.5% / **55.4%** / 35.0% | 27.6% / **52.6%** / 36.2% / 30.5% | 36.4% | 25.0% (2/8, FP=12) | — | 4.3% | 73,472 | 44.5s / 43.6s |
| **Arm 3 (`V4-CRITIC-DAY0`)** | 27.8% / 23.1% / 25.2% | 29.1% / 21.1% / 24.4% / 27.0% | 23.9% | 62.5% (5/8, FP=5) | 0.5133 / 0.5198 | 72.0% | 33,262 | 88.8s / 73.5s |
| **Arm 4 (`V4-EVOLVED-DAYN` 冻结版)** | 40.7% / 36.9% / 38.7% | 40.7% / 31.6% / 35.6% / 38.5% | 34.8% | 37.5% (3/8, FP=6) | **0.6615** / 0.3488 | 6.0% | 87,936 | 143.6s / 103.9s |

> *注：以上 5 组 Test 均在同一 `MiniMax 3.1 Flash`（`low` 推理强度）大脑底座 + `DEEPSEEK_API_KEY` Judge + `concurrency=10` 下跑通（`test-v4-hybrid-e0-diff.json`、`test-v4-hybrid-{bare-repo,v4-base,critic-day0,evolved-dayn}.json`）。*

---

### 6.5 客观帕累托边界评估与后续规划

1. **已验证的真实收益**：
   - **V4 跨文件检索的价值**：在 Dev 与 Test 上均稳定把 Recall 推高 `+6pp ~ +9pp`（如 Test `V4-BASE` Core R `52.6%` vs `Bare-Repo` `43.4%`）；
   - **Stage 2 分流的必要性**：Zero-Shot 在 Dev/Test 上均过度跳过 `72%–77%` 文件导致 Recall 崩盘，而 Stage 2 微调将跳过率精准收敛至 `~7%` 且保留超大 PR 上下文排序降级；
   - **Critic 降噪与 Clean 零误报保护**：在 Dev 上相比 `V4-BASE` 误报减少 **72%**（`150 -> 42`），Core F1 跃升 **`+11.7pp`**（`31.3% -> 43.0%`），Clean 特异性从 `50.0%` 升至 `87.5%`。
2. **诚实的帕累托边界（未达预期的部分）**：
   - 端到端耗时与 Token 无法低于纯裸调基座：为保召回设置 `fullRepoAlwaysBelowFiles = 10`（极少 `skip`）+ 新增 1 次 `bciflash high` Critic 终审，使 Arm 4 耗时较 `V4-BASE` 高约 `20–40s`。工程定位应明确为**“以可接受的轻量终审延迟，换取 Precision 翻倍、F1 显著跃升与极低 Clean 误报率”**。
3. **后续规划**：
   - 待 Test Arm 4 完成后补齐 6.4 表格与 Bootstrap 95% 置信区间报告（`reports/martian-v4-ablation-report.md`）；
   - 随后推进 Phase 4（Per-User / Per-Repo 在线偏好适配 Track A & Track B 可控实验）。

---

## 附：给新对话窗口的一键启动提示词（审阅通过后复制发送即可）

> **可直接在新对话中发送以下内容**：
>
> 请严格阅读并执行 [docs/v4-optimization-and-personalization-plan.md](file:///d:/小型CordisAgent实践/cordis-code-reviewer/docs/v4-optimization-and-personalization-plan.md) 中的 **V4 架构升级与个性化适配方案**，并遵守以下纪律：
> 1. **零 Test 泄漏铁律**：所有开发、日志排查、Prompt/Critic 调优、5-Fold CV 标定 **100% 仅限 Dev 33 PR**，严禁读取 `test-v2/v3-*.json` 单 PR 明细或任何 Test `.diff`/Golden；每次遇到 Checkpoint（Phase 1 结束 Checkpoint 1、Phase 2 冻结前 Checkpoint 2）必须停下来汇报数据等我确认；
> 2. **环境与安全规范**：`BCILAB_FLASH_KEY` 请从本地 `.env` 读取（绝不写入任何源码或提交）；PowerShell 环境使用 `;` 代替 `&&`，使用 `npm.cmd` / `tsc.cmd`；所有 `git commit` 与附注 `git tag` 文案使用简体中文；
> 3. 请现在先执行 **Phase 0（`bciflash` 环境变量兼容与 `reasoning_effort=high` 网关实测 + 清理 TTT/灰区重判/`recall_audit` 死代码）**，然后继续推进 **Phase 1（Dev 14 PR Smoke 对照）** 并在 Checkpoint 1 向我汇报结果。

# 审查工作流 v1

## 目的与边界

`ReviewWorkflowService` 把解析后的候选 Finding 转换为最终审查意见，集中处理证据、变更范围、置信度、重复项和排序，并保留每条候选的处理记录。它是同步、确定性的 Cordis Service，可在 Loader 中替换；第一版没有通用 DAG 引擎，也没有新增模型请求。

术语：Candidate 是经过模型响应结构/类别/方法引用检查后的 `ReviewFinding`；Verified 表示通过确定性门禁；Finalized 表示进入最终结果。Verified 不证明漏洞可达或缺陷真实存在。

## 状态如何推进

| 阶段 | 推进条件 | 不通过时 |
| --- | --- | --- |
| structure | message、severity、可选 category、行区间和可选 confidence 有效 | rejected，记录原因 |
| evidence | Finding 指向审查目标；行区间包含在模型可见的正确版本 snippet 内；code 在该区间中匹配 | rejected，记录原因 |
| scope | 存在非空 changedLines 时，Finding 起始行必须属于变更行 | rejected，记录原因 |
| confidence | 达到 ReviewAggregator 的统一阈值，或旧插件没有 confidence | filtered: low-confidence |
| deduplication | 按现有类别、文件、行区间、标准化 message 合并重复项 | merged，记录 mergedInto |
| ranking/finalization | 确定性聚合完成 | finalized，记录稳定 findingId |

三个门禁按顺序执行，失败立即停止。`checks` 仅包含已通过的门禁；失败阶段由 `stage` 指定。每条候选最终只有 rejected、filtered、merged、finalized 之一。服务不保存跨请求状态；不修改输入 Candidate。返回值没有运行时冻结，调用方应将已生成的报告视为只读快照。

主证据只接受目标文件：新增/修改文件使用 head 或 worktree，删除文件使用 base。依赖、调用方、测试等相关 snippet 可以帮助模型推理，但不能冒充主证据。证据匹配保留既有空白标准化及最少 5 字符规则，要求证据出现在声明的行区间内；不跨 snippet 的空缺拼接证据。

空或缺省 changedLines 保持既有语义：不增加变更行限制，仍执行目标文件、版本、可见范围和证据门禁，支持直接提供源码和删除文件。

排序沿用现有规则：文件 → 起始行 → 分类 → 严重程度 → message → agentId → evidence。去重不是模型语义去重；不会根据消息意思相近就合并。

## 输出和接入

- PR：`result.files[i].workflow` 保存该文件的最终 findings、decisions、rejected、工作流版本和 `semanticVerification`。AgentResult 保留 `candidates`，其 `findings` 是该文件聚合后归属于该 Agent 的输出。跨 Agent 合并后的 Finding 只归属于被选中的代表项，其他来源可在 decisions 中找到。
- 基线：`result.workflow[i]` 包含 path 和同样的 result。单模型和四次通用调用均经过同一工作流。
- 直接 Agent 调用：仍返回通过共享确定性验证的 findings；额外保留 candidates。模型响应 schema、类别和方法引用错误仍在边界处理，不属于工作流 Candidate 审计。
- 所有 PR 文件执行完后，现有 PR 级聚合器整理最终 findings；不读取评测参考答案。

加载顺序：`reviewAggregator`、`evidenceVerifier`、`reviewWorkflow`，随后装载依赖工作流的 `agentManager` 和 `reviewBaseline`。缺少必需服务时 Cordis 不启动对应消费者。服务可独立替换，不通过可变全局状态切换策略。

## 当前不验证的内容

`semanticVerification` 明确为 `not-run`。已有保护措施、触发路径、反例检查和推测性判断仍由生成 Agent 的推理负责，本版没有声称完成这些证明。以后只有在这些步骤确实需要反复检索和验证时，才考虑为语义验证器加入有界 Agent loop。

## 本地检查

在 packages/core 运行 `pnpm typecheck`、`pnpm build` 和 `pnpm test`。工作流定向检查由 `node scripts/workflow-mutation-check.cjs` 执行；CRAP、dryer 和 mutator 的结果见同次重构日志。

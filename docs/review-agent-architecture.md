# PR 审查 Agent 架构

当前本地 PR 主流程包含四个类别专用 Agent：

- `DefectAgent`：行为错误、边界条件、状态变化和错误处理。
- `SecurityAgent`：注入、认证授权、数据暴露、输入校验和其他可利用漏洞。
- `MaintainabilityAgent`：控制流、复杂度、重复、脆弱抽象和长期维护风险；不报告主观风格偏好。
- `PerformanceAgent`：算法复杂度、重复工作、阻塞 I/O、资源泄漏和并发成本；不报告推测性微优化。

四个 Agent 共用 `LLMCategoryAgent` 的请求与校验流程，并通过 `ContextProvider`
取得相同的 PR 文件上下文。`ReviewAggregator` 将旧格式结果规范化为四类 AACR 分类，
补齐行区间、按稳定顺序排序，并合并同类重复项。

`MethodMemoryService` 是只读 Cordis Service，方法目录位于
`packages/core/src/method-memory/catalog.v1.ts`，版本为 `1.0.0`。每条方法记录稳定 ID、
类别、语言、适用条件、检查步骤、所需证据、误报条件和来源。Agent 按类别、文件扩展名、
文件路径、PR 变更文件清单和代码内容检索方法；finding 必须引用当前上下文实际提供的方法 ID。
运行时不会写回方法库。

ContextProvider 支持三个明确模式：

- `diff`：仅向模型提供 Git diff（包含 Git 生成的 hunk 邻近行），不提供完整文件或旧文件。
- `file`：变更后的完整文件、旧文件、diff 和变更行号。
- `repo`：完整文件上下文加最多 8 个直接引用的仓库文件，总大小不超过 64 KiB；所有文件从
  当前 `GitDiffInfo.repositoryPath` 对应仓库的目标提交读取。

Repo 检索不使用跨仓库缓存；目标提交必须属于给定仓库，导入路径不能逃逸仓库根目录。
目前仅解析可直接识别的相对路径导入、C/C++ include 和 Java import；动态导入、复杂别名、
宏系统和传递依赖尚未覆盖。未支持的 `contextLevel` 会直接报错。

实验入口按“单模型、四次通用调用、四类专用 Agent”三种调用架构分别运行方法库启用和禁用两臂，
共六臂。无方法臂在独立 Cordis Context 中禁用 `MethodMemoryService`；其它服务配置与模型参数相同。
带/不带方法共用 Finding schema、证据和变更行校验及 ReviewAggregator，`methodId` 为可选字段，
只有提供适用方法的调用要求引用有效 ID。每个 PR 的臂顺序固定种子随机化并随结果保存。
单模型基线是每个变更文件一次全类别调用，通用基线是每个文件四次无专用角色提示的类别调用，
系统组是每个文件四次类别专用 Agent 调用。
模型 Token 和请求耗时来自 API 响应/调用计时；只有配置输入、输出单价时才计算成本，否则成本
字段为空并记录 `costUnavailableCalls`。

`AacrEvaluationService` 是 Cordis Service，评测入口通过官方 Loader entry 的 Context 解析它，
按仓库相对路径、行区间容差和类别计算诊断指标。批量脚本先完成所选 PR 的全部审查调用，随后
才读取开发集参考评论并交给评测 Service；Service 不访问原始 split 或最终测试集。可选 LLM 裁判
用同一配置的 `llm` Service，按文件比较生成评论与同文件全部参考评论，温度为 0，并实现
一对多覆盖、重复命中去重和 Precision/Recall/Balanced Score。裁判 Token、耗时、模型和成本单独
记录；调用失败时该 PR 的语义分数标记不可用。由于使用本项目配置的裁判模型，结果不声称复现
AACR 论文中的裁判模型，只复用其文件级匹配规则。

AACR 参考评论还带有 `Diff Level`、`File Level` 或 `Repo Level` 的 context 标记。评测器分别
统计各 context 的位置命中和类别加位置召回；未识别或缺失的值归入 `Unknown`。这是位置诊断，
不等同于语义裁判分数，也不会将 context 标签提供给生成审查意见的模型。批量报告记录实际
ContextProvider 模式及配置文件 SHA-256，便于复现实验输入。

运行脚本会在配置文件同目录生成临时 Loader YAML 副本，以保留其中相对插件路径；官方 Loader
可能把归一化后的运行配置写回该副本，因此源配置保持不变。运行时 API Key 由根目录 `.env`
提供，并在导入 Node Loader 前加载，避免 Loader 环境快照覆盖刚读入的变量。

评测报告优先记录 Git revision；若项目尚无提交，则以源码 SHA-256 指纹记录核心源码、评测脚本、
测试、配置、依赖锁文件和 Loader patch。模型、温度、最大输出 Token 与置信度阈值在 Loader 配置及
CLI 覆盖值解析后写入报告。DeepSeek 的 thinking mode 同样是共享配置；当前 benchmark 默认关闭，
避免 thinking 过程耗尽结构化输出的 Token 预算。

当前仓库保留上述四个专用 Agent，旧的 `QualityAgent`、`StyleAgent` 和 `LLMSecurityAgent`
实现已从主代码中清理。已在开发集 Symfony PR 60956 做过三组 smoke：
`dev-symfony-60956-json-retry-v3`。generic 组完成评估但生成 0 条 finding，specialized 和
single-model 因模型 JSON 格式失败而排除；这不是正式 benchmark 成绩。运行器会对 JSON 格式
失败重试一次，逐次记录调用指标；失败 PR 不进入质量指标分母，但其错误、Token 和耗时会保留。
验证集和最终测试集尚未运行，也没有用于修改方法库。

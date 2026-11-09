# AACR-Bench 实验协议

## 数据隔离

PR 划分清单是 `benchmark-results/aacr-pr-split.json`。初始 200 PR 分配由
`scripts/create-aacr-split.py` 生成；当前正式清单再按 bare-cache 完整性筛选为 191 个 PR。
必须按 `githubPrUrl` 作为唯一分组键；同一 PR
在 `positive_samples.json` 与 `negative_samples.json` 的记录始终属于同一 split。
脚本记录原始数据 SHA-256、固定种子，并把参考评论按 PR 分别写入
`benchmark-results/aacr-pr-split-records/{development,validation,test}/`。AACR 原始数据及本地结果目录
均被 `.gitignore` 排除。

本项目的最终数据集已冻结为 191 个 PR：开发集 132 个、验证集 30 个、测试集 29 个。初始 200 PR
划分中有 9 个 PR 因固定 base/head 的 Git 对象闭包不完整而排除（开发集 8 个、测试集 1 个）；
不替换样本、不跨 split 调整，也不再增加数据。有效清单记录筛选信息，原始 200 PR 划分保存在
`benchmark-results/aacr-pr-split-original.json`。评测应以有效清单和三份 complete cache manifest 为准。

- 开发集可用于实现、Prompt 和方法库调整。
- 验证集只用于冻结模型参数、Token 上限和阈值。
- 测试集在代码及配置冻结前不得读取其参考评论或运行审查；只能在最终阶段运行一次。
- 评审调用只从 Git 仓库读取 base/head 内容。数据加载器不得把 `comments`、`category`、
  `is_ai_comment` 或其他参考标签传给 ContextProvider、Agent 或基线 Prompt。

已用于前期链路验证的 Symfony PR 60956 位于开发集。开发/验证期间需保留实验代码和配置
版本记录；不要把调试 finding 写入方法目录。

## 对照组

六个实验臂使用同一 `GitService.getDiff(base, head, repositoryPath)`、ContextProvider 模式、
基础 Finding schema、Finding 校验、JSON mode、一次 JSON 格式纠错重试和 ReviewAggregator。
方法启用与禁用组在独立 Cordis Context 中运行；禁用组的 Loader 配置明确禁用 `methodMemory`，
报告保存两个运行配置哈希。每个 PR 的臂顺序由 run ID 和 PR URL 生成固定种子随机化，并记入结果：

| 实验臂                      | 每个变更文件的模型调用 | 提示差异                                                   |
| --------------------------- | ---------------------: | ---------------------------------------------------------- |
| 单模型全任务（无/有方法）   |                      1 | 一次覆盖四类；配对臂仅在是否提供方法条目上不同             |
| 四次通用调用（无/有方法）   |                      4 | 每类一次且无专属角色说明；配对臂仅在是否提供方法条目上不同 |
| 四类专用 Agent（无/有方法） |                      4 | 每类有专属职责说明；配对臂仅在是否提供方法条目上不同       |

每个方法启用/禁用配置分别启动 Loader Context，但模型和生成参数均来自同一份输入配置与进程环境；
禁用组只将 `methodMemory` Entry 设为 `disabled: true`，所有其它插件保持原配置。每个入口都逐个审查同一 PR 的变更文件。模型和生成参数来自同一个 Loader `llm`
配置；也可用 `--temperature`、`--max-tokens` 与 `--min-confidence` 显式覆盖，并由六个实验臂共用。
DeepSeek thinking 模式由共享 `llm` 配置控制；当前默认关闭以避免推理 Token 耗尽输出上限，
也可用 `--thinking enabled|disabled` 显式指定。当前接口的模式定义见
[DeepSeek Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion)。
ContextProvider `contextLevel` 必须一致。无效 JSON 会按相同规则追加一次请求；重试中的
每次 API 调用分别记录模型、Token、耗时、成本和失败信息。四调用组额外报告真实 Token、耗时和成本，
不得仅凭质量分数声称调用预算公平。API 未返回 usage 时 Token 记录为空并计入
`usageUnavailableCalls`。只有配置了输入/输出每百万 Token 单价才计算成本，否则成本为空，
并报告 `costUnavailableCalls`。

每份运行报告记录 Git revision（仓库尚无 commit 时为 `null`）和源码 SHA-256 指纹。指纹覆盖核心源码、
评测脚本、测试、Loader 配置、依赖锁文件、Loader patch 及本协议文档，以便在未提交工作树中区分
实际被评测的代码状态。报告另保存有效模型参数、配置文件哈希、split 与数据哈希。

成本单价由运行者按实际模型/供应商账单填写根目录 `.env` 中的
`BCIFLASH_INPUT_COST_PER_MILLION` 与 `BCIFLASH_OUTPUT_COST_PER_MILLION`（USD/百万 Token）；
没有填写或供应商没有返回 usage 时不推算成本。

## 单 PR 运行

在 `packages/core` 目录执行。命令通过官方 Cordis Loader 装配插件；`--repo` 可指向任一
本地 Git 仓库。默认配置使用 bciFlash，从根目录 `.env` 的 `BCIFLASH_API_KEY` 读取。可通过 `--config packages/core/cordis.aixj.yml` 显式选择 AIXJ `gpt-5.6-luna` 配置，该配置从 `AIXJ_API_KEY` 读取凭据。

```powershell
pnpm review:local -- --config <full-cordis.yml> --repo <repo-path> --base <base-commit> --head <head-commit>
pnpm review:baseline -- --config <full-cordis.yml> --repo <repo-path> --base <base-commit> --head <head-commit> --variant single-model
pnpm review:baseline -- --config <full-cordis.yml> --repo <repo-path> --base <base-commit> --head <head-commit> --variant single-model-no-method
pnpm review:baseline -- --config <full-cordis.yml> --repo <repo-path> --base <base-commit> --head <head-commit> --variant four-generic-calls
pnpm review:baseline -- --config <full-cordis.yml> --repo <repo-path> --base <base-commit> --head <head-commit> --variant four-generic-calls-no-method
```

单 PR 输出包含仓库与提交、Prompt/方法库版本、Finding、各次模型调用的模型名、Token、耗时、
成本（可计算时）和失败信息。三条命令的上下文模式须保持一致。

## 开发集批量运行

批量入口默认读取 `development`，也可显式选择 `validation`。运行时不打开原始正、负样本 JSON，
也不打开未选择 split 的参考文件；它只在对应 PR 的六组审查调用结束后，校验并读取该 PR 的
参考文件用于诊断。评审服务只收到仓库路径、base/head 和 Git 代码上下文。`--pr-url` 只能在
当前选定 split 中精确筛选。此入口拒绝 `test`；最终测试必须走冻结后的单次流程。

```powershell
pnpm benchmark:aacr -- --dry-run --limit 2
pnpm benchmark:aacr -- --config <full-cordis.yml> --limit 2 --variant all --semantic-judge --run-id dev-smoke
pnpm benchmark:aacr -- --pr-url https://github.com/symfony/symfony/pull/60956 --variant all --semantic-judge --run-id dev-symfony-60956
pnpm benchmark:aacr -- --split development --limit 2 --variant all --temperature 0.2 --max-tokens 3000 --min-confidence 0.5 --semantic-judge --run-id dev-tuning-01
pnpm benchmark:aacr -- --split development --limit 2 --variant all --thinking disabled --temperature 0.2 --max-tokens 3000 --min-confidence 0.5 --run-id dev-thinking-disabled-01
pnpm benchmark:aacr -- --split validation --config <candidate-cordis.yml> --variant all --semantic-judge --run-id val-candidate-01
pnpm test:split
```

Git 对象缓存在 `benchmark-results/aacr-code-cache/repositories/` 下的 bare repositories 中，
每个 split 的完整性记录位于 `benchmark-results/aacr-code-cache/manifests/{development,validation,test}.json`。
缓存清单必须为 `complete`，否则评测器会拒绝运行。评测器通过 Git 命令从本地 bare cache 读取固定
base/head 和 diff；运行时设置离线模式，不按需联网获取缺失对象。历史目录 `benchmark-results/repositories/`
不是当前评测入口使用的缓存路径。每个 PR 的审查与评估结束后，
运行报告会原子写入 `benchmark-results/runs/` 作为 checkpoint；`status` 为 `running` 表示批次未完成，
`completedPrCount` 表示已完成 PR 数。可用 `--offset N --limit M` 对同一 split 分段运行，使用新的
`--run-id` 保存每段报告。该运行器目前输出文件路径、行区间与类别重合诊断；
默认只输出位置/类别诊断，以及按参考评论 `context`（Diff/File/Repo/Unknown）分层的召回诊断，
`semanticScore` 为 `null`。加 `--semantic-judge` 后，评测 Service
使用 Loader 中同一个 `llm` 模型，以温度 0、每条生成 Finding 一次调用 AACR 文件级同文件语义
匹配提示；报告裁判模型、Token、耗时和可计算成本。该口径复用 AACR 的匹配粒度与一对多覆盖
逻辑，但裁判模型是本项目配置模型，不冒称与 AACR 原始论文的裁判配置相同。`--dry-run` 不克隆仓库、不启动 Loader、不调用模型，
也不输出参考评论内容。正式结果包含每个 PR 的生成 Finding、逐次模型调用详情、整体与按语言、
AACR 类别和参考评论 context 分层的诊断，
以及数据哈希、代码修订、配置文件哈希、模型用量、Prompt 和方法库版本；这仍不能替代官方语义指标。

只有成功完成审查的 PR 才计入位置/类别/语义质量指标；模型调用失败会增加 `failedPrCount`，并使
批量命令非零退出。失败 PR 的 Token、耗时与错误仍保留在报告中，不会把失败折算成零召回。
`--dry-run` 只校验清单和开发集元数据，不读取参考评论或仓库代码。

默认 `packages/core/cordis.yml` 装配完整服务图与四个类别 Agent，所有插件由官方 Loader
加载。批量实验为无方法组生成同目录的临时配置副本并禁用 `methodMemory`；类别 Agent 与基线服务将其声明为可选依赖，
因此无方法组仍使用相同的模型调用、基础输出结构、证据/位置校验和聚合。`methodId` 在共同 schema 中为可选字段；
带方法组要求其引用当前提示中提供的方法 ID，无方法组不获得方法条目且不要求该字段。LLM API Key 从根目录 `.env` 的 provider 对应变量注入；不得在 YAML 中填写明文密钥。AIXJ provider 配置 `rateLimitRetryMaxAttempts: 0`，429 直接记录失败，不执行 bciFlash 的长等待策略。
`review:local`、`review:baseline` 和批量入口均支持 `--config <cordis.yml>`，适合用另一个配置
文件覆盖实验参数。启动脚本在导入 Loader 前加载根目录 `.env`，避免 Node Loader 的环境快照
丢弃该密钥。完整配置启动时已观察到四类 Agent 与 AgentManager 装配，随后无效提交由 Git
拒绝，未进入模型调用。

Cordis Loader 0.13.1 的 inject/isolate helper 原先通过未声明的 `ctx.loader` 快捷属性访问
Loader；在 Cordis 3.18 下该属性可能为 `undefined`。仓库通过 pnpm patch 将这两处改为从 Context
读取 `loader` 服务，再调用 `entries()`。`tests/cordis-loader.test.ts` 会启动完整官方 Loader
配置并断言没有该 TypeError，随后确认请求在 Git revision 校验阶段失败、未调用模型。
此补丁仅针对 `@cordisjs/loader@0.13.1` 的访问兼容问题，升级 Loader 时应重新验证并评估是否移除。

烟测只验证初始化和 Git 校验路径，不代表成功审查了 PR，也不调用模型。运行器会把输入配置复制到
同目录的临时 YAML 交给官方 Loader，再在停止时删除；Loader 对运行时配置的回写不会改动源配置。
若进程异常退出遗留副本，下一次启动会清理由本工具创建且对应进程已退出的临时文件。

## 当前状态与未完成项

开发集 Symfony PR 60956 已进行链路 smoke，但专用 Agent 和单模型调用出现 JSON 正文解析失败；
generic 组完成了评估但未检出该 PR 的两条参考评论。这些都不是正式成绩。当前有效数据集为开发集
132 个、验证集 30 个、最终测试集 29 个 PR，完整数据集实验尚未运行。先用开发集确认结构化输出稳定，
再用验证集冻结模型参数、Token 上限、置信度阈值、上下文模式和语义裁判设置。冻结后记录源码指纹与配置哈希，
再运行最终测试集的冻结实验矩阵一次；不得用最终测试结果修改 Prompt、方法库或参数。

## 开发集只读面板

使用 `pnpm dashboard` 启动本机实验面板，默认地址为 `http://127.0.0.1:4178`；端口可通过
`CORDIS_DASHBOARD_PORT` 设置，报告目录可通过 `CORDIS_DASHBOARD_REPORTS_DIR` 设置。面板是独立
Cordis 插件服务，不会随评测 Loader 自动启动。它只读取 `benchmark-results/runs/*.json` 中的
checkpoint，提供运行汇总、实验臂/PR 指标和按需查看的生成 Finding，并每 5 秒刷新运行中的报告。
面板提供 checkpoint 运行进度、development 多轮调优趋势、实验臂质量指标与质量-成本散点，以及逐 PR 配对变化图；
调优趋势默认只纳入 development、已完成、实际模型为 `bcilab-flash` 且有语义分数的运行；界面可切换模型、
运行状态和无评分运行显示选项。模型过滤优先使用报告记录的实际调用模型，缺少调用记录时才使用配置模型。
跨不同 PR 子集或实验设置的运行仍需结合表格配置核对，不应仅凭曲线判断优劣。运行报告记录的估算成本或历史配置缺失时，图表会显示不可用，不会按零处理。
服务只绑定 `127.0.0.1`，API 仅允许 GET；不会启动实验、调用模型、读取标注文件或修改报告。较早的运行报告没有
checkpoint 时间序列，只能显示最新进度；新运行会将时间、完成 PR 数、失败实验臂数和累计 429 等待写入报告。

## 429 与过载恢复

`LLMService` 遇到 HTTP 429 会保留原请求并自动重试。正式配置固定等待 5 分钟后再试，最多额外重试 5 次（初始请求加 5 次重试）；若响应的 `Retry-After` 要求更长等待，则遵守服务端要求。当前服务内所有并发请求共享冷却窗口，避免同一批实验同时重试。等待时 `ctx.stop()` 会取消请求。每次成功调用记录 `rateLimitRetries` 与 `rateLimitWaitMs`，批量报告按实验臂汇总；超过 5 次重试仍为 429 时，该调用失败并将错误写入运行报告。其它 HTTP 状态仍快速失败。

bciFlash 实验服务的账号级并发上限为 3。`LLMService` 默认以 `maxConcurrentRequests: 3` 在请求层排队；同一进程中相同 endpoint/API key 的服务实例共享并发计数和 429 冷却。等待请求可在 `ctx.stop()` 时取消。由于 Cordis Loader 可能为隔离 Context 提供独立模块实例，账号级限制不能只依赖单实例内存状态；正式实验还必须保证同一账号没有其他 benchmark 或客户端占用配额，并建议通过 `AACR_LLM_MAX_CONCURRENT_REQUESTS=1` 做保守恢复探测。不要同时启动多个 benchmark 进程共用同一实验室 API 凭据，否则各进程的本地并发上限会相加。短暂网络断连或请求超时最多额外重试 2 次，采用 5 秒起步、最多 30 秒的指数等待；此项与 HTTP 429 退避分别计数，成功调用记录 `transientRetries` 和 `transientWaitMs`。永久性 HTTP 错误仍快速失败。日志和错误文本会遮蔽 API 凭据。

`--variant all` 运行单模型、四次通用调用、四类专用 Agent 三种架构各自的带/不带方法组，形成六臂矩阵；也可通过 `--variant specialized-no-method` 等参数单独运行开发 smoke。聚合器旁路与总 Token/成本匹配仍属后续实验，当前矩阵不能用于声称完成这两项比较。实验臂完整定义、文件级语义评分、开发集调优流程、配对统计和冻结门见[实验设计与后续开发路线图](实验设计与后续开发路线图.md)。

# 上下文策略

本次是替换性重构：删除旧 GitContextPlugin、ContextLevel 和固定 diff/file/repo 选择分支。
旧 contextLevel/includeDiff/includeOldContent 配置会报错，不进行兼容转换。

## 配置

官方 Loader 加载 `plugins/harness/context-policies.js`。该插件向当前 HarnessRegistry
注册四个独立策略，HarnessRuntime 每次 PR 绑定固定的 ID、版本和有效配置，任务结束释放租约。

```yaml
- id: contextPolicies
  name: ./dist/plugins/harness/context-policies.js
- id: harnessRuntime
  name: ./dist/plugins/harness/harness-runtime.js
  config:
    spec:
      schemaVersion: 1
      id: local-development
      context:
        id: evidence-first
        version: 1.0.0
        config:
          previousVersion: false
          dependencies: true
          callers: true
          tests: true
          configs: true
          routes: true
```

Registry 和 Git 服务须装载。策略 ID 对应关系如下：

HarnessRegistry、HarnessRuntime 和 HarnessLifecycle 都属于当前根 Context。插件注册项随插件卸载移除，重复能力 ID 会报错，注销会校验注册实例；两个独立 Loader Context 不共享注册表。审查任务通过 `bindAsync()` 获取生命周期准入，更新入口先关闭新任务、等待现有租约释放，再执行 Loader 更新并校验能力，成功后重新开放；失败会保持关闭，直到修复。第一版只保证受控 `updateHarnessPlugins()` 路径，运行中不得直接调用 Loader entry 的卸载或更新。

| ID | 实现 | 目标片段及顺序 | 默认配置 |
| --- | --- | --- | --- |
| diff-only | DiffOnlyPolicy | head/worktree 的 diff hunk 原始代码行，再放 base 侧 hunk；不发送完整 patch 头 | previousVersion: true |
| file | FilePolicy | 目标当前文件，再放可选旧版本；删除文件使用 base | previousVersion: false |
| related-file | RelatedFilePolicy | 目标文件、可选旧版本、直接依赖、调用方、相关测试、祖先配置、路由 | previousVersion: false；其他五项均 true |
| evidence-first | EvidenceFirstPolicy | 变更行所在最内层函数/类、可选旧版本证据、同文件调用方、依赖、外部调用方片段、测试、配置、路由 | 同 related-file |

每种策略只接受表中自己的布尔配置。未知字段或非布尔值在任务开始前报错。
previousVersion 控制额外 base 代码；删除整个文件时 base 是唯一可用的目标来源，始终保留。
同类型关联文件按路径稳定排序；重复来源区间只发送一次。EvidenceFirst 优先选择变更所在声明，
不能映射到声明的变更行使用前后各三行的窗口并合并相交或相邻窗口。片段以完整原始行选取，
同一行上的其他语句、所选声明内的嵌套声明以及窗口内的相邻代码也会包含。

## 唯一代码输入与证据

AgentContext 的代码只存在于有序 `snippets`，没有第二套 content/oldContent/diff 字段。
单段记录 `kind`、可选 `symbol`、`reason.code/detail` 和 `source`：

- `path`：仓库相对路径。
- `side`：base、head 或 worktree。
- `revision`：提交 SHA；worktree 为 null。
- `startLine/endLine`：原文件一开始计数、含两端的行号。
- `contentHash`：实际片段 UTF-8 内容的 SHA-256。

Git 入口将提交引用解析成固定 SHA。head 审查只读取目标提交，工作区审查读取工作区，
不会把 base 关联文件冒充成 head。工作区内容以哈希标识，需重现时应保存检查命令导出的文档。
缓存只属于单次上下文构建，不跨并发任务共享可变数据。
关联发现用 Git cat-file 批量读取同一提交的源文件，随后用 AST 验证关系；不改变选择规则。

两个模型审查入口使用同一个 renderContext，每行显示原始行号，附带来源和选择原因。
每次请求、响应重试和请求失败都在 LLMCallMetrics.context 保存 ContextTrace：策略版本、
文件清单、有序片段来源、选择原因、字节数、文档哈希和诊断信息。AgentManager 文件结果也保留清单。
模型 finding 必须引用实际展示的目标文件对应版本代码，且行号落在所选区间内；
关联文件和额外旧版本内容不能作为目标新代码证据。

Token 使用现有供应商 usage（promptTokens/completionTokens/totalTokens），与每次调用的清单并列保存。
缺失 usage 标为不可用；不伪造片段 Token，不新增预算、估算或裁剪。

## 第一版解析范围

TS/JS 的函数、类、方法、箭头函数和函数表达式使用 TypeScript AST 解析。
直接依赖支持相对 ES import/export，含扩展名替换及 index.ts/index.js 等候选。
调用方是相对导入目标的具名、别名、默认或命名空间直接调用，以及同文件直接调用。
这是语法关系选择，不是完整类型系统调用图；动态派发、CommonJS require、路径别名、
包解析、传递 re-export 和复杂跨文件调用图尚未实现，诊断清单会记录范围。

测试采用直接导入关系或同目录/`__tests__` 中的同名 test/spec 文件。
配置采用目标目录及祖先目录的 package.json、tsconfig*.json、*.config.js/ts 等。
路由采用 routes/router 目录或同类文件名且直接导入目标的 TS/JS 文件。
关闭 tests/configs/routes 后，不能通过依赖或调用方通道重新进入这些文件。
非 TS/JS 目标仍可生成 diff、完整文件或行窗口，记录符号分析不可用；不声称支持该语言调用图。
二进制、扩展名和文件读取限制仍由 Git 数据源处理。

## 本地检查

在仓库根目录构建：

```powershell
pnpm --filter @cordis-reviewer/core build
```

在 `packages/core` 使用真实 Loader 生成可审阅文件，不装载模型服务、不访问参考评论：

```powershell
pnpm context:inspect --base <base-sha> --head <head-sha> --repo <local-repository> --policy evidence-first --output context.json
```

省略 head 检查工作区；省略 policy 使用配置中选择的策略和参数。
导出包含 Harness 快照、完整片段文档、来源清单与实际渲染文本。
真实审查的 JSON 结果中查看 `files[].results[].llmMetrics[].context`，
单模型入口查看 `calls[].context`；同时查看供应商 Token 用量。

本次测试检查策略切换、选择规则、来源行号与哈希、稳定顺序、旧字段拒绝、
模型实际输入和每次调用清单。少量本地 PR 只做功能检查，不进行开发集排名。
未加入 Token 预算、超大文件或预算不足测试。

## 术语

Policy：从固定仓库版本中选择有序证据的规则。
Snippet：带原文件行号和版本的连续代码片段。
Document：一次文件审查实际选择的全部片段及诊断。
Trace：可存入调用结果的来源清单，不重复存储源码。
Harness：一次 PR 绑定的策略身份、版本、配置与生命周期租约。

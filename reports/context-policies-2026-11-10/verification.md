# 上下文策略替换性重构：验证记录

日期：2026-11-10。任务范围以用户最新修正为准：删除旧上下文兼容分支，先完成可替换策略及来源追踪；不实现 Token 预算、估算和裁剪，不增加超大文件或预算不足测试，不运行开发集排名。

## 完成内容

- 四个策略：DiffOnlyPolicy、FilePolicy、RelatedFilePolicy、EvidenceFirstPolicy；使用现有 Harness 注册、绑定和生命周期机制。
- 唯一代码输入是有序 snippets。每段包含路径、base/head/worktree、固定提交或工作区标识、原始起止行、内容哈希、选择原因、类型和可选符号名。
- 两个模型调用入口使用同一渲染器；正常响应、重试和失败均保留 ContextTrace。供应商 usage 与清单并列保存；缺失 usage 保持不可用，不估算片段 Token。
- 删除旧 GitContext 插件、ContextLevel/RepositoryContext、content/oldContent/diff 等 AgentContext 代码通道、旧配置分支、旧关联文件工具和旧测试；旧字段直接拒绝。清理对应的旧 dist 插件产物。
- 新增 context:inspect 命令，可通过真实 Loader 导出上下文、来源清单和渲染后的输入，不装载 LLM 服务。

## 自动检查

在 packages/core 运行：

```powershell
pnpm build
pnpm typecheck
pnpm exec vitest run --coverage --coverage.reporter=lcov --coverage.reporter=text --coverage.include=src/context/** --coverage.include=src/plugins/harness/context-policies.ts --coverage.include=src/plugins/services/git.ts
pnpm harness:smoke
crapper --use-existing-coverage src/context src/plugins/harness/context-policies.ts src/plugins/services/git.ts
dryer --threshold 0.8 src/context src/plugins/harness/context-policies.ts
```

结果：23 个测试文件、95 项测试通过。src/context 模块行覆盖率 100%，函数覆盖率 100%，分支覆盖率 98.01%。CRAP 检查范围为上述上下文实现、注册入口及 Git 数据源，最大值 9.0；按实际数值检查，没有 >=10 的函数。Dryer 未发现 >=0.8 的重复候选。

官方 Loader 冒烟检查使用本地 HTTP 模型替身，共六次请求，覆盖策略替换、独立 Loader、禁用、重新装载和任务租约；不访问外部模型。git diff --check 通过，控制台的 CRLF/LF 通知不是空白错误。

## 变异测试

可重现命令（packages/core 工作目录）：

```powershell
mutator --use-existing-coverage --mutate-all --max-workers 2 --test-command "node D:/小型CordisAgent实践/cordis-code-reviewer/packages/core/scripts/context-mutation-check.cjs" src/context
```

最早一轮测试因隔离 worker 的 tsconfig 继承路径错误而未实际运行，所得结果作废。当前脚本只修复私有 worker 的配置，并使用绝对 Vitest 入口，已确认实际执行测试。

最终逐项结果和剩余位置保存在 mutation-review.json，原始 EDN 保存在 metrics/mutate。测试杀死所有已发现的非等价变异；剩余五处为 `??` 改为 `||`：固定提交/变更类型字符串、非空 SnippetKind 枚举及 hunk 数字捕获。有效输入域下行为相同（数字捕获 `"0"` 本身也为真值），没有编造不合法输入去提高分数。空字符串 ES 导入名是合法反例，已单独测试并杀死该处变异。

完整运行共 200 个位置：194 个被杀死、5 个等价存活、1 个签名行被覆盖率工具漏标。原始工具显示 97.5%；额外签名检查单独记录，没有将多轮运行的重复计数累加。

默认参数 startLine 的 V8 签名行映射未命中；另外以 --no-coverage 执行该变异，确认测试将其杀死。报告明确区分等价存活和测试失败，不宣称工具原始结果为零存活。

## 本地 PR 功能检查

仅使用已缓存代码，不使用参考 finding、不评分、不排名。Git 设置 CORDIS_GIT_OFFLINE=1，禁止缺失对象的惰性网络获取。

| 本地 PR | 变更代码文件 | 策略 | 文档 | 片段 |
| --- | ---: | --- | ---: | ---: |
| React 31844 | 1 | diff-only | 1 | 22 |
| React 31844 | 1 | file | 1 | 1 |
| React 31844 | 1 | related-file | 1 | 4 |
| React 31844 | 1 | evidence-first | 1 | 14 |
| three.js 31402 | 4 | diff-only | 4 | 20 |
| three.js 31402 | 4 | file | 4 | 4 |
| three.js 31402 | 4 | related-file | 4 | 63 |
| three.js 31402 | 4 | evidence-first | 4 | 68 |

共二十份文档、196 段来源，全部逐段回查原提交、原始行号、片段内容、SHA-256、选择原因和记录顺序。两个 PR 的 evidence-first 整体导出再次生成后均逐字节一致。检查模型调用数为零。可在仓库根目录重跑：

```powershell
node reports/context-policies-2026-11-10/verify-exports.mjs
```

导出示例：

```powershell
pnpm context:inspect --repo ../../benchmark-results/aacr-code-cache/repositories/facebook__react.git --base 8f92ea467e2672a436e3e032299d5230d03187ed --head 59812014eb10e8c0aec7e1890e38dbc22951caab --policy evidence-first --output ../../reports/context-policies-2026-11-10/react-31844-evidence-first.json
```

## 范围与交付状态

符号解析第一版支持 TS/JS；调用关系是相对 ES 导入及直接调用的语法关系，不是完整类型调用图。动态派发、CommonJS、路径别名、传递 re-export 等尚未实现，并写入诊断。其他受支持源文件可使用完整文件、diff 或原始行窗口。

所有源码开发和验证在当前工作区完成。初始工作区已有相互依赖、部分同文件重叠的未提交改动，因此未自动提交或推送。task-changes.json 相对于任务开始时的快照列出本次变化；actions.md 记录执行动作与原因。原有改动未被重置。

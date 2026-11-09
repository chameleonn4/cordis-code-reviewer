# 开发计划

> 最后更新：2026-11-03
> 当前阶段：核心实现和数据隔离已有初版。AACR-Bench 数据集冻结为开发集 132、验证集 30、最终测试集 29 个 PR；另有 9 个对象闭包不完整的 PR 从原始划分排除，不再扩充数据。开发集 Symfony PR 60956 的单 PR smoke 不是正式成绩。完整开发集与验证集尚未运行，代码/配置尚未冻结，最终测试集未运行。后续实验设计、开发集调优步骤、评分指标及冻结门见[实验设计与后续开发路线图](实验设计与后续开发路线图.md)。

> 数据口径：本文后续“235 个样本”和 2026-10-29 的纯 LLM/Harness 数字是历史合成样本实验记录，不属于 AACR-Bench 真实 PR 评测，也不用于当前三组比较；AACR 评测入口不读取旧样本。

### 2026-11-03 本地 PR 审查链路进展

- [x] 以本地 Git 仓库的 `base/head` 为第一版输入边界
- [x] `GitService` 使用参数化 Git 调用读取文件变更、旧/新内容和新增行号
- [x] `AgentContext` 增加变更类型、旧内容、变更行和增删统计
- [x] `AgentManager.reviewPullRequest()` 聚合一次 diff 中多个文件的审查结果
- [x] `review:local` / `review:baseline` 使用官方 Loader，并支持显式指定配置文件
- [x] 增加 Git diff 与 PR 调度测试
- [ ] 在新 PR 评估链稳定后移除 235 个临时样本
- [x] 接入 AACR-Bench 真实 PR benchmark；按原 PR 级 split 保留 132/30/29 个完整缓存样本，不替换或跨 split 调整 PR

### 2026-11-03 AACR 方法记忆与对照实验进展

- [x] Finding 统一 AACR 四类、文件路径、闭区间行号和证据字段
- [x] 以 Cordis `MethodMemoryService` 提供版本化只读方法目录；finding 必须引用有效方法 ID
- [x] ContextProvider 支持 diff-only、完整文件和有界 repo 直接引用上下文
- [x] Repo 检索从指定仓库和目标 commit 读取，不缓存跨仓库内容
- [x] 四类类别 Agent、单模型全任务基线、四次通用调用基线使用共享 LLM 配置和结果校验
- [x] 记录实际模型、Token usage、耗时、Prompt/方法库版本、成本可用性与失败信息
- [x] 插件装配依赖显式声明；临时完整配置的 Loader 冒烟可加载全部服务并到达 Git 校验
- [x] 开发集批量运行器：校验 split 清单和逐 PR 参考文件哈希；参考评论在全部对照组审查结束后才加载
- [x] 提供默认完整 `cordis.yml`，装配四类 Agent、上下文、方法记忆、Git、LLM、聚合、基线和评估服务
- [x] 修复 Loader 0.13.1 inject/isolate helper 访问 `ctx.loader.entries` 的兼容问题，并加入启动回归断言
- [x] 使用默认完整配置启动服务图；无效提交在 Git 校验阶段按预期失败，未进入模型调用
- [x] 运行时使用同目录临时 Loader 配置副本，避免官方 Loader 回写源 `cordis.yml`
- [x] 新增 Cordis `AacrEvaluationService`：文件级 LLM judge 一对多语义匹配、类别与位置诊断；位置/类别诊断按类别和语言汇总
- [x] 增加按 AACR reference context（Diff/File/Repo/Unknown）分层的位置和分类召回诊断
- [x] Split v2 按 PR 分别保存参考文件；开发集运行器不读取原始正/负样本 JSON，也不打开验证/测试参考文件
- [x] 六个实验臂统一使用 JSON mode、一次格式错误重试和 ReviewAggregator 置信度阈值；逐次记录调用 Token/耗时/成本，失败 PR 不进入质量分母
- [x] 方法插件消融：单模型、四次通用调用、四类专用 Agent 各有带/不带方法版本；无方法版本在独立 Loader Context 中禁用 `methodMemory`
- [x] AgentManager 将 Agent 失败详情写入 PR 结果；评估报告区分失败数与有效评估数，失败批次非零退出
- [x] 使用合成数据增加 split 回归测试；`pnpm test:split` 验证 PR 互斥和参考文件隔离
- [x] 开发集 Symfony PR 60956 三组 smoke：run `dev-symfony-60956-json-retry-v3`；generic 组成功，另外两组仍有解析失败，所有 finding 为 0
- [x] 开发集定向复测：关闭 DeepSeek thinking 后 `dev-symfony-60956-all-thinking-disabled-v2` 三组全部完成；专用/单模型各生成 1 条、通用组 0 条；语义裁判均未匹配参考评论。仅为单 PR smoke，不作为正式成绩
- [x] 批量入口增加 `--split validation`；按所选 split 只读取该 split 的 PR 参考文件，`test` 仍被拒绝
- [x] 评测 CLI 支持显式覆盖温度、最大输出 Token 与置信度阈值，并记录实际生效值
- [x] DeepSeek thinking mode 可配置并写入报告；默认关闭，避免推理 Token 耗尽 JSON 输出预算
- [x] 三组逐次模型调用记录 Token、耗时、成本、finish reason、正文长度与拒答标记
- [x] 批量报告保存生成 Findings，支持复核位置/类别和语义裁判诊断
- [x] 评测报告增加源码 SHA-256 指纹，覆盖尚无 Git commit 时的代码版本追溯
- [x] 使用 split-scoped Git bare cache 保存完整 base/head 对象闭包；评测离线读取缓存，报告逐 PR 原子 checkpoint，支持 `--offset` 分段
- [x] LLM 客户端遇到 429 时固定等待 5 分钟、最多额外重试 5 次；若 `Retry-After` 更长则遵守服务端要求；共享服务冷却、可取消等待，并记录重试统计
- [x] 增加可切换的 AIXJ `gpt-5.6-luna` provider 插件；默认使用 `AIXJ_API_KEY`，429 和网络错误按 provider 配置快速失败
- [ ] 按实验矩阵补齐无方法基线、方法插件消融、聚合器消融、成对统计与最终冻结流程；详见[实验设计与后续开发路线图](实验设计与后续开发路线图.md)
- [ ] 仅用开发集调整；用验证集冻结；冻结后运行一次最终测试集
- [ ] 输出含代码版本、数据哈希、split、配置、方法库版本、命令和结果的复现报告
- [ ] 用开发集修复并复测模型 JSON 空正文/非 JSON 正文，再开始较大规模运行
- [x] 默认 `cordis.yml` 装配完整运行时插件，凭据和可选成本单价仅从环境变量读取
- [x] 用默认完整配置完成本地 PR 无模型调用烟测；确认服务装配成功且没有 Loader TypeError

---

## 一、当前状态

### ✅ 已完成

#### Cordis 插件架构

- [x] `BaseAgent` 继承 `Service`，Agent 即插件
- [x] `ctx.plugin()` 加载服务与 Agent
- [x] **AgentRegistry**：Agent 通过 `ctx.inject(['agentRegistry'])` 自注册，`ctx.effect` 负责注销
- [x] `AgentManager` 通过 `static inject = ['agentRegistry']` 消费注册表，支持后加载 / 卸载 / 重载
- [x] 生命周期管理（`start` / `stop`，有序注销）
- [x] Context 类型扩展（`ctx.llm`、`ctx.agentRegistry`、`ctx.agentManager`、各 Agent）
- [x] **配置驱动模式**：官方 `cordis/loader` + `cordis.yml`，业务代码零 `ctx.plugin()`
  - 配置使用官方 EntryOptions 格式，插件从构建后的 `dist/*.js` 加载
  - `cordis-start.mjs` 通过官方 CLI 启动并加载开发环境变量
- [x] Service 现代写法：`super(ctx, config)` + `static [Service.provide]`，config 由框架注入
- [x] **可逆副作用**：定时器改用 `ctx.setTimeout()`；LLM 在途请求在 `stop()` 时统一 abort
- [x] 新增生命周期与并发状态测试（`tests/cordis-lifecycle.test.ts`、`tests/base-agent-status.test.ts`）

#### LLM 集成（真实调用，无 mock）

- [x] `LLMService`（OpenAI 兼容协议）
- [x] 模型：`deepseek-flash`，`https://api.deepseek.com`
- [x] 密钥仅存 `.env`，配置只写 `apiKeyEnv`，无明文硬编码
- [x] `LLMSecurityAgent`：语义分析 + 结构化输出
- [x] 输出 Schema 校验（`hasIssues` / `findings` / 必填字段）
- [x] 证据校验（evidence 必须真实存在于代码中，支持多行）
- [x] 置信度降级（< 0.5 降为 `info`）
- [x] 失败降级（解析失败 / 调用失败返回空，不抛错）
- [x] 统一漏洞类型词表 + 中英文归一化

#### Agent 系统

- [x] `SecurityAgent` — 规则安全检查
- [x] `LLMSecurityAgent` — LLM 深度安全分析
- [x] `QualityAgent` — 代码质量检查
- [x] `StyleAgent` — 代码风格检查
- [x] 状态与统计（处理文件数、发现问题数、耗时）

#### 并发与调度

- [x] Semaphore 信号量
- [x] `AgentPool` 单实例多任务 + 等待队列
- [x] `AgentManager` 批量审查、任务追踪、统计汇总
- [x] **并发策略唯一来源**：`AgentManagerConfig`（`defaultConcurrency` 必填 + `agentConcurrency` 按 ID 覆盖）
- [x] Agent 不再持有 `maxConcurrency`；`AgentPool` 并发数必填，无隐式默认值

#### 测试数据集（235 个样本）

- [x] 安全问题：140 个
  - 有标注：120 个（sql-injection / xss / hardcoded-secrets / insecure-crypto / path-traversal / command-injection / ssrf / xxe / csrf / deserialization / regex-dos）
  - 无问题负样本：20 个（用于误报率测量）
- [x] 代码质量：60 个
- [x] 代码风格：35 个
- [x] 每个样本含预期问题、行号、CWE/OWASP、难度
- [x] 修正 10 个不成立的 XXE 样本（原用 `xml2js` 等不解析外部实体的库）

#### 评估体系

- [x] `SampleLoader` 样本加载
- [x] `AgentEvaluator`：Precision / Recall / F1、TP/FP/FN
- [x] 匹配口径：类型一致 + 行号 ±2 容差
- [x] 分层抽样（按 subcategory 轮询），消除采样偏差
- [x] `benchmark` 只评估安全类样本，避免对象错配
- [x] **对照实验**：纯 LLM 直出 vs Cordis Harness（同模型、同样本、同评估器）

#### 演示与测试

- [x] `pnpm demo:cordis` — Cordis 架构
- [x] `pnpm demo:llm` — 端到端审查
- [x] `pnpm demo:pool` — 并发控制
- [x] `pnpm demo:config` — 配置驱动
- [x] `pnpm test` — AgentPool 5/5 通过
- [x] `pnpm typecheck` — src/demo/scripts/tests 全量类型检查

#### 工程化

- [x] PowerShell 控制台 UTF-8 永久修复（`$PROFILE` + `chcp 65001`）
- [x] ESLint 配置覆盖 demo/scripts（`tsconfig.eslint.json`）

---

## 二、当前指标（2026-10-29）

### 对照实验 A：检出能力（20 个有问题的安全样本）

| 指标         | 纯 LLM 直出 | Cordis Harness |
| ------------ | ----------- | -------------- |
| Precision    | 69.2%       | **81.8%**      |
| Recall       | 90.0%       | 90.0%          |
| F1           | 78.3%       | **85.7%**      |
| TP / FP / FN | 18 / 8 / 2  | 18 / 4 / 2     |

### 对照实验 B：误报专项（20 个无问题样本）

| 指标           | 纯 LLM 直出 | Cordis Harness |
| -------------- | ----------- | -------------- |
| 总误报         | 4 条        | **1 条**       |
| 平均每样本误报 | 0.20        | **0.05**       |
| 非结构化输出   | 6/20        | **0/20**       |

> 口径说明：以上为 20 样本规模的方向性结论，全量需运行 `pnpm compare`（120 个正样本 × 2 臂）。

---

## 三、Cordis 架构审计与整改（2026-10-29）

> **审计结论（整改前）：底层是真 Cordis，编排是自研。形似 7/10，神似 4/10。**
>
> 不是套壳：cordis 3.18.1 真实承担插件加载、服务注册、事件分发、启动停止。
> 但 Cordis 的“神”——依赖声明、可逆副作用、框架驱动的插件图——基本没有落地。
> 最硬的证据：`AgentManager` 的“自动发现”在 cordis v3 下扫不到服务；后加载 Manager 时发现 0 个 Agent。
>
> **整改状态（2026-10-29 更新）：T1–T6 已全部落地。**
> F1 / F2 / F3 / F5 / F6 已修复；F4 选择方案 B（保留简化加载器并修正文档）。
> 下方保留审计时的原始证据，作为变更依据；完成项已在 3.3 / 3.5 勾选。

### 3.1 评分表（整改后）

| 维度              | 整改后现状                                                     | 判定                          |
| ----------------- | -------------------------------------------------------------- | ----------------------------- |
| 插件加载          | `ctx.plugin()` 加载 Agent、LLM、Manager                        | ✅ 真实使用                   |
| 服务注册          | 全部 `extends Service` + `declare module 'cordis'`             | ✅ 真实使用                   |
| 生命周期          | `ctx.start()` / `ctx.stop()`；定时器与在途请求绑定 scope       | ✅ 可逆                       |
| 事件总线          | `agent:registered` / `agent:unregistered` 由 Registry 统一发出 | ✅ 单一事实来源               |
| 依赖注入          | Registry、Manager、LLM Agent 均使用 `inject`                   | ✅ 关键链路已声明依赖         |
| 可逆副作用        | `ctx.setTimeout()` + `ctx.effect()` + LLM `stop()` 统一 abort  | ✅ 已落地                     |
| 配置驱动          | 官方 `cordis/loader`；配置由官方 Loader 装配                   | ✅ 已切换                     |
| 动态发现 / 热插拔 | `AgentRegistry` + `start()` 补拉 + 事件通知                    | ✅ 后加载 / 卸载 / 重载已验证 |
| 并发模型          | `activeTasks` 计数派生 `status`；AgentPool 由 Manager 管理     | ✅ 状态可信                   |

### 3.2 问题清单（按严重度）

#### F1 [P0] ✅ 已修复：“自动发现 Agent”实际失效

- 位置：`packages/core/src/services/agent-manager.ts:90-109`
- 现象：`Object.keys(this.ctx)` 在 cordis v3 只返回 `root / reflect / scope / registry / lifecycle / baseDir`；Service 存在内部 symbol store，通过 Proxy `get` 暴露，不会出现在可枚举属性里。
- 实测：
  ```text
  先 ctx.plugin(QualityAgent) + await ctx.start()
  再 ctx.plugin(AgentManager)
  → ctx.agentManager.getAllAgents().length === 0
  ```
- 现有 demo 能跑通的原因：Manager 在 `ctx.start()` 之前注册，靠 Agent 在 ready 时 `emit('agent:registered')` 被捕获，属于加载顺序的时序巧合。
- 额外隐患：如果只是把扫描改成“能扫到服务”的方式，会和事件路径重复注册，出现两套事实来源。
- 修复：见 T1。

#### F2 [P0] ✅ 已修复：依赖注入仅 1 处

- 唯一正确的 DI：`packages/core/src/agents/llm-security-agent.ts:108` 的 `static inject = ['llm']`。
- 其余是硬编码：`agent-manager.ts:131/158` 直接 `new AgentPool(agent, concurrency)`；Manager 用鸭子类型（`review` / `isEnabled` / `getMetadata`）识别 Agent。
- 后果：Agent 池不可替换、不可 mock、不可隔离 fork；插件图里没有 Manager → Agent 的依赖关系。
- 修复：见 T1 + T4。

#### F3 [P0] ✅ 已修复：没有可逆副作用，`ctx.stop()` 停不干净

- 全项目没有一处 `ctx.effect()`。
- `agent-manager.ts:256`：5 秒 `setTimeout` 未挂到 scope，插件卸载后仍会执行。
- `llm.ts:106`：超时定时器只在成功路径 `clearTimeout`，网络错误 / 其它异常路径会泄漏。
- 在途 LLM 请求未绑定生命周期，`ctx.stop()` 不会取消。
- 修复：见 T2。

#### F4 [P1] ✅ 已修复：切换官方 Loader

- 使用 `cordis/loader`（底层为 `@cordisjs/loader`）读取配置并装配插件。
- `cordis.yml` 使用官方 EntryOptions 数组：`id`、`name`、`config`、`disabled`。
- 插件从构建后的 `dist/*.js` 加载，并通过默认导出提供插件类。
- 删除自研 `config-loader.ts` 及其 YAML → 动态 import → `ctx.plugin()` 链路。

#### F5 [P1] ✅ 已修复：Service 构造 / config / name 用法不地道

- `base-agent.ts:49-52` 使用 `(ctx, name, true)` + `(this as any).config = mergedConfig`；cordis v3 中 `super(ctx, config)` 会自动写入 `this.config`（已实测）。
- 现代写法：
  ```ts
  class LLMService extends Service<LLMConfig> {
    static [Service.provide] = 'llm';
    constructor(ctx: Context, config: LLMConfig) {
      super(ctx, config); // this.config 由框架赋值
    }
  }
  ```
- `agent.name` 拿到的是 Service 名（如 `qualityAgent`），不是 `config.name`（如“代码质量检查Agent”）；`autoRegisterAgent` 的日志语义错误。
- 修复：见 T4。

#### F6 [P1] ✅ 已修复：Agent 单例并发状态不一致

- `AgentPool` 让同一个 Agent 实例并发处理多个文件，但 `BaseAgent.status` 是单个可变字段。
- 任意一个任务完成就置为 `IDLE`，其他任务仍在跑 → 状态撒谎。
- 统计计数问题不大，状态字段需要改成计数器，或把状态放到池 / 任务级别。
- 修复：见 T5。

### 3.3 整改任务（已完成 2026-10-29）

#### T1 [P0] ✅ 引入 AgentRegistry，替换影子注册表

- [x] 新建 `packages/core/src/services/agent-registry.ts`
- [x] `BaseAgent` 构造时通过 `this.ctx.inject(['agentRegistry'], ...)` 注册，`ctx.effect` 中返回注销函数
- [x] `AgentManager` 改为 `static inject = ['agentRegistry']`，`start()` 从 registry `list()` 补拉
- [x] 删除 `discoverExistingAgents()` 与 `Object.keys` 扫描
- [x] `agent:registered` / `agent:unregistered` 由 AgentRegistry 统一发出，只作为“变更通知”

代码骨架：

```ts
// src/services/agent-registry.ts
export class AgentRegistry extends Service {
  private agents = new Map<string, BaseAgent>();

  constructor(ctx: Context) {
    super(ctx, 'agentRegistry', true);
  }

  register(agent: BaseAgent) {
    this.agents.set(agent.id, agent);
  }

  unregister(id: string) {
    this.agents.delete(id);
  }

  list() {
    return [...this.agents.values()];
  }
}

declare module 'cordis' {
  interface Context {
    agentRegistry: AgentRegistry;
  }
}
```

```ts
// BaseAgent 构造末尾
this.ctx.inject(['agentRegistry'], (ctx) => {
  ctx.effect(() => {
    ctx.agentRegistry.register(this);
    return () => ctx.agentRegistry.unregister(this.id);
  });
});
```

验收：

- [x] 新增 `tests/cordis-lifecycle.test.ts`：后加载 Manager 能发现已启动 Agent，反向加载也能同步
- [x] `dispose` Agent 后 Manager 中消失
- [x] `pnpm typecheck` + 新增测试通过

#### T2 [P0] ✅ 所有副作用挂到插件 scope

- [x] `agent-manager.ts` 的任务清理定时器改用 `ctx.setTimeout()`
- [x] `llm.ts` 的超时定时器改用 `ctx.setTimeout()`，并在 `finally` 中取消
- [x] 在途 `fetch` 由 `LLMService.stop()` 统一 `abort()`

代码骨架（优先用内置的 `ctx.setTimeout`，它已经绑定到当前插件 scope，触发或卸载时自动清理）：

```ts
// Manager：任务清理（5s 后自动移除，插件卸载时自动清理）
this.ctx.setTimeout(() => this.runningTasks.delete(taskId), 5000);

// LLM：请求超时
const cancelTimeout = this.ctx.setTimeout(() => controller.abort(), this.llmConfig.timeout);
try {
  // fetch...
} finally {
  cancelTimeout();
}
```

非定时器类资源（连接、监听器、AbortController 等）再用 `ctx.effect`：

```ts
this.ctx.effect(() => {
  const controller = new AbortController();
  return () => controller.abort();
});
```

验收：

- [x] `ctx.stop()` 后无残留定时器（实测 review + stop 约 2ms 完成退出）
- [x] LLM 请求异常 / 超时路径不再泄漏 timeout
- [x] `LLMService.stop()` abort 所有在途请求

#### T3 [P0] ✅ 补生命周期测试

- [x] 后加载 Agent：Manager 能看到
- [x] 卸载 Agent：Manager 里消失
- [x] 重载 Agent：`dispose` + `ctx.plugin` 后恢复，且不重复注册
- [x] `ctx.stop()` 契约：已启动的 LLM 请求由 `LLMService.stop()` 取消；Manager 的清理定时器随 scope 释放

验收：新增 `tests/cordis-lifecycle.test.ts` 4/4 通过。这组测试是“基于 Cordis 架构”最直接的证据。

#### T4 [P1] ✅ 统一 Service 现代写法

- [x] `super(ctx, config)` + `static [Service.provide] = '...'`
- [x] 删除 `(this as any).config = ...`
- [x] 新增 `BaseAgent.displayName`，Manager / AgentPool 日志改用配置中文名
- [x] 运行时校验 `Service.provide` 与 `config.id` 一致

验收：所有带配置的服务 `this.config` 由框架注入；typecheck 通过。

#### T5 [P1] ✅ 并发状态改为计数

- [x] `BaseAgent` 增加 `activeTasks`，`status` 由计数派生
- [x] AgentPool 与 Agent 的状态职责分离

验收：新增 `tests/base-agent-status.test.ts`，验证“一个任务完成、另一个仍在运行”时状态保持 `RUNNING`。

#### T6 [P2] ✅ 使用官方 Loader

- [x] 使用 `cordis/loader` 官方入口和官方配置格式
- [x] 配置从 `dist/*.js` 加载，插件模块提供默认导出
- [x] 删除自研 `config-loader.ts` 和 `yaml` 直接依赖
- [x] 增加 `cordis-start.mjs`，统一加载 `.env` 并调用官方 CLI

验收：文档与代码一致，不再出现“Cordis 配置驱动”的歧义。

### 3.4 执行顺序（已完成）

| 顺序 | 任务             | 结果                                    |
| ---- | ---------------- | --------------------------------------- |
| 1    | T1 AgentRegistry | 后加载 / 卸载 / 重载均可见              |
| 2    | T3 生命周期测试  | 4/4 通过                                |
| 3    | T2 scope 清理    | `stop` 后无残留定时器；在途请求被 abort |
| 4    | T4 + T5          | 写法统一、并发状态正确                  |
| 5    | T6 + 文档同步    | 口径一致                                |

> 实际执行时先做 T1 再动 T4/T5，避免 Agent 注册路径重复改动。这个顺序可以保留为后续重构的参考。

### 3.5 完成标准（Definition of Done）

- [x] 后加载 / 卸载 / 重载 Agent 的行为有测试覆盖
- [x] `ctx.stop()` 后无残留定时器；LLM 在途请求会被取消
- [x] 源码中不再有 `Object.keys(this.ctx)` 鸭子类型发现
- [x] 所有带配置的 Service 由框架注入 config，不再手动赋值
- [x] 文档中的架构描述与实现一致
- [x] `pnpm typecheck` 通过；完整测试 10/10 通过；`demo:cordis` 已用真实 LLM 跑通
- [ ] `demo:llm` / `demo:pool` 未重新跑（会产生额外 API 调用，功能路径与 `demo:cordis` 相同）

### 3.6 并发配置收敛（2026-10-29 追加）

审计后发现 `maxConcurrency` 同时存在于 AgentConfig、AgentManagerConfig、AgentPool 默认值三处，并形成 `agentConcurrency > agent.config.maxConcurrency > defaultConcurrency > 5` 的隐式覆盖链。已收敛为单一来源：

- [x] 删除 `AgentConfig.maxConcurrency`，Agent 不再持有并发配置
- [x] 删除 `LLMSecurityAgent` 内置的 `maxConcurrency: 2`
- [x] `AgentManagerConfig.defaultConcurrency` 改为必填，非法值直接抛错
- [x] `AgentPool` 的并发数改为必填参数，删除默认值 `5`
- [x] 解析规则只剩一条：`agentConcurrency[agentId] ?? defaultConcurrency`
- [x] `cordis.yml` 只在 `agentManager.config` 下配置并发：
  ```yaml
  agentManager:
    config:
      defaultConcurrency: 3
      agentConcurrency:
        llmSecurityAgent: 2
  ```
- [x] demo / scripts / tests 全部改为只向 AgentManager 传并发配置
- [x] 文档同步：README、GETTING-STARTED、Cordis 核心概念、如何新增 Agent

> 说明：`AgentPool` 构造函数里的 `maxConcurrency` 参数仍然存在，但它只是 AgentManager 解析后传入的运行时值，不是第二个配置源，也没有默认值。

---

## 四、下一步计划

> Cordis 架构整改（§三）优先于以下产品项。

### P0 — 让评估结论站得住

- [ ] 跑全量对照实验（`pnpm compare`，约 15–20 分钟）
- [ ] 标注集审计：逐类抽检，修正"代码本身不构成漏洞"的样本
- [ ] 记录并解释证据校验的实际拦截次数（当前为 0，需构造幻觉场景验证）

### P1 — 提升真实审查能力

- [ ] 上下文检索：读取路由注册、中间件配置，解决 CSRF/认证类误报
- [ ] 扩充负样本：20 → 50+，覆盖更多"易误报"写法
- [ ] 真实 PR / Git diff 接入（`GitService` 已有 `getDiff` / `parseNumstat`）
- [ ] 大 diff 分片与上下文裁剪

### P2 — 工程健壮性与安全边界

- [ ] 失败路径：模型超时、限流、格式错误、大 diff、上下文不足、重复发现
- [ ] 重试 / 退避 / 降级策略
- [ ] Prompt Injection 防护：仓库内容视为不可信输入
- [ ] 默认只读，不自动改代码或合并 PR
- [ ] 敏感信息与私有仓库内容的发送边界

### P3 — 产品化

- [ ] CLI 工具（输入 PR 链接 / diff，输出结构化报告）
- [ ] 报告输出插件（Markdown / JSON / PR 评论）
- [ ] CI 回归：固定小样本集，提示词改动导致指标回退时报警
- [ ] 多 Agent 结果聚合与去重

---

## 五、技术栈

- **框架**：Cordis 3.18（AOP 插件框架）
- **语言**：TypeScript 5.x
- **运行时**：Node.js 20+ / tsx
- **模型**：DeepSeek `deepseek-flash`
- **包管理**：pnpm workspace
- **测试**：Vitest
- **配置**：Cordis 官方 Loader（YAML）+ `.env`（`dotenv`）
- **数据库（可选）**：PostgreSQL（`pg`）

---

## 六、项目结构

```
cordis-code-reviewer/
├── packages/core/
│   ├── cordis.yml                # 配置驱动入口
│   ├── src/
│   │   ├── agents/               # Agent 插件
│   │   │   ├── base-agent.ts
│   │   │   ├── security-agent.ts
│   │   │   ├── llm-security-agent.ts
│   │   │   ├── quality-agent.ts
│   │   │   └── style-agent.ts
│   │   ├── services/             # 核心服务
│   │   │   ├── llm.ts
│   │   │   ├── agent-registry.ts
│   │   │   ├── agent-manager.ts
│   │   │   ├── agent-pool.ts
│   │   │   ├── git.ts
│   │   │   ├── sample-loader.ts
│   │   │   └── database.ts
│   │   └── types/
│   ├── demo/                     # 演示代码
│   ├── scripts/                  # 基准 / 对照 / 样本生成
│   ├── test-samples/             # 235 个标注样本
│   └── tests/
└── docs/
    ├── development-plan.md       # 本文档
    ├── GETTING-STARTED.md
    ├── 2026-10-29-Cordis项目推进文档.md
    ├── architecture/
    └── daily-learning/
```

---

## 七、常用命令

```powershell
cd packages/core

pnpm demo:cordis      # 插件架构
pnpm demo:llm         # 端到端审查
pnpm demo:pool        # 并发控制
pnpm demo:config      # 配置驱动

pnpm test             # 单元测试
pnpm typecheck        # 全量类型检查
pnpm build            # 构建 src

pnpm benchmark:quick  # 20 个安全样本基准
pnpm benchmark        # 全量安全样本基准

pnpm compare:quick    # A/B：20 个正样本
pnpm compare:clean    # A/B：20 个无问题样本
pnpm compare          # A/B：全部 120 个正样本
```

---

## 八、更新记录

| 日期       | 变更                                                                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-10-29 | 打通真实 LLM、建立 235 样本集与评估口径、完成纯 LLM vs Harness 对照实验、恢复配置驱动模式、修复 PowerShell 编码与类型检查                                                    |
| 2026-10-29 | 追加 Cordis 架构审计：确认骨架真实、编排自研；新增 §三 整改清单（AgentRegistry / ctx.effect / 生命周期测试 / Service 写法 / 并发状态）                                       |
| 2026-10-29 | 完成 §三 整改：AgentRegistry 落地、移除 Object.keys 发现、定时器与在途请求绑定 scope、Service 现代写法、并发状态计数化；新增 2 个测试文件；同步 README / 架构文档 / 演示文档 |
| 2026-10-29 | 并发配置收敛（§3.6）：唯一来源 `AgentManagerConfig`；删除 `AgentConfig.maxConcurrency` 与 `AgentPool` 隐式默认值                                                             |
| 2026-10-29 | 修复 AgentManager 任务统计口径：`activeTasks` 只统计未完成任务，`completedTasks` / `failedTasks` 改为累计计数；新增 `tests/agent-manager-stats.test.ts`                      |

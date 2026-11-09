# 组会汇报：基于 Cordis 插件架构的代码审查 Agent 系统

> **用途**：PPT 内容底稿 + 逐页讲稿 + 答辩备用  
> **建议时长**：12–15 分钟（必讲 12 页；附录按需取用）  
> **代码版本**：cordis 3.18.1；单元测试 4 个文件 11 个用例全部通过（2026-10-29 实测）  
> **路径约定**：以下路径均相对 `cordis-code-reviewer/`

---

## 使用说明

- 每个 `## Slide N` 对应一页 PPT。
- **页面文字**：直接放到 PPT 上的短句（建议每页不超过 5 条）。
- **讲稿**：口头讲述内容，不用上屏。
- **证据**：代码位置，答辩被追问时直接打开对应文件。
- 时间不够时，优先保留 Slide 1、3、4、5、7、9、10、11；Slide 6、8 可压缩为一页。
- 附录 A 是完整代码证据表，附录 B 是高频问题，附录 C 是现场演示命令。

---

## PPT 结构总览

| 页码 | 标题 | 作用 |
|---|---|---|
| 1 | 封面 | 一句话说明做了什么 |
| 2 | 背景与问题 | 为什么做这套系统 |
| 3 | 系统全景与工作内容 | 我到底做了哪几块 |
| 4 | 判定标准与结论 | 先给结论：是不是 Cordis |
| 5 | 证据一：官方内核 + 插件化装配 | 证明不是套壳 |
| 6 | 证据二：Service + 依赖注入 | 证明用了 Cordis 的服务模型 |
| 7 | 证据三：生命周期与可逆副作用 | 最强证据，现场跑测试 |
| 8 | 证据四：事件总线 + 单一事实来源 + 配置驱动 | 证明架构纪律 |
| 9 | 架构整改：从“形似”到“神似” | 展示自我审计能力 |
| 10 | 量化结果：Harness 到底有没有用 | 工程价值 |
| 11 | 学习收获 | 我真正学到了什么 |
| 12 | 局限、下一步与总结 | 诚实收尾 |
| 附录 A | 代码证据总表 | 答辩速查 |
| 附录 B | 高频问题 Q&A | 答辩备用 |
| 附录 C | 现场演示脚本 | 现场操作 |

---

# Slide 1｜封面

**页面文字**

> # 基于 Cordis 插件架构的代码审查 Agent 系统
>
> ### 从“能跑”到“架构可信”的一次工程实践
>
> 汇报人：`<你的名字>`  
> 日期：2026-10-29

**讲稿**

> 各位老师、同学好。我汇报的题目是《基于 Cordis 插件架构的代码审查 Agent 系统》。
> 这次汇报不只讲功能，更想回答两个问题：第一，这套系统是不是真正的 Cordis 架构；第二，把 LLM 装进 Cordis 的插件体系之后，审查效果到底有没有提升。
> 我先给结论：核心运行时和插件编排是真正的 Cordis；同时我做了一次架构自审，把“形似”的部分改成了“神似”。下面按证据展开。

---

# Slide 2｜背景与问题

**页面文字**

- **规则型审查**：快，但只能匹配模式，误报和漏报都高
- **LLM 直出**：能理解语义，但输出不稳定、不可解析、误报多
- **目标**：多 Agent 协作 + LLM 语义分析 + 工程化 Harness
- **选 Cordis 的理由**：插件化、依赖注入、生命周期管理
- **本次要回答的两个问题**：
  1. 这套系统是不是真正的 Cordis 架构？
  2. Harness 工程能不能提升审查准确率？

**讲稿**

> 代码审查有两个典型做法。规则引擎快，但只能做模式匹配；LLM 能理解语义，但直接让它输出，格式不稳定，误报也多。
> 我的思路是用 Cordis 做“骨架”：把规则 Agent、LLM Agent、调度器都做成插件，让框架负责装配和生命周期；我只需要关心每个 Agent 怎么审查。
> 所以这次汇报有两个问题：架构是不是真的 Cordis；以及加了这层 Harness 之后，指标有没有真的变好。

**证据**

- 对照实验设计：`packages/core/scripts/compare-baseline.ts`
- 纯 LLM 与 Harness 的差异说明：`docs/2026-10-29-Cordis项目推进文档.md:121-160`

---

# Slide 3｜系统全景与工作内容

**页面文字**

```text
cordis.yml / demo
        │ ctx.plugin()
        ▼
┌──────────────────── Context ────────────────────┐
│ AgentRegistry   LLMService ──► DeepSeek         │
│ QualityAgent    SecurityAgent                   │
│ StyleAgent      LLMSecurityAgent                │
│ AgentManager ──► AgentPool ──► Semaphore        │
└─────────────────────────────────────────────────┘
```

**我的五块工作**

1. Cordis 架构落地与整改：Registry、DI、Effect、配置驱动
2. Agent 体系：4 个 Agent + 统一 `BaseAgent`
3. LLM 接入：DeepSeek、结构化输出、证据校验、失败降级
4. 并发调度：Semaphore + AgentPool + 单一配置源
5. 评估体系：235 个样本、P/R/F1、纯 LLM vs Harness 对照实验

**讲稿**

> 这是系统全景。最上面是配置或 demo，通过 `ctx.plugin()` 把插件装进 Context。
> 中间是三个基础服务：注册表、LLM、调度器；下面是四个 Agent。
> 我的工作可以分成五块：架构、Agent、LLM、并发、评估。后面的证明主要围绕第一块，但其他四块是这套架构真正跑起来的业务内容。

**证据**

- 插件声明：`packages/core/cordis.yml:10-45`
- 插件装配：`packages/core/demo/cordis-architecture.ts:30-65`
- 四个 Agent：`packages/core/src/agents/`
- 调度器：`packages/core/src/services/agent-manager.ts:49-104`

---

# Slide 4｜判定标准与结论

**页面文字**

**我用 Cordis 的五项能力作为判据：**

| 能力 | 是否具备 | 关键证据 |
|---|---|---|
| 官方内核（Context / Service / EffectScope） | ✅ | `packages/core/package.json:36` |
| 万物皆插件（`ctx.plugin` 动态装载） | ✅ | `demo/cordis-architecture.ts:33-60` |
| 服务容器 + 类型增强 | ✅ | `quality-agent.ts:25`、`agent-registry.ts:4-8` |
| 声明式依赖注入 | ✅ | `agent-manager.ts:51`、`llm-security-agent.ts:109` |
| 生命周期与可逆副作用 | ✅ | `base-agent.ts:70-75`、`llm.ts:98-103` |
| 响应式配置 / 多实例隔离 | ⚠️ 部分缺失 | 已切换官方 Loader；`Schema` / `reusable` / `isolate` 仍未纳入 |

**结论**

> **核心运行时与插件编排是纯正 Cordis；配置响应式与多实例隔离是有意保留的下一步。**

**讲稿**

> 我没有用“像不像”来主观判断，而是拿 Cordis 的五项核心能力逐条对照。
> 前五项全部有代码证据；第六项，也就是响应式配置和多实例隔离，确实还没做，我在最后会主动说明。
> 所以我的结论是：骨架是纯正的 Cordis，不是套壳；但它还不是 Cordis 的“完全体”。

---

# Slide 5｜证据一：官方内核 + 插件化装配

**页面文字**

**1. 运行时就是官方 cordis**

- `packages/core/package.json:36` → `"cordis": "^3.18.0"`（实际 3.18.1）
- `demo/cordis-architecture.ts:30` → `const ctx = new Context()`
- `demo/cordis-architecture.ts:65` / `:131` → `await ctx.start()` / `await ctx.stop()`
- `ctx.logger`、`ctx.setTimeout` 也不是自研：cordis 入口内置了官方 Logger / Timer 插件

**2. 对外提供能力的服务，全部由 `ctx.plugin()` 装载**

- Registry、LLM、4 个 Agent、Manager：`demo/cordis-architecture.ts:33-60`
- 配置驱动：`packages/core/cordis.yml` → 官方 `cordis/loader` 装配插件
- `cordis-start.mjs` 通过官方 CLI 启动，业务代码中没有一处 `ctx.plugin()`

**3. 没有“绕过容器”的业务服务**

- 没有任何 `new AgentManager()` / `new LLMSecurityAgent()`
- `AgentPool`、`Semaphore` 是纯内存策略对象，不是对外服务

**讲稿**

> 第一组证据解决“是不是套壳”。
> 第一，依赖里就是官方 cordis 3.18，入口是官方的 `new Context()`，启动停止是官方的 `ctx.start()` / `ctx.stop()`。连日志和定时器都是官方内置插件，不是我写的。
> 第二，所有对外提供能力的服务，包括注册表、LLM、四个 Agent、调度器，全部通过 `ctx.plugin()` 装载；配置驱动模式下，业务代码里甚至没有一处 `ctx.plugin()`。
> 第三，没有任何业务服务被 `new` 出来绕过容器。只有 AgentPool、Semaphore 这种纯内存策略对象是直接 new 的，它们不需要 DI，也不需要生命周期。

**证据**

- 官方入口：`packages/core/node_modules/cordis/src/index.ts:17-29`
- 插件装配：`packages/core/demo/cordis-architecture.ts:33-60`
- 配置加载：`packages/core/cordis.yml`、`packages/core/cordis-start.mjs`

---

# Slide 6｜证据二：Service 模型 + 依赖注入

**页面文字**

**1. Agent 就是 Service**

```ts
export class QualityAgent extends BaseAgent {
  static [Service.provide] = 'qualityAgent';
}
```

- 服务名就是 Context 属性名：加载后可用 `ctx.qualityAgent`
- 类型增强让 TS 认识这个属性：`agent-registry.ts:4-8`、`llm.ts:41-45`

**2. 依赖是声明的，不是查找的**

- `AgentManager`：`static inject = ['agentRegistry']`（`agent-manager.ts:51`）
- `LLMSecurityAgent`：`static inject = ['llm']`（`llm-security-agent.ts:109`）
- `BaseAgent`：`ctx.inject(['agentRegistry'], ...)`（`base-agent.ts:70-75`）

**3. 加载顺序不影响正确性**

- 测试覆盖两种顺序：`tests/cordis-lifecycle.test.ts:20-55`
- 我额外做了逆序实验：Manager 先写、Registry 最后加载，Manager 仍能自动激活

**讲稿**

> 第二组证据是 Cordis 的服务模型和依赖注入。
> 每个 Agent 都通过 `static [Service.provide]` 声明服务名，这个字符串就是它在 Context 上的属性名，所以加载后可以直接写 `ctx.qualityAgent`。
> 依赖不是靠遍历 Context 猜出来的，而是显式声明 `inject`。Manager 声明依赖注册表，LLM Agent 声明依赖 LLM 服务。
> 声明之后，加载顺序就不重要了。测试里验证了“Manager 后加载”和“Agent 后加载”两种情况；我还做了个逆序实验：Manager 写在最前面、Registry 最后加载，Manager 依然会自动激活。
> 这里要强调一句：`inject` 只负责“等”，不负责“造”。Registry 必须有人 `ctx.plugin()` 加载，Cordis 不会替你创建依赖。

**证据**

- 逆序实验输出：

```text
Registry 加载前：manager scope.isActive = false
Registry 加载前：ctx.get("agentManager") = undefined
Registry 加载后：manager scope.isActive = true
Registry 加载后：ctx.get("agentManager") 存在 = true
```

- 生命周期测试：`packages/core/tests/cordis-lifecycle.test.ts:20-55`

---

# Slide 7｜证据三：生命周期与可逆副作用（重点）

**页面文字**

**Cordis 的核心价值：副作用可逆，卸载即清理**

| API | 管什么 | 项目中的例子 |
|---|---|---|
| `ctx.effect()` | 一个副作用的“做 / 撤” | Agent 注册 / 注销（`base-agent.ts:70-75`） |
| `scope.dispose()` | 一个插件实例的生死 | `tests/cordis-lifecycle.test.ts:67` |
| `ctx.setTimeout()` | 绑定到插件 scope 的定时器 | 任务记录 5 秒后清理（`agent-manager.ts:225`） |
| `Service.stop()` | 服务自己的异步收尾 | LLM 中止请求（`llm.ts:98-103`）、DB 关闭连接池（`database.ts:63-71`） |
| `ctx.stop()` | 整个应用有序关闭 | `demo/cordis-architecture.ts:131` |

**卸载链路**

```text
agentScope.dispose()
  → Agent 的 effect 清理器执行
  → registry.unregister('qualityAgent')
  → ctx.emit('agent:unregistered')
  → AgentManager 移除对应 AgentPool
```

**现场结果：4 个测试文件、11 个用例全部通过**

**讲稿**

> 这一页是我认为最有说服力的部分，因为 Cordis 的核心卖点就是生命周期。
> `ctx.effect()` 不是“检测到注册就删除”，它登记的是一对“做”和“撤”：插件启用时注册，插件卸载时注销。触发条件是插件卸载，不是注册事件。
> `scope` 是每个插件自己的生命周期对象，`scope.dispose()` 只卸载这一个插件，它里面所有的 effect、定时器、监听器都会被清理。
> `ctx.setTimeout` 解决的是定时器泄漏：普通 setTimeout 在插件卸载后还会执行，绑定到 scope 之后会被自动取消。
> `Service.stop()` 适合做异步收尾，比如 LLM 中止在途请求、数据库关闭连接池。
> 这四条链路都有测试覆盖，刚才现场跑的结果是 4 个文件 11 个用例全部通过。
> 一句话总结：我们不是靠手写 cleanup，而是把资源的所有权交给插件 scope。

**证据**

- 注册 / 注销：`packages/core/src/agents/base-agent.ts:70-75`
- 定时器绑定：`packages/core/src/services/agent-manager.ts:224-225`
- LLM 停机：`packages/core/src/services/llm.ts:98-103`、`:112-119`
- 数据库停机：`packages/core/src/services/database.ts:63-71`
- 生命周期测试：`packages/core/tests/cordis-lifecycle.test.ts:57-96`
- 实测命令：`cd packages/core && npx vitest run` → `4 passed (4)`、`11 passed (11)`

---

# Slide 8｜证据四：事件总线 + 单一事实来源 + 配置驱动

**页面文字**

**1. 事件总线是类型化扩展的**

- 事件声明：`base-agent.ts:17-22`
- 事件发出：`agent-registry.ts:28`、`:36`
- 事件消费：`agent-manager.ts:85-91`
- 自定义事件：`llm-security-agent.ts:12-14`、`:130`、`:153`

**2. AgentRegistry 是唯一事实来源**

- 设计目标：`agent-registry.ts:10-17`
- Agent 自注册 / 自注销：`base-agent.ts:70-75`
- Manager 只消费注册表，不再扫描 Context：`agent-manager.ts:43`、`:85-104`
- 支持后加载、卸载、重载：`tests/cordis-lifecycle.test.ts:57-96`

**3. 配置驱动装配**

- `cordis.yml:10-45` 声明 6 个插件
- `cordis.yml` + `cordis-start.mjs`：官方 Loader 读取 EntryOptions 并装配插件
- `packages/core/cordis-start.mjs`：通过官方 CLI 启动，业务代码零 `ctx.plugin()`

**边界说明**

> 当前已改为官方 `cordis/loader`（底层为 `@cordisjs/loader`）。Schema 校验、热更新及多实例隔离仍是后续工作。

**讲稿**

> 第四组证据是架构纪律。
> 第一，所有跨模块通信都走 Cordis 事件总线，而且事件名有 TypeScript 类型约束。AgentRegistry 完全不知道 AgentManager 的存在，它只负责发事件。
> 第二，Agent 注册只有 AgentRegistry 一个事实来源。早期版本用 `Object.keys(ctx)` 扫描服务，在 cordis v3 下是扫不到的，这个坑我后面会讲。整改后，Agent 自己注册、自己注销，Manager 只消费注册表。
> 第三，配置驱动。`cordis.yml` 声明 6 个插件，业务代码里没有一处 `ctx.plugin()`。
> 这里需要更新此前的阶段性结论：当前装配链已经切换到官方 `cordis/loader`；仍未启用 Schema 校验、热更新和多实例隔离。

**证据**

- 事件声明与发出：`packages/core/src/agents/base-agent.ts:17-22`、`src/services/agent-registry.ts:28`
- 单一事实来源：`packages/core/src/services/agent-registry.ts:10-17`
- 配置加载：`packages/core/cordis.yml`、`packages/core/cordis-start.mjs`
- 配置声明：`packages/core/cordis.yml:10-45`

---

# Slide 9｜架构整改：从“形似”到“神似”

**页面文字**

**整改前的自我审计结论**

> **底层是真 Cordis，编排是自研。形似 7/10，神似 4/10。**

| 问题 | 整改前 | 整改后 |
|---|---|---|
| F1 Agent 自动发现 | `Object.keys(ctx)` 在 cordis v3 扫不到服务，后加载 Manager 发现 0 个 Agent | AgentRegistry + `static inject` + 事件通知 |
| F2 依赖注入 | 全项目只有 1 处 `inject`，其余硬编码 / 鸭子类型 | 关键链路全部声明依赖 |
| F3 可逆副作用 | 全项目 0 处 `ctx.effect`，定时器泄漏、请求不可取消 | `ctx.effect` / `ctx.setTimeout` / `stop()` 统一收口 |
| F4 配置驱动 | 早期自研 loader 与官方能力边界混淆 | 已切换官方 Loader；Schema / 热更新能力仍待补齐 |
| F5 Service 用法 | 手工写 `this.config`、日志用错 `name` | `super(ctx, config)` + `Service.provide` + `displayName` |
| F6 并发状态 | 单字段 `status` 被并发覆盖 | `activeTasks` 计数派生状态 |

**一句话**

> **“能跑”不等于“架构正确”；这次整改让我真正理解了 Cordis 的运行模型。**

**讲稿**

> 这一页是我这次工作里最有价值的部分，因为它不是功能，而是自我审计。
> 我一开始以为“用了 `ctx.plugin` 就是 Cordis”。后来我按 Cordis 的能力逐条审计，发现底层确实是真 Cordis，但编排层很多是自研的：自动发现靠遍历 Context，在 v3 里根本扫不到；全项目没有一处 `ctx.effect`；定时器和在途请求也没有绑定生命周期。
> 我给自己打了“形似 7 分、神似 4 分”，然后逐条整改：引入 AgentRegistry、补依赖注入、把所有副作用挂到 scope、统一 Service 现代写法、把并发状态改成计数器。
> 这次整改之后，测试从“跑不起来”变成 11 个用例全部通过。更重要的是，我终于分清了“代码能跑”和“架构正确”是两件事。

**证据**

- 审计与整改记录：`docs/development-plan.md:120-320`
- 整改前后代码：`src/services/agent-manager.ts`、`src/services/agent-registry.ts`、`src/agents/base-agent.ts`
- 生命周期测试：`tests/cordis-lifecycle.test.ts`

---

# Slide 10｜量化结果：Harness 到底有没有用

**页面文字**

**数据集：235 个样本**

| 分类 | 数量 |
|---|---|
| 安全问题（有标注） | 120 |
| 无问题负样本 | 20 |
| 代码质量 | 60 |
| 代码风格 | 35 |

**对照实验 A：检出能力（20 个有问题样本）**

| 指标 | 纯 LLM 直出 | Cordis Harness | 变化 |
|---|---|---|---|
| Precision | 69.2% | **81.8%** | +12.6pp |
| Recall | 90.0% | 90.0% | 持平 |
| F1 | 78.3% | **85.7%** | +7.4pp |
| TP / FP / FN | 18 / 8 / 2 | 18 / **4** / 2 | FP 减半 |

**对照实验 B：误报专项（20 个无问题样本）**

| 指标 | 纯 LLM 直出 | Cordis Harness |
|---|---|---|
| 总误报 | 4 条 | **1 条** |
| 非结构化输出 | 6/20 | **0/20** |

**讲稿**

> 功能之外，我也做了量化评估。数据集一共 235 个样本，覆盖 11 类安全问题、20 个“看起来有坑但实际安全”的负样本，以及质量和风格样本。
> 对照实验用同一个模型、同一批样本、同一个评估器，比较“纯 LLM 直出”和“Cordis Harness”。
> 结果是：召回持平，都是 90%；精度从 69.2% 提到 81.8%，F1 从 78.3 提到 85.7；误报从 8 条降到 4 条。在无问题样本上，误报从 4 条降到 1 条，非结构化输出从 6/20 降到 0。
> 但要诚实说明：这是 20 个样本的方向性结论，不是全量结论；全量 120 个正样本的实验还没跑完。

**证据**

- 对照实验脚本：`packages/core/scripts/compare-baseline.ts`
- 结果记录：`docs/2026-10-29-Cordis项目推进文档.md:121-160`
- 数据集：`packages/core/test-samples/`（235 个 JSON）

---

# Slide 11｜学习收获

**页面文字**

**1. 从“会调 API”到“理解框架的运行模型”**

- 以前：以为 Context 就是 LLM 的上下文
- 现在：Cordis Context 是插件/服务容器；`AgentContext` 才是文件输入；LLM 的 messages 只是请求参数

**2. 依赖注入：声明，而不是查找**

- 以前：以为 `inject` 会自动创建依赖
- 现在：`inject` 只负责等待；依赖必须有人显式加载

**3. 可逆副作用：资源要有“主人”**

- 以前：以为 `effect` 是“检测到注册就删除”
- 现在：`effect` 是“做 / 撤”配对；`scope` 是插件生命周期；`ctx.stop` 是应用级关闭

**4. 单一事实来源与解耦**

- 用 Registry + 事件替代“遍历 Context 做鸭子类型发现”
- 模块之间不互相认识，只通过事件和服务契约协作

**5. 工程度量：不要相信一个孤立的数字**

- 原始指标 65% 不是模型水平，而是采样偏差、评估对象错配、类型词表不一致
- 修正口径后，同一批样本 F1 达到 85.7%

**6. 自我审计：能跑 ≠ 架构正确**

- 从“形似 7/10、神似 4/10”到逐条整改
- 学会用框架的设计意图去检查自己的代码，而不是只看功能

**讲稿**

> 最后讲学习收获，我总结了六点。
> 第一，我以前真的把 Cordis 的 Context 和 LLM 的 context 混为一谈，现在能分清三个 Context：框架容器、任务输入、模型消息。
> 第二，我以前以为 `inject` 会自动创建依赖，现在知道它只负责等待。
> 第三，我以前以为 `effect` 是监听注册然后删除，现在理解它是“做/撤”配对，scope 是插件生命周期，`ctx.stop` 是应用级关闭。
> 第四，架构上学会了单一事实来源和事件解耦，不再遍历 Context 做鸭子类型发现。
> 第五，评估上学会了不能相信一个孤立的数字：65% 的原始指标其实是测量问题。
> 第六，也是最重要的，我学会了自我审计：能跑不等于架构正确。这次整改是我收获最大的部分。

---

# Slide 12｜局限、下一步与总结

**页面文字**

**已知局限（主动说明）**

1. **配置层**：已使用官方 Loader；Schema 校验与热更新尚未纳入
2. **多实例**：未使用 `reusable` / `isolate`，同一服务名只能有一个实例
3. **调度收尾**：`AgentManager` 没有 `stop()`，信号量等待队列不可取消
4. **实验规模**：A/B 实验目前每臂 20 个样本，属于方向性结论
5. **证据校验**：本次实验中触发 0 次，不能宣称它带来了精度提升

**下一步**

- 跑全量 120 个正样本的对照实验
- 增加上下文检索（路由、中间件），降低 CSRF / 认证类误报
- 扩充负样本到 50+，验证证据过滤
- 给 Manager 补 `stop()`，让在途任务也可取消
- 评估是否引入 `reusable` / `isolate` 做多实例 Agent

**总结**

> **这套系统的价值不只是“用了 Cordis”，而是用 Cordis 的运行模型重新组织了 Agent 的装配、依赖、生命周期和评估。**

**讲稿**

> 最后是局限和下一步。
> 配置层已经切换到官方 Loader，但多实例隔离和 Manager 的收尾还不完整；实验规模目前只有 20 个样本；证据校验在这次实验里其实一次都没触发，所以我不能说它带来了提升。
> 下一步会跑全量实验、补上下文检索、扩充负样本、补齐 Manager 的 `stop()`。
> 总结一句话：这套系统的价值不只是“用了 Cordis”，而是用 Cordis 的运行模型重新组织了 Agent 的装配、依赖、生命周期和评估。谢谢大家。

---

# 附录 A｜代码证据总表（答辩速查）

> 按“证明力”从高到低排列。被追问时直接打开对应文件的对应行。

| 优先级 | 证明点 | 代码位置 | 证明什么 |
|---|---|---|---|
| P0 | 官方 cordis 依赖 | `packages/core/package.json:36` | 用的是官方 3.18.1，不是自研容器 |
| P0 | 官方 Context 入口 | `demo/cordis-architecture.ts:30` | `new Context()` 来自 cordis |
| P0 | 插件装配 | `demo/cordis-architecture.ts:33-60` | Registry、LLM、4 个 Agent、Manager 全部 `ctx.plugin` |
| P0 | 配置驱动装配 | `packages/core/cordis.yml`、`cordis-start.mjs` | 官方 Loader 读取 EntryOptions 并装配插件 |
| P0 | 官方 Loader 启动 | `packages/core/cordis.yml`、`cordis-start.mjs` | 证明插件集合可以由配置决定 |
| P0 | Service 基类 | `src/agents/base-agent.ts:31`、`:41-50` | Agent 是 Cordis Service |
| P0 | 服务名声明 | `quality-agent.ts:25`、`security-agent.ts:25`、`style-agent.ts:25`、`llm-security-agent.ts:107` | `static [Service.provide]` |
| P0 | Context 类型增强 | `agent-registry.ts:4-8`、`llm.ts:41-45` | 声明 `ctx.agentRegistry` / `ctx.llm` |
| P0 | 声明式 DI（Manager） | `agent-manager.ts:51` | `static inject = ['agentRegistry']` |
| P0 | 声明式 DI（LLM Agent） | `llm-security-agent.ts:109`、`:138` | `inject = ['llm']` + `ctx.llm.ask` |
| P0 | 动态 DI | `base-agent.ts:70-75` | `ctx.inject` + `ctx.effect` 注册/注销 |
| P0 | 可逆副作用 | `base-agent.ts:70-75` | 卸载时自动 `unregister` |
| P0 | scope 定时器 | `agent-manager.ts:224-225` | `ctx.setTimeout` 绑定插件生命周期 |
| P0 | LLM 停机 | `llm.ts:98-103`、`:112-119` | `stop()` 中止在途请求，超时定时器绑定 scope |
| P0 | DB 停机 | `database.ts:63-71` | `stop()` 关闭连接池 |
| P0 | 生命周期测试 | `tests/cordis-lifecycle.test.ts:20-96` | 后加载、卸载、重载全部通过 |
| P1 | 类型化事件 | `base-agent.ts:17-22`、`llm-security-agent.ts:12-14` | `declare module 'cordis' { interface Events }` |
| P1 | 事件总线 | `agent-registry.ts:28`、`:36`、`agent-manager.ts:85-91` | Registry 发、Manager 收，模块解耦 |
| P1 | 单一事实来源 | `agent-registry.ts:10-17`、`:25-38` | Agent 注册只有 Registry 一个来源 |
| P1 | 加载顺序无关 | `agent-manager.ts:100-104` | `start()` 补拉已注册 Agent |
| P1 | 配置声明 | `cordis.yml:10-45` | 6 个插件由 YAML 声明 |
| P2 | 非插件策略对象 | `agent-pool.ts:13`、`agent-manager.ts:128`、`semaphore.ts:7` | 纯内存对象直接 `new`，不需要 DI |
| P2 | Loader 边界 | `packages/core/cordis.yml` | 官方 Loader 已接入，Schema / 多实例能力待补 |

---

# 附录 B｜高频问题 Q&A

**Q1：Cordis 的 Context 和 LLM 的 context 是一回事吗？**

> 不是。Cordis Context 是插件/服务容器；`AgentContext` 是一次审查任务的输入（文件路径、内容）；LLM 的 messages 是发给模型的请求参数。三者只是中文都叫“上下文”。

**Q2：`ctx.plugin` 的顺序不是手写的吗？为什么说 Cordis 自动处理？**

> 顺序是手写的，但那是“登记顺序”，不是“生效顺序”。有 `inject` 的插件会先挂起，依赖出现后由 Cordis 自动激活。逆序实验：Manager 先写、Registry 最后加载，Manager 仍然能自动激活。

**Q3：`inject` 会自动创建依赖吗？**

> 不会。`inject` 只负责等待。依赖必须有人显式 `ctx.plugin()` 加载；Cordis 只负责“依赖到了就自动继续”。

**Q4：`ctx.effect` 是检测到 Agent 注册后删除它吗？**

> 不是。`effect` 登记的是一对“做 / 撤”：插件启用时执行 `register`，插件卸载时执行返回的 `unregister`。触发条件是插件卸载，不是注册事件。

**Q5：`scope`、`ctx.stop()`、`Service.stop()` 有什么区别？**

> `effect` 管一个副作用；`scope.dispose()` 管一个插件实例；`Service.stop()` 是服务自己的异步收尾；`ctx.stop()` 关闭整个应用。

**Q6：这套系统算“纯正 Cordis”吗？**

> 核心运行时、插件装配、Service/DI、生命周期是纯正 Cordis；配置响应式、多实例隔离还没做。按我们的判据是“骨架纯正、能力不完整”，不是套壳。主动说明差距比回避更好。

**Q7：`AgentPool` 为什么不继承 Service？**

> 它是纯内存策略对象，不对外提供能力，不需要挂在 `ctx` 上，也不需要被 `inject`。真正对外提供能力的 Registry、LLM、Manager、Agent 全部是 Service + 插件。

**Q8：20 个样本的实验结论可信吗？**

> 只能作为方向性结论。全量 120 个正样本的实验还没跑；而且证据校验这次触发 0 次，不能宣称它带来了精度提升。这些局限我在汇报里主动写了。

**Q9：LLM 会自己决定加载哪个插件吗？**

> 不会。插件集合在启动时由代码或 `cordis.yml` 决定；LLM 只负责分析代码语义，不能调用 `ctx.plugin`。

**Q10：为什么说“能跑不等于架构正确”？**

> 整改前 `Object.keys(ctx)` 的自动发现能跑，是因为加载顺序的时序巧合；换一种顺序就发现 0 个 Agent。功能测试通过，不代表依赖关系、生命周期是对的。

---

# 附录 C｜现场演示脚本

## C.1 最稳的演示：生命周期测试（离线、约 1 秒）

```bash
cd packages/core
npx vitest run tests/cordis-lifecycle.test.ts
```

预期输出：

```text
Test Files  1 passed (1)
     Tests  4 passed (4)
```

这一条演示对应 Slide 7：后加载、卸载、重载三种场景都能自动同步。

## C.2 全量测试（约 22 秒）

```bash
cd packages/core
npx vitest run
```

预期输出：

```text
Test Files  4 passed (4)
     Tests  11 passed (11)
```

## C.3 逆序加载实验（可选，需新建临时文件）

> 用途：证明“书写顺序 ≠ 生效顺序”。演示完删除临时文件。

```ts
// packages/core/.order-check.ts
import { Context } from 'cordis';
import { AgentRegistry } from './src/services/agent-registry.js';
import { AgentManager } from './src/services/agent-manager.js';

const ctx = new Context();
const mgrScope = ctx.plugin(AgentManager, { defaultConcurrency: 2 });
await ctx.start();

console.log('Registry 加载前：manager scope.isActive =', mgrScope.isActive);
console.log('Registry 加载前：ctx.get("agentManager") =', ctx.get('agentManager'));

ctx.plugin(AgentRegistry);
await new Promise((r) => setTimeout(r, 20));

console.log('Registry 加载后：manager scope.isActive =', mgrScope.isActive);
console.log('Registry 加载后：ctx.get("agentManager") 存在 =', !!ctx.get('agentManager'));

await ctx.stop();
```

运行：

```bash
cd packages/core
npx tsx .order-check.ts
rm -f .order-check.ts
```

预期输出：

```text
Registry 加载前：manager scope.isActive = false
Registry 加载前：ctx.get("agentManager") = undefined
Registry 加载后：manager scope.isActive = true
Registry 加载后：ctx.get("agentManager") 存在 = true
```

## C.4 完整架构演示（需要 `.env` 里的 DEEPSEEK_API_KEY）

```bash
cd packages/core
pnpm demo:cordis
```

说明：会真实调用 DeepSeek，3 个文件 × 3 个 Agent，约 8–10 秒。网络不稳定时不建议现场跑。

---

# 附录 D｜一页纸总结（可做结束页）

> **做了什么**：用 Cordis 把 4 个审查 Agent、LLM、注册表、调度器组装成可插拔的代码审查系统。
>
> **怎么证明是 Cordis**：官方内核 + `ctx.plugin` 装配 + `Service.provide` + `inject` + `effect` 生命周期，5 项能力逐条有代码证据。
>
> **做对了什么**：一次架构自审，把“形似 7/10、神似 4/10”整改到关键链路全部落地，11 个测试用例通过。
>
> **效果如何**：同一批样本上，Harness 把 Precision 从 69.2% 提到 81.8%，F1 从 78.3 提到 85.7，误报减半。
>
> **还差什么**：Schema / 多实例隔离、全量实验、Manager 收尾。

---

*文档生成时间：2026-10-29*

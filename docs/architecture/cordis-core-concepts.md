# Cordis 核心概念

基于 Cordis 官方文档和本项目实践总结。

## 核心原则

**万物皆插件 = 所有功能通过 `ctx.plugin()` 动态加载**

## Context - 上下文容器

Context 是 Cordis 的核心，承担 5 大职责：

### 1. 服务容器

```typescript
ctx.database      // DatabaseService（默认配置必载）
ctx.llm           // LLMService
ctx.agentManager  // AgentManager
```

### 2. 插件注册表

```typescript
ctx.plugin(SecurityAgent, config);
ctx.plugin(DefectAgent, config);
```

### 3. 事件总线

```typescript
ctx.on('agent:registered', callback);
ctx.emit('agent:registered', agent);
```

### 4. 依赖注入

```typescript
export const inject = ['database', 'llm'];
export function apply(ctx) {
  ctx.database.query(...);
}
```

### 5. 生命周期管理

```typescript
ctx.on('ready', async () => {});
ctx.on('dispose', () => {});
```

## Service - 服务插件

Service 是特殊的插件，提供全局访问的功能：

```typescript
class DatabaseService extends Service<DatabaseConfig> {
  // 服务名（Context 上的属性名）
  static [Service.provide] = 'database';

  constructor(ctx: Context, config: DatabaseConfig) {
    // 现代写法：config 由框架写入 this.config
    super(ctx, config);
  }
}

// 无 config 的服务也可以使用 legacy 写法：
// super(ctx, 'filesystem', true);
// 第三个参数 true 表示立即可用

// 类型扩展
declare module 'cordis' {
  interface Context {
    database: DatabaseService;
  }
}

// 加载
ctx.plugin(DatabaseService, config);

// 使用
ctx.database.query('SELECT * FROM users');
```

默认运行配置 `packages/core/cordis.yml` 会加载数据库服务。PostgreSQL 连接参数使用 `PGHOST`、`PGPORT`、`PGDATABASE`、`PGUSER` 和 `PGPASSWORD` 环境变量；数据库连接在首次查询时建立。

## Plugin - 插件

插件有 3 种形式：

```typescript
// 1. 函数插件
function myPlugin(ctx, config) {
  // 逻辑
}

// 2. 类插件
class MyPlugin {
  constructor(ctx, config) {}
}

// 3. 对象插件
const myPlugin = {
  apply(ctx, config) {}
};

// 使用
ctx.plugin(myPlugin, config);
```

### 插件特性

#### 依赖声明

```typescript
export const inject = ['database'];
export function apply(ctx) {
  // ctx.database 保证存在
}
```

#### 可复用性

```typescript
export const reusable = true;

ctx.plugin(myPlugin, { id: 1 });
ctx.plugin(myPlugin, { id: 2 });
```

#### 生命周期

```typescript
ctx.on('ready', () => {});
ctx.on('dispose', () => {});
ctx.on('fork', (ctx) => {});
```

## 本项目实践

### Agent 作为插件

```typescript
// 1. 定义 Agent（继承 BaseAgent / Service）
export class SecurityAgent extends BaseAgent {
  // 服务名由 Cordis 读取，必须与 config.id 一致
  static [Service.provide] = 'securityAgent';

  constructor(ctx: Context, config?: Partial<AgentConfig>) {
    super(ctx, {
      id: 'securityAgent',
      name: '安全检查Agent',
      ...config,
    });
  }
}

// 2. 类型扩展
declare module 'cordis' {
  interface Context {
    securityAgent: SecurityAgent;
  }
}

// 3. 加载（并发数不在这里配置）
ctx.plugin(SecurityAgent);

// 4. 使用
await ctx.start();
ctx.securityAgent.review(context);
```

### Agent 注册与发现

Agent 不再通过 `Object.keys(this.ctx)` 扫描，而是通过 `AgentRegistry` 服务注册：

```typescript
// BaseAgent 构造时注册；ctx.effect 保证卸载时自动注销
this.ctx.inject(['agentRegistry'], (ctx) => {
  ctx.effect(() => {
    ctx.agentRegistry.register(this);
    return () => ctx.agentRegistry.unregister(this.id);
  });
});
```

```typescript
// AgentManager 只消费 registry，不扫描 Context
class AgentManager extends Service {
  static [Service.provide] = 'agentManager';
  static inject = ['agentRegistry'];

  async start() {
    // 补拉已经注册的 Agent，覆盖“Manager 晚于 Agent 加载”的场景
    for (const agent of this.ctx.agentRegistry.list()) {
      this.setupAgentPool(agent);
    }
  }
}
```

```typescript
// 使用：加载顺序不再影响结果
ctx.plugin(AgentRegistry);
ctx.plugin(DefectAgent);
ctx.plugin(SecurityAgent);
ctx.plugin(MaintainabilityAgent);
ctx.plugin(PerformanceAgent);
ctx.plugin(AgentManager);

await ctx.start();
await ctx.agentManager.reviewFiles(files);

// 运行期新增 / 卸载 Agent 也会同步到 Manager
const scope = ctx.plugin(PerformanceAgent);
scope.dispose();
```

### 可逆副作用

凡是会留下资源的操作，都应挂到插件 scope 上：

```typescript
// 定时器：触发或插件卸载时自动清理
this.ctx.setTimeout(() => this.runningTasks.delete(taskId), 5000);

// 非定时器资源：用 ctx.effect 返回 disposer
this.ctx.effect(() => {
  const controller = new AbortController();
  return () => controller.abort();
});
```

## 配置文件（可选）

项目使用 Cordis 官方 Loader（`cordis/loader`，底层包为 `@cordisjs/loader`）：

```yaml
# cordis.yml
- id: agentRegistry
  name: ./dist/plugins/services/agent-registry.js

- id: securityAgent
  name: ./dist/plugins/agents/security-agent.js

- id: agentManager
  name: ./dist/plugins/services/agent-manager.js
  config:
    # 并发策略的唯一来源
    defaultConcurrency: 3
    agentConcurrency:
      securityAgent: 2
```

```powershell
pnpm build
pnpm start:cordis
```

> 说明：官方 Loader 负责配置读取、模块解析、插件装配、生命周期和配置刷新。配置中的 `name` 是模块路径，插件模块同时提供默认导出；正式运行从构建后的 `dist/*.js` 加载。

### Harness：装载状态与任务快照

代码审查的上下文策略也由 Loader 装配：`HarnessRegistryService` 保存当前 Context 中已注册的策略；
`HarnessRuntimeService` 把 YAML 选择解析成一次审查专用的只读快照。当前注册四个独立策略：
DiffOnlyPolicy、FilePolicy、RelatedFilePolicy、EvidenceFirstPolicy；默认选择 FilePolicy。
每段输入都带原始行号、版本、选择原因和内容哈希，详见 [上下文策略](../context-policies.md)。

每次 PR 开始时只解析一次配置，所有文件共用绑定的策略和有效参数。快照摘要进入结果与恢复身份，
因此配置变化会让新的任务使用新身份，而当前任务仍按开始时的配置执行。插件注销会阻止新任务，
并等待已绑定的审查任务释放策略后再清理注册项。

在 `packages/core` 中使用 `pnpm harness:inspect` 检查 Loader 配置，使用 `pnpm harness:smoke`
通过两个真实 Loader Context 与本地 mock 模型检查插件选择和独立卸载。

## 关键理解

1. **配置文件不是核心** - 纯代码方式也完全可行；本项目的配置驱动入口使用官方 Loader
2. **Context 不只管理插件** - 还是服务容器、事件总线、依赖注入器
3. **万物皆插件的真正含义** - 通过 `ctx.plugin()` 加载，支持动态加载/卸载、依赖管理、生命周期管理
4. **依赖要声明，不要查找** - 用 `static inject` / `ctx.inject()`，不要遍历 Context 做鸭子类型发现
5. **副作用要可逆** - 定时器、监听器、连接等资源都通过 `ctx.effect()` / `ctx.setTimeout()` 绑定到插件 scope

## 参考

- [Cordis 官方文档](https://cordisjs.github.io/)
- [Cordis GitHub](https://github.com/cordiverse/cordis)

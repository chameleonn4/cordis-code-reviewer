# Cordis Code Reviewer

基于 Cordis 插件架构的代码审查系统，所有 Agent 都是动态加载的插件。

当前 PR 评测主流程使用 AACR-Bench 的真实 GitHub PR，按 base/head 获取 Git diff，比较四类专用 Agent、
单模型基线和四次通用调用基线。历史 235 个 AI 生成样本属于早期实验数据，不由 AACR 评测入口读取。

## AACR-Bench 评测

数据划分、标签隔离、比较组定义、参数冻结要求和复现命令见
[评测协议](docs/aacr-experiment-protocol.md)。PR 按 `githubPrUrl` 划分为开发集、验证集和最终测试集；
当前冻结数据集共有 191 个 PR：开发集 132 个、验证集 30 个、最终测试集 29 个；不会再添加 PR。
常规评测命令只允许开发集或验证集，最终测试须在冻结之后使用单独流程。

```powershell
pnpm benchmark:aacr -- --split development --limit 1 --offset 0 --dry-run
pnpm benchmark:aacr -- --split development --limit 1 --variant all --thinking disabled --temperature 0.2 --max-tokens 3000 --min-confidence 0.5 --run-id dev-smoke
pnpm test:split
```

正式运行要求项目根目录 `.env` 中配置 `BCIFLASH_API_KEY`。`packages/core/cordis.yml` 选择
`bciflash` 模型插件配置，服务地址、模型名和重试默认值由对应插件配置；可选的
`packages/core/cordis.aixj.yml` 选择 `aixj` 配置。环境变量可以覆盖模型参数。如已知供应商计费单价，可设置
`BCIFLASH_INPUT_COST_PER_MILLION` 和 `BCIFLASH_OUTPUT_COST_PER_MILLION`；否则报告保留 Token 与耗时，
并将成本标记为不可用。当前尚无完整 AACR-Bench 成绩。

## 核心特性

- ✅ **Cordis 插件架构** - Agent 通过 `ctx.plugin()` 动态加载
- ✅ **AgentRegistry 注册表** - Agent 自注册，AgentManager 消费注册表，支持后加载与卸载
- ✅ **依赖声明** - 通过 `static inject` / `ctx.inject()` 组合服务，而非遍历 Context
- ✅ **并发控制** - 基于 Semaphore 的并发池管理
- ✅ **生命周期与可逆副作用** - `ctx.effect()` / `ctx.setTimeout()` 保证插件卸载时清理干净
- ✅ **事件驱动** - Agent 注册/卸载通过事件通知 Manager

## 快速开始

```bash
# 克隆私有仓库（需要当前 GitHub 账号有访问权限）
git clone https://github.com/chameleonn4/cordis-code-reviewer.git
cd cordis-code-reviewer

# 安装依赖
pnpm install

# 构建
pnpm build

# 运行演示
pnpm demo
```

调用真实模型前，将根目录 `.env.example` 复制为 `.env`，填入对应供应商的 API Key。
默认 `bciflash` 配置使用实验室内网服务，运行时需要能访问该网络；配置说明见
[快速开始](docs/GETTING-STARTED.md)。构建和单元测试无需 API Key。

```bash
pnpm --filter @cordis-reviewer/core typecheck
pnpm test
pnpm test:split
```

### 仓库内容与本地数据

仓库包含源码、测试、Cordis 配置、pnpm 锁文件、Loader 补丁和项目文档。
`.env`、依赖目录、构建产物、测试缓存、原始评测数据及 `benchmark-results/` 均被忽略。
新克隆的仓库不包含冻结的 191 PR 清单、参考文件或 Git 对象缓存；运行 AACR 评测前需单独恢复这些本地数据，
详见 [评测划分](docs/aacr-evaluation-split.md)。

`aacr-bench-main/` 保留 AACR-Bench 的评测工具、文档和原始许可证；第三方内容遵循其
[Apache-2.0 许可证](aacr-bench-main/LICENSE)。父目录中的项目备份不属于本仓库。

## 架构设计

### Cordis 插件系统

所有 Agent 都继承自 `Service`，作为 Cordis 插件加载：

```typescript
import { Context, Service } from 'cordis';

// 定义 Agent（继承 BaseAgent / Service）
class SecurityAgent extends BaseAgent {
  // 服务名由 Cordis 读取，必须与 config.id 一致
  static [Service.provide] = 'securityAgent';

  constructor(ctx: Context, config?: Partial<AgentConfig>) {
    super(ctx, {
      id: 'securityAgent',
      name: '安全检查Agent',
      description: '检查SQL注入、XSS等安全问题',
      ...config,
    });
  }
}

// 扩展 Context 类型
declare module 'cordis' {
  interface Context {
    securityAgent?: SecurityAgent;
  }
}

// 加载插件（并发数由 AgentManager 统一配置）
ctx.plugin(SecurityAgent);

// 使用
ctx.securityAgent.review(context);
```

### 注册与发现机制

Agent 通过 `AgentRegistry` 自注册，AgentManager 只消费注册表，不再扫描 Context：

```typescript
// 注册表是唯一事实来源
ctx.plugin(AgentRegistry);

// 加载当前 PR 审查使用的四个 Agent；卸载时自动注销
ctx.plugin(DefectAgent);
ctx.plugin(SecurityAgent);
ctx.plugin(MaintainabilityAgent);
ctx.plugin(PerformanceAgent);

// AgentManager 注入 registry，加载顺序不影响结果
ctx.plugin(AgentManager, { defaultConcurrency: 3 });

await ctx.start();
await ctx.agentManager.reviewFiles(files);

// 运行期新增 / 卸载 Agent 也会同步到 Manager
const scope = ctx.plugin(PerformanceAgent);
scope.dispose();
```

### 并发控制

并发策略只由 AgentManager 配置，Agent 本身不持有并发数：

```typescript
ctx.plugin(AgentManager, {
  // 所有 Agent 的默认并发数（必填）
  defaultConcurrency: 5,
  // 按 Agent ID 覆盖
  agentConcurrency: {
    securityAgent: 2,
  },
});
```

每个 Agent 仍会得到独立的并发池（AgentPool），但池的大小来自上面这一个配置源，代码里没有第二套默认值或覆盖链。

### 模型插件

`LLMService` 是统一的 Cordis 模型插件。通过 Loader 配置中的 `provider` 选择 `bciflash` 或 `aixj`，两种配置使用同一个插件实现；切换配置文件即可更换服务端点、模型默认值和重试策略：

```yaml
- id: llm
  name: ./dist/plugins/services/llm.js
  config:
    provider: aixj
```

默认配置使用 `bciflash`；可选配置为 `packages/core/cordis.aixj.yml`。API Key 通过根目录 `.env` 的 `BCIFLASH_API_KEY` 或 `AIXJ_API_KEY` 提供。`DatabaseService` 也保留为可按需加载的 Cordis 插件，不加入默认配置，因此不需要数据库的评测流程不会被数据库连接阻塞。

## 项目结构

```
cordis-code-reviewer/
├── packages/core/
│   ├── src/
│   │   ├── plugins/         # 所有可加载的 Cordis 插件
│   │   │   ├── agents/      # 缺陷、安全、可维护性、性能 Agent
│   │   │   ├── services/    # 注册、调度、LLM、Git、数据库、评测等服务
│   │   │   └── dashboard/   # 评测面板插件
│   │   ├── method-memory/   # 审查方法目录数据
│   │   ├── types/           # 类型定义
│   │   └── utils/           # 通用工具
│   ├── tests/               # 单元与插件生命周期测试
│   └── demo/                # 演示代码
├── scripts/                 # AACR 数据拆分、代码缓存与环境工具
├── benchmark-results/       # 本地 AACR 数据缓存与运行报告（由 .gitignore 排除）
└── docs/                    # 当前架构、评测协议与项目记录
```

## 文档

- [快速开始](docs/GETTING-STARTED.md) - 环境配置和启动指南
- [文档索引](docs/README.md) - 当前架构资料与历史记录说明
- [开发计划（历史记录）](docs/development-plan.md) - 早期项目时间线
- [Cordis 核心概念](docs/architecture/cordis-core-concepts.md) - Cordis 框架详解
- [并发控制分析](docs/architecture/agent-concurrency-analysis.md) - Semaphore 机制
- [AgentPool 实现](docs/architecture/agent-pool-implementation.md) - 并发池设计

## License

MIT

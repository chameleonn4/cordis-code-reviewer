# 快速开始

## 环境要求

- Node.js >= 18
- pnpm >= 8

## 安装

```bash
# 克隆项目
git clone https://github.com/chameleonn4/cordis-code-reviewer.git
cd cordis-code-reviewer

# 安装依赖
pnpm install

# 构建
pnpm build
```

## 模型配置

在项目根目录复制 `.env.example` 为 `.env`（PowerShell：`Copy-Item .env.example .env`），
然后填写 `BCILITE_API_KEY`。默认配置连接实验室内网的 bcilite 服务（`bcilab-lite`），需要对应的网络访问条件。
所有模型统一在 `packages/core/cordis.yml` 的 `llm.config` 选择：默认启用 `provider: bcilite`；
切换时注释当前行，再取消 `provider: bciflash` 或 `provider: aixj` 的注释，并填写对应的 `BCIFLASH_API_KEY` 或 `AIXJ_API_KEY`。
`.env` 只保留在本机；仓库中的示例文件不含真实密钥。

构建、类型检查和单元测试不需要模型凭据：

```bash
pnpm --filter @cordis-reviewer/core typecheck
pnpm test
pnpm test:split
```

AACR 评测还依赖本机的冻结清单、参考文件和 Git 对象缓存，这些数据不随仓库上传。
恢复方式及数据范围见 [AACR-Bench 评测划分](aacr-evaluation-split.md)。

## 运行演示

```bash
# Cordis 插件审查演示
pnpm demo

# AgentPool 演示
pnpm demo:pool

# 单 Agent 模型调用演示
pnpm demo:llm
```

## 添加新 Agent

1. 创建 Agent 类继承 `BaseAgent`
2. 定义 `static [Service.provide]`，并保证与 `config.id` 一致
3. 添加 Context 类型声明
4. 通过 `ctx.plugin()` 加载；注册由 `AgentRegistry` 自动完成

示例：

```typescript
// 1. 定义 Agent
import { Context, Service } from 'cordis';
import { BaseAgent, AgentConfig } from '@cordis-reviewer/core';

export class PerformanceAgent extends BaseAgent {
  static [Service.provide] = 'performanceAgent';

  constructor(ctx: Context, config?: Partial<AgentConfig>) {
    super(ctx, {
      id: 'performanceAgent',
      name: '性能检查Agent',
      description: '检查性能问题',
      ...config,
    });
  }

  protected async analyze(context: AgentContext): Promise<ReviewFinding[]> {
    // 实现分析逻辑
    return [];
  }
}

// 2. 扩展类型
declare module 'cordis' {
  interface Context {
    performanceAgent: PerformanceAgent;
  }
}

// 3. 加载使用（加载顺序不影响注册结果）
ctx.plugin(AgentRegistry);
ctx.plugin(PerformanceAgent);
ctx.plugin(AgentManager, {
  defaultConcurrency: 3,
  agentConcurrency: { performanceAgent: 2 },
});
await ctx.start();
ctx.performanceAgent.review(context);
```

## 故障排查

### 环境检查

```bash
pnpm check-env
```

### 编译错误

```bash
pnpm clean
pnpm install
pnpm build
```

### 常见问题

**Q: Agent 没有被 AgentManager 发现？**
A: 确认已加载 `AgentRegistry`。Agent 通过 `ctx.inject(['agentRegistry'])` 自注册，Manager 通过 `static inject = ['agentRegistry']` 消费注册表；加载顺序不再影响结果。

**Q: 插件卸载后还有定时器 / 请求在跑？**
A: 不要直接用全局 `setTimeout`。定时器用 `ctx.setTimeout()`，其它资源用 `ctx.effect()` 返回清理函数。

**Q: Context 类型提示不存在？**
A: 检查是否添加了 `declare module 'cordis'` 类型扩展

## 检查上下文策略

参见 [上下文策略](context-policies.md)。先构建，再从 packages/core 执行 `pnpm context:inspect --base <commit> --head <commit> --repo <path> --policy evidence-first --output context.json`。该命令不装载模型服务、不读取参考评论。

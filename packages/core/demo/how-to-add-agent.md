# 如何添加新 Agent

本文档介绍如何在 Cordis 插件架构下添加新的 Agent。

## 步骤

### 1. 创建 Agent 类

在 `packages/core/src/plugins/agents/` 创建新文件：

```typescript
// packages/core/src/plugins/agents/performance-agent.ts
import { Context, Service } from 'cordis';
import { BaseAgent } from './base-agent.js';
import type { AgentConfig, AgentContext } from '../../types/agent.js';
import type { ReviewFinding } from '../../types/index.js';

export class PerformanceAgent extends BaseAgent {
  // 必须定义，且与 config.id 一致
  static [Service.provide] = 'performanceAgent';

  constructor(ctx: Context, config?: Partial<AgentConfig>) {
    super(ctx, {
      id: 'performanceAgent',
      name: '性能检查Agent',
      description: '检查代码性能问题',
      ...config,
    });
  }

  protected async analyze(context: AgentContext): Promise<ReviewFinding[]> {
    const findings: ReviewFinding[] = [];

    if (context.snippets.some((snippet) => /for|while/.test(snippet.content))) {
      findings.push({
        id: `perf-${context.relativePath}-1`,
        type: 'performance',
        severity: 'warning',
        message: '发现循环，建议检查性能',
        file: context.relativePath,
        line: 1,
        agentId: this.id,
        suggestion: '考虑使用更高效的算法',
      });
    }

    return findings;
  }
}
```

### 2. 添加 Context 类型声明

在同一文件中添加类型扩展：

```typescript
declare module 'cordis' {
  interface Context {
    performanceAgent: PerformanceAgent;
  }
}
```

### 3. 导出 Agent

在 `packages/core/src/index.ts` 添加导出：

```typescript
export { PerformanceAgent } from './plugins/agents/performance-agent.js';
```

### 4. 使用 Agent

通过插件方式加载：

```typescript
import { Context } from 'cordis';
import { AgentRegistry, AgentManager } from '@cordis-reviewer/core';
import { PerformanceAgent } from './plugins/agents/performance-agent.js';

const ctx = new Context();

// 注册表：Agent 与 Manager 的共同依赖
ctx.plugin(AgentRegistry);

// 加载 Agent 插件；构造时自动注册到 registry
ctx.plugin(PerformanceAgent);

// Manager 注入 registry；并发策略只在 Manager 配置里出现一次
ctx.plugin(AgentManager, {
  defaultConcurrency: 3,
  agentConcurrency: { performanceAgent: 2 },
});

await ctx.start();

// 直接使用
const result = await ctx.performanceAgent.review(context);

// 或通过 AgentManager
const results = await ctx.agentManager.reviewFiles(files);
```

> 不需要手动注册。`BaseAgent` 在构造时通过 `ctx.inject(['agentRegistry'])` 注册，并通过 `ctx.effect()` 在卸载时自动注销。

## 完整示例

当前配置启用的 Agent 实现：

- `src/plugins/agents/defect-agent.ts` - 代码缺陷检查
- `src/plugins/agents/security-agent.ts` - 安全漏洞检查
- `src/plugins/agents/maintainability-agent.ts` - 可维护性检查
- `src/plugins/agents/performance-agent.ts` - 性能问题检查

## 关键点

1. **继承 BaseAgent** - 所有 Agent 必须继承 `BaseAgent`
2. **定义 Service.provide** - `static [Service.provide]` 必须与 `config.id` 一致
3. **实现 analyze()** - 返回 `ReviewFinding[]`
4. **添加类型声明** - 使用 `declare module 'cordis'` 扩展 `Context`
5. **通过插件加载** - 使用 `ctx.plugin()`，不要直接 `new`
6. **不要手动注册** - `AgentRegistry` 会随插件生命周期自动维护
7. **配置参数** - Agent 支持 `priority`、`enabled` 等；并发数归 AgentManager 管，不在 Agent 上配置

## 测试

```bash
# 类型检查
pnpm typecheck

# 运行测试
pnpm test

# 运行集成演示
pnpm demo:cordis
```

## 最佳实践

1. **单一职责** - 每个 Agent 只负责一类检查
2. **轻量化** - `analyze()` 应该快速完成；重 I/O（如 LLM 调用）交给可配置的并发池
3. **可配置** - 通过 config 支持自定义
4. **清晰的消息** - `finding.message` 应该明确问题所在
5. **提供建议** - `finding.suggestion` 提供修复建议

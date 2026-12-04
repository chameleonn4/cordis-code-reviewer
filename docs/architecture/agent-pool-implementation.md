# AgentPool实现方案

> **实现状态说明（2026-10-29）**：本文是 AgentPool 的设计分析。当前代码中 Agent 通过 `AgentRegistry` 注册，`AgentManager` 通过 `static inject = ['agentRegistry']` 消费注册表，不再直接 `new Agent(...)`。并发数的唯一配置来源是 `AgentManagerConfig`（`defaultConcurrency` + `agentConcurrency`）；Agent 不再持有 `maxConcurrency`，`AgentPool` 的 `maxConcurrency` 只是解析后的运行时参数，且没有默认值。以 `src/plugins/services/agent-manager.ts` 为准。

**场景**: Agent调用远程LLM API（轻量级）  
**目标**: 实现Agent池 + 无锁并发

---

## 核心问题分析

下方的多个方案是早期设计草图，其中的 `new Agent(...)` 和独立并发默认值不是当前实现。
当前运行时代码以 `src/plugins/services/agent-manager.ts`、`agent-pool.ts` 和
`src/plugins/agents/base-agent.ts` 为准。

### Agent是轻量级的意味着什么？

```typescript
class SecurityAgent {
  async analyze(context) {
    // 1. 轻量级：解析代码（内存操作）
    const patterns = this.detectPatterns(context.snippets.map((snippet) => snippet.content).join('\n'));
    
    // 2. 重量级：调用远程API（网络I/O）
    const result = await fetch('https://api.anthropic.com/v1/messages', {
      body: JSON.stringify({ model: 'claude-3', prompt: ... })
    });
    
    return result;
  }
}
```

**关键洞察**：
- Agent对象本身很轻（只是代码逻辑）
- 但**API调用**是瓶颈：
  - 网络延迟：50-200ms
  - API限流：Claude API限制 50请求/分钟
  - 并发限制：API提供商可能限制同时连接数

**所以Agent池的真正作用不是"复用重对象"，而是：**
1. ✅ **API限流控制**：避免触发API速率限制
2. ✅ **并发数控制**：避免同时发起1000个网络请求
3. ✅ **错误隔离**：单个Agent出错不影响其他

---

## 实现方案对比

### 方案1: 简单版AgentPool（推荐）

**核心思想**：池只是个"令牌桶"，控制同时进行的任务数

```typescript
/**
 * 简单Agent池 - 基于信号量
 */
class AgentPool {
  private agent: BaseAgent;           // 单个Agent实例
  private semaphore: Semaphore;       // 信号量控制并发
  private maxConcurrency: number;
  
  constructor(agent: BaseAgent, maxConcurrency: number = 5) {
    this.agent = agent;
    this.maxConcurrency = maxConcurrency;
    this.semaphore = new Semaphore(maxConcurrency);
  }
  
  async review(context: AgentContext): Promise<AgentResult> {
    // 获取令牌（如果没有空闲令牌，会等待）
    await this.semaphore.acquire();
    
    try {
      // 执行真正的审查
      return await this.agent.review(context);
    } finally {
      // 释放令牌
      this.semaphore.release();
    }
  }
  
  getStatus() {
    return {
      available: this.semaphore.available,
      running: this.maxConcurrency - this.semaphore.available,
      total: this.maxConcurrency,
    };
  }
}

/**
 * 信号量实现
 */
class Semaphore {
  private permits: number;
  private waitQueue: Array<() => void> = [];
  
  constructor(permits: number) {
    this.permits = permits;
  }
  
  async acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return;
    }
    
    // 没有可用令牌，加入等待队列
    return new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
  }
  
  release(): void {
    if (this.waitQueue.length > 0) {
      // 有任务在等待，直接给它
      const resolve = this.waitQueue.shift()!;
      resolve();
    } else {
      // 没人等待，归还令牌
      this.permits++;
    }
  }
  
  get available(): number {
    return this.permits;
  }
}
```

**使用示例**：
```typescript
// 创建池
const securityPool = new AgentPool(
  new SecurityAgent(ctx),
  5  // 最多5个并发
);

// 100个文件并发调用，但实际只有5个同时进行
const results = await Promise.all(
  contexts.map(context => securityPool.review(context))
);

// 执行流程：
// 前5个文件：立即开始
// 第6个文件：等待任意一个完成
// 第7个文件：等待任意一个完成
// ...
```

**优点**：
- ✅ 简单：只需要实现Semaphore
- ✅ 轻量：只有1个Agent实例
- ✅ 有效控制并发
- ✅ 自动排队等待

**缺点**：
- ⚠️ 没有"状态"概念（不知道Agent在处理哪个文件）

---

### 方案2: 完整版AgentPool（状态可查询）

**核心思想**：池中有多个Agent实例，每个实例追踪自己的任务

```typescript
/**
 * 完整Agent池 - 支持状态查询
 */
class AgentPool {
  private agents: PooledAgent[] = [];
  private poolSize: number;
  
  constructor(AgentClass: typeof BaseAgent, ctx: Context, poolSize: number = 5) {
    this.poolSize = poolSize;
    
    // 创建多个Agent实例
    for (let i = 0; i < poolSize; i++) {
      this.agents.push(new PooledAgent(new AgentClass(ctx), i));
    }
  }
  
  async review(context: AgentContext): Promise<AgentResult> {
    // 等待空闲Agent
    const agent = await this.waitForIdleAgent();
    
    // 标记为忙碌
    agent.markBusy(context);
    
    try {
      const result = await agent.review(context);
      return result;
    } finally {
      // 标记为空闲
      agent.markIdle();
    }
  }
  
  private async waitForIdleAgent(): Promise<PooledAgent> {
    while (true) {
      // 找空闲的Agent
      const idle = this.agents.find(a => a.isIdle());
      if (idle) return idle;
      
      // 都在忙，等50ms后重试
      await sleep(50);
    }
  }
  
  getStatus() {
    return {
      total: this.poolSize,
      idle: this.agents.filter(a => a.isIdle()).length,
      busy: this.agents.filter(a => a.isBusy()).length,
      agents: this.agents.map(a => ({
        id: a.id,
        status: a.status,
        currentFile: a.currentFile,
        processedCount: a.processedCount,
      })),
    };
  }
}

/**
 * 池中的Agent包装器
 */
class PooledAgent {
  private agent: BaseAgent;
  private _status: 'idle' | 'busy' = 'idle';
  private _currentFile: string | null = null;
  private _processedCount: number = 0;
  
  public readonly id: string;
  
  constructor(agent: BaseAgent, index: number) {
    this.agent = agent;
    this.id = `${agent.id}-${index}`;
  }
  
  isIdle(): boolean {
    return this._status === 'idle';
  }
  
  isBusy(): boolean {
    return this._status === 'busy';
  }
  
  markBusy(context: AgentContext): void {
    this._status = 'busy';
    this._currentFile = context.relativePath;
  }
  
  markIdle(): void {
    this._status = 'idle';
    this._currentFile = null;
    this._processedCount++;
  }
  
  async review(context: AgentContext): Promise<AgentResult> {
    return this.agent.review(context);
  }
  
  get status() { return this._status; }
  get currentFile() { return this._currentFile; }
  get processedCount() { return this._processedCount; }
}
```

**使用示例**：
```typescript
const securityPool = new AgentPool(SecurityAgent, ctx, 5);

// 查询状态
console.log(securityPool.getStatus());
// 输出：
// {
//   total: 5,
//   idle: 2,
//   busy: 3,
//   agents: [
//     { id: 'security-0', status: 'busy', currentFile: 'src/auth.ts', processedCount: 10 },
//     { id: 'security-1', status: 'busy', currentFile: 'src/db.ts', processedCount: 8 },
//     { id: 'security-2', status: 'busy', currentFile: 'src/api.ts', processedCount: 12 },
//     { id: 'security-3', status: 'idle', currentFile: null, processedCount: 9 },
//     { id: 'security-4', status: 'idle', currentFile: null, processedCount: 11 },
//   ]
// }
```

**优点**：
- ✅ 状态清晰可查询
- ✅ 可以看到每个Agent实例在干什么
- ✅ 支持负载统计

**缺点**：
- ⚠️ 复杂：需要管理多个实例
- ⚠️ 内存占用稍高（5个实例 vs 1个实例）

---

### 方案3: 混合方案（推荐给你）

**核心思想**：
- 用方案1的简单性（1个Agent实例 + 信号量）
- 加上Manager层的任务追踪（满足状态查询需求）

```typescript
/**
 * 简化版AgentPool - 只负责限流
 */
class AgentPool {
  private agent: BaseAgent;
  private semaphore: Semaphore;
  private maxConcurrency: number;
  
  constructor(agent: BaseAgent, maxConcurrency: number = 5) {
    this.agent = agent;
    this.maxConcurrency = maxConcurrency;
    this.semaphore = new Semaphore(maxConcurrency);
  }
  
  async review(context: AgentContext): Promise<AgentResult> {
    await this.semaphore.acquire();
    try {
      return await this.agent.review(context);
    } finally {
      this.semaphore.release();
    }
  }
  
  getConcurrency() {
    return {
      max: this.maxConcurrency,
      available: this.semaphore.available,
      active: this.maxConcurrency - this.semaphore.available,
    };
  }
}

/**
 * AgentManager - 负责任务追踪
 */
class AgentManager extends Service {
  private securityPool: AgentPool;
  private maintainabilityPool: AgentPool;
  private performancePool: AgentPool;
  
  // 任务追踪
  private runningTasks: Map<string, TaskInfo> = new Map();
  
  constructor(ctx: Context, config: ManagerConfig) {
    super(ctx, 'agentManager', true);
    
    // 创建池（根据API限流配置并发数）
    this.securityPool = new AgentPool(
      new SecurityAgent(ctx),
      config.securityConcurrency || 5
    );
    this.maintainabilityPool = new AgentPool(
      new MaintainabilityAgent(ctx),
      config.maintainabilityConcurrency || 5
    );
    this.performancePool = new AgentPool(
      new PerformanceAgent(ctx),
      config.performanceConcurrency || 5
    );
  }
  
  async reviewFile(context: AgentContext): Promise<AgentResult[]> {
    const taskId = randomUUID();
    
    // 记录任务开始
    this.runningTasks.set(taskId, {
      id: taskId,
      file: context.relativePath,
      startTime: Date.now(),
      agents: {
        security: 'pending',
        quality: 'pending',
        style: 'pending',
      },
    });
    
    try {
      // 并行执行3个Agent
      const results = await Promise.all([
        this.runWithTracking(taskId, 'security', () =>
          this.securityPool.review(context)
        ),
        this.runWithTracking(taskId, 'quality', () =>
          this.qualityPool.review(context)
        ),
        this.runWithTracking(taskId, 'style', () =>
          this.stylePool.review(context)
        ),
      ]);
      
      // 标记完成
      this.runningTasks.get(taskId)!.status = 'completed';
      
      return results;
    } finally {
      // 5秒后清理任务记录
      setTimeout(() => this.runningTasks.delete(taskId), 5000);
    }
  }
  
  private async runWithTracking<T>(
    taskId: string,
    agentType: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const task = this.runningTasks.get(taskId)!;
    
    task.agents[agentType] = 'running';
    try {
      const result = await fn();
      task.agents[agentType] = 'completed';
      return result;
    } catch (error) {
      task.agents[agentType] = 'error';
      throw error;
    }
  }
  
  async reviewFiles(contexts: AgentContext[]): Promise<AgentResult[]> {
    // 并发处理所有文件（池会自动限流）
    const results = await Promise.all(
      contexts.map(context => this.reviewFile(context))
    );
    
    return results.flat();
  }
  
  /**
   * 查询当前状态
   */
  getStatus() {
    return {
      pools: {
        security: this.securityPool.getConcurrency(),
        quality: this.qualityPool.getConcurrency(),
        style: this.stylePool.getConcurrency(),
      },
      runningTasks: Array.from(this.runningTasks.values()),
      summary: {
        totalTasks: this.runningTasks.size,
        completedTasks: Array.from(this.runningTasks.values()).filter(
          t => t.status === 'completed'
        ).length,
      },
    };
  }
}
```

**状态查询效果**：
```typescript
agentManager.getStatus()
// 输出：
{
  pools: {
    security: { max: 5, available: 2, active: 3 },
    quality: { max: 5, available: 1, active: 4 },
    style: { max: 5, available: 3, active: 2 },
  },
  runningTasks: [
    {
      id: 'task-1',
      file: 'src/auth.ts',
      startTime: 1698400000000,
      agents: {
        security: 'running',
        quality: 'completed',
        style: 'running',
      }
    },
    {
      id: 'task-2',
      file: 'src/db.ts',
      startTime: 1698400001000,
      agents: {
        security: 'pending',  // 在队列中等待
        quality: 'running',
        style: 'completed',
      }
    },
    // ...
  ],
  summary: {
    totalTasks: 15,
    completedTasks: 8,
  }
}
```

---

## 并发数配置建议

由于你的Agent调用远程API，需要考虑：

### 1. API限流
```typescript
// Claude API限制: 50 requests/min
// 如果每个文件需要3个Agent × 1次API调用 = 3次/文件
// 那么每分钟最多处理: 50 / 3 ≈ 16个文件

const config = {
  securityConcurrency: 5,  // SecurityAgent最多5个并发
  qualityConcurrency: 5,
  styleConcurrency: 5,
  // 总并发 = 5 + 5 + 5 = 15，不会触发限流
};
```

### 2. 网络带宽
```typescript
// 如果你的网络延迟是100ms，带宽足够
// 可以提高并发数
const config = {
  securityConcurrency: 10,
  qualityConcurrency: 10,
  styleConcurrency: 10,
};
```

### 3. 成本控制
```typescript
// Claude API按token收费
// 并发太高 = 成本太高
const config = {
  securityConcurrency: 3,  // 降低并发，省钱
  qualityConcurrency: 3,
  styleConcurrency: 3,
};
```

---

## 推荐实现

**给你的建议：方案3（混合方案）**

**理由**：
1. ✅ **简单**：AgentPool只需要Semaphore（50行代码）
2. ✅ **轻量**：每种Agent只有1个实例（符合你的轻量级场景）
3. ✅ **状态可查**：Manager追踪任务，知道正在处理哪些文件
4. ✅ **灵活配置**：每种Agent独立配置并发数（适应不同API限流）

**实现优先级**：
1. 先实现Semaphore（可以用现成的库`async-sema`）
2. 再实现AgentPool（包装Agent + Semaphore）
3. 最后在AgentManager中添加任务追踪

**下一步**：
要我现在实现这个方案的代码吗？还是你还有其他疑问？

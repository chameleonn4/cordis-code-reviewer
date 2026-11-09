# Agent并发模型设计分析

**日期**: 2026-10-27  
**讨论**: Agent状态管理与文件并发审查策略

> 本文记录早期的串行队列方案讨论，不是当前实现说明。当前 Agent 允许并发分析；`AgentPool`
> 使用信号量限制并发，统一由 `AgentManagerConfig` 配置。请以
> [AgentPool 实现说明](agent-pool-implementation.md)和 `src/plugins/services/agent-manager.ts` 为准。

---

## 用户需求

- 用户会把整个项目（大量文件）提交审查
- 需要支持多文件并发审查（提高速度）
- Agent状态保留：空闲、运行中、错误
- 使用**锁机制**：Agent必须等待上一个任务完成才能处理下一个文件

---

## 方案对比

### 用户提出的方案：Agent加锁（任务队列）

```typescript
class BaseAgent {
  private status: AgentStatus; // idle / running / error
  private taskQueue: AgentContext[] = [];
  private lock: boolean = false;
  
  async review(context: AgentContext) {
    // 如果正在运行，加入队列等待
    if (this.lock) {
      await this.waitUntilIdle();
    }
    
    this.lock = true;
    this.status = AgentStatus.RUNNING;
    
    try {
      const findings = await this.analyze(context);
      this.status = AgentStatus.IDLE;
      return { findings, ... };
    } catch (error) {
      this.status = AgentStatus.ERROR;
      throw error;
    } finally {
      this.lock = false;
      this.processNextInQueue(); // 处理队列中的下一个
    }
  }
}
```

**执行流程**：
```
3个Agent实例 × 100个文件 = 串行处理

SecurityAgent: file1 → file2 → file3 → ... → file100 (串行)
QualityAgent:  file1 → file2 → file3 → ... → file100 (串行)
StyleAgent:    file1 → file2 → file3 → ... → file100 (串行)

总耗时 ≈ 100 × (agent1_time + agent2_time + agent3_time)
```

**优点**：
- ✅ 状态清晰，易于理解
- ✅ 没有竞态条件
- ✅ 可以实时查询"Agent在干什么"
- ✅ 符合直觉的"资源占用"模型

**缺点**：
- ❌ **性能瓶颈**：3个Agent串行处理100个文件，慢
- ❌ 实现复杂：需要队列、锁、等待机制
- ❌ 可能死锁：如果error状态没恢复，后续任务永远等待

---

### 优化方案A：Agent池 + 无锁并发（推荐）

**核心思想**：
- 每个Agent类型创建**多个实例**（Agent池）
- 文件并发调度到空闲的Agent实例
- 单个实例内部串行，实例之间并行

```typescript
class AgentPool {
  private agents: BaseAgent[] = []; // 同类型Agent的多个实例
  private poolSize: number = 5;     // 池大小（可配置）
  
  constructor(AgentClass, poolSize = 5) {
    for (let i = 0; i < poolSize; i++) {
      this.agents.push(new AgentClass(ctx));
    }
  }
  
  async review(context: AgentContext): Promise<AgentResult> {
    // 找到空闲的Agent实例
    const agent = await this.getIdleAgent();
    return agent.review(context);
  }
  
  private async getIdleAgent(): Promise<BaseAgent> {
    while (true) {
      // 找第一个空闲的
      const idle = this.agents.find(a => a.status === AgentStatus.IDLE);
      if (idle) return idle;
      
      // 都在忙，等一会再找
      await sleep(50);
    }
  }
}

class AgentManager {
  private securityPool: AgentPool;
  private qualityPool: AgentPool;
  private stylePool: AgentPool;
  
  async reviewFiles(contexts: AgentContext[]) {
    // 并发处理所有文件
    const results = await Promise.all(
      contexts.map(async (context) => {
        // 每个文件的3个Agent并行
        const [security, quality, style] = await Promise.all([
          this.securityPool.review(context),
          this.qualityPool.review(context),
          this.stylePool.review(context),
        ]);
        return [security, quality, style];
      })
    );
    
    return results.flat();
  }
}
```

**执行流程**（假设每个池5个实例）：
```
SecurityAgent池(5个): 
  instance1: file1 → file6 → file11 → ...
  instance2: file2 → file7 → file12 → ...
  instance3: file3 → file8 → file13 → ...
  instance4: file4 → file9 → file14 → ...
  instance5: file5 → file10 → file15 → ...

同时QualityAgent池(5个)和StyleAgent池(5个)也在并行工作

总耗时 ≈ 100 / 5 × max(agent_time)  // 快5倍！
```

**优点**：
- ✅ **性能大幅提升**：5个实例 = 5倍并发
- ✅ 保留状态：每个实例有自己的状态
- ✅ 动态负载均衡：自动找空闲实例
- ✅ 可配置池大小：根据CPU核心数调整

**缺点**：
- ⚠️ 内存占用增加：3种Agent × 5实例 = 15个对象
- ⚠️ 需要实现AgentPool管理逻辑

---

### 优化方案B：完全无状态 + Promise限流（最简单）

**核心思想**：
- Agent完全无状态，可以无限并发
- 用`p-limit`库控制并发数量（避免CPU/内存爆炸）

```typescript
import pLimit from 'p-limit';

class AgentManager {
  private securityAgent: SecurityAgent; // 单例，无状态
  private qualityAgent: QualityAgent;
  private styleAgent: StyleAgent;
  
  async reviewFiles(contexts: AgentContext[]) {
    const limit = pLimit(10); // 最多10个文件同时处理
    
    const results = await Promise.all(
      contexts.map((context) =>
        limit(async () => {
          // 每个文件的3个Agent并行
          return Promise.all([
            this.securityAgent.review(context),
            this.qualityAgent.review(context),
            this.styleAgent.review(context),
          ]);
        })
      )
    );
    
    return results.flat();
  }
}

// Agent实现（完全无状态）
class BaseAgent {
  async review(context: AgentContext): Promise<AgentResult> {
    // 不存储任何状态
    const findings = await this.analyze(context);
    return { agentId: this.id, findings, ... };
  }
}
```

**执行流程**：
```
同时处理10个文件，每个文件3个Agent并行：

时刻1: file1-10同时进行 (10×3=30个并发任务)
时刻2: file11-20同时进行
...

总耗时 ≈ 100 / 10 × max(agent_time)
```

**优点**：
- ✅ **最简单**：不需要池、队列、锁
- ✅ **性能最好**：充分利用并发
- ✅ **内存友好**：只有3个Agent实例
- ✅ 可控并发：通过`pLimit(n)`调整

**缺点**：
- ❌ **无法查询状态**："SecurityAgent在干什么？" 无法回答
- ❌ 失去"资源占用"的直观性

---

### 优化方案C：混合方案（用户方案 + 并发控制）

**核心思想**：
- 保留用户的锁机制（状态清晰）
- 但允许**有限的并发**（而不是完全串行）

```typescript
class BaseAgent {
  private status: AgentStatus = AgentStatus.IDLE;
  private currentTasks: Set<Promise<any>> = new Set();
  private maxConcurrency: number = 3; // 允许3个任务同时进行
  
  async review(context: AgentContext): Promise<AgentResult> {
    // 如果达到并发上限，等待
    while (this.currentTasks.size >= this.maxConcurrency) {
      await Promise.race(this.currentTasks); // 等任意一个完成
    }
    
    const task = this._doReview(context);
    this.currentTasks.add(task);
    
    try {
      return await task;
    } finally {
      this.currentTasks.delete(task);
    }
  }
  
  private async _doReview(context: AgentContext): Promise<AgentResult> {
    this.status = AgentStatus.RUNNING;
    try {
      const findings = await this.analyze(context);
      this.status = AgentStatus.IDLE;
      return { findings, ... };
    } catch (error) {
      this.status = AgentStatus.ERROR;
      throw error;
    }
  }
}
```

**执行流程**：
```
SecurityAgent: [file1, file2, file3] → [file4, file5, file6] → ... (每批3个)
QualityAgent:  [file1, file2, file3] → [file4, file5, file6] → ...
StyleAgent:    [file1, file2, file3] → [file4, file5, file6] → ...

总耗时 ≈ (100 / 3) × max(agent_time)  // 快3倍
```

**优点**：
- ✅ 保留状态（但变成RUNNING/IDLE切换）
- ✅ 有一定并发（比完全串行快）
- ✅ 可控资源占用

**缺点**：
- ⚠️ 状态语义模糊："RUNNING"可能同时处理3个任务
- ⚠️ 实现复杂度中等

---

## 性能对比（假设100个文件，每个Agent处理1秒）

| 方案 | 总耗时 | Agent实例数 | 实现复杂度 | 状态可查询 |
|-----|--------|-----------|----------|----------|
| 用户方案（完全串行） | ~300秒 | 3个 | 中 | ✅ 清晰 |
| 方案A（Agent池×5） | ~60秒 | 15个 | 高 | ✅ 清晰 |
| 方案B（无状态+限流10） | ~30秒 | 3个 | **低** | ❌ 无 |
| 方案C（混合×3并发） | ~100秒 | 3个 | 中 | ⚠️ 模糊 |

---

## 推荐方案

### 我的建议：**方案B（无状态+限流）**

**理由**：
1. **性能最优**：充分利用CPU，最快完成审查
2. **代码最简单**：不需要额外的池/队列/锁逻辑
3. **扩展性好**：轻松调整并发数（`pLimit(10)` → `pLimit(20)`）
4. **符合现代异步模式**：类似数据库连接池、HTTP请求池

**你担心的"状态查询"问题可以这样解决**：

```typescript
class AgentManager {
  private runningTasks: Map<string, TaskInfo> = new Map();
  
  async reviewFile(context: AgentContext) {
    const taskId = randomUUID();
    
    // 记录任务信息
    this.runningTasks.set(taskId, {
      file: context.filePath,
      agents: ['security', 'quality', 'style'],
      startTime: Date.now(),
      status: 'running',
    });
    
    try {
      const results = await Promise.all([
        this.securityAgent.review(context),
        this.qualityAgent.review(context),
        this.styleAgent.review(context),
      ]);
      
      this.runningTasks.get(taskId).status = 'completed';
      return results;
    } finally {
      setTimeout(() => this.runningTasks.delete(taskId), 5000); // 5秒后清理
    }
  }
  
  // 查询当前正在审查的文件
  getRunningTasks(): TaskInfo[] {
    return Array.from(this.runningTasks.values());
  }
}
```

这样就能查询：
- "现在正在审查哪些文件？"
- "SecurityAgent在审file1.ts和file5.ts"
- 但Agent自己没有"状态"，状态在Manager层管理

---

### 如果你坚持要Agent有状态，那推荐：**方案A（Agent池）**

**适合场景**：
- 每个Agent非常重量级（比如要加载大模型）
- 需要Agent级别的资源隔离
- 对状态查询的要求很高

**不推荐方案C（混合）**：
- 状态语义不清晰（RUNNING到底在处理几个？）
- 复杂度高但收益不大

---

## 决策问题

请回答：

1. **你能接受"状态在Manager层管理"吗？**
   - 接受 → 方案B（最简单最快）
   - 不接受 → 方案A（Agent池）

2. **Agent是否会很重？**（比如要加载模型、初始化大对象）
   - 是 → 方案A更合适（实例复用）
   - 否 → 方案B更合适（轻量无状态）

3. **期望的并发度？**
   - 方案B可以轻松支持10-50并发
   - 方案A的池大小通常是CPU核心数×2（比如16核 → 池大小32）

你的决策是？

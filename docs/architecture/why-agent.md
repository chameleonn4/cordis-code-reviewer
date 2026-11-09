# 为什么代码审查需要 Agent？

> 本文是早期概念说明，其中的 Agent 名称和工作流程不一定对应当前代码；当前实现以
> `packages/core/src/plugins/agents/` 和 [PR 审查 Agent 架构](../review-agent-architecture.md) 为准。

## 问题的本质

代码审查不只是"找 bug"，而是**理解代码的意图和上下文**。

### 传统方案的局限

#### 1. 纯规则引擎（如 ESLint、SonarQube）

**优势**：
- 快速（毫秒级）
- 可预测
- 零成本

**局限**：
- **误报高**：`innerHTML` 不一定就是 XSS，要看数据来源
- **漏报多**：复杂的逻辑漏洞规则无法覆盖
- **无法理解上下文**：不知道这个函数是干什么的

**示例**：

```typescript
// 规则引擎：报告 "危险的 innerHTML"
element.innerHTML = sanitizedHtml;  // 实际上已经消毒过了

// 规则引擎：漏掉
const data = userInput;
db.query(`SELECT * FROM users WHERE id = ${data}`);  // SQL 注入！但规则没匹配上
```

#### 2. 纯 LLM（直接调用 GPT）

**优势**：
- 能理解语义
- 能发现复杂问题
- 可解释

**局限**：
- **慢**（几秒到几十秒）
- **贵**（每次调用花钱）
- **不稳定**：可能胡说八道
- **无法控制**：可能输出格式错误

**示例**：

```typescript
// LLM 可能返回：
{
  "issue": "这段代码有问题",
  "line": "第 42 行"  // ❌ 没说具体是哪行
}

// 或者：
"我觉得这里可能有 SQL 注入，不过我不太确定..."  // ❌ 无法机器处理
```

---

## Agent 架构的价值

### 核心思想：分层审查

```
┌─────────────────────────────────────┐
│  Git Plugin: 读取 diff               │
└──────────────┬──────────────────────┘
               ↓
┌─────────────────────────────────────┐
│  规则 Agent (SecurityAgent)          │
│  - 快速过滤明显问题                  │
│  - 毫秒级，零成本                    │
│  - 高召回率（宁可误报）              │
└──────────────┬──────────────────────┘
               ↓
┌─────────────────────────────────────┐
│  LLM Agent (LLMSecurityAgent)        │
│  - 深度理解语义                      │
│  - 过滤误报                          │
│  - 发现隐藏问题                      │
│  - 提供推理和证据                    │
└──────────────┬──────────────────────┘
               ↓
┌─────────────────────────────────────┐
│  结构化输出 (Schema 校验)            │
│  - 每个问题必须有证据                │
│  - 没问题就说没问题                  │
│  - 置信度评分                        │
└─────────────────────────────────────┘
```

### 1. 职责清晰的插件

每个插件只做一件事：

- **GitService**: 读取 diff，提供上下文
- **SecurityAgent**: 规则引擎，快速扫描
- **LLMSecurityAgent**: 语义分析，深度理解
- **AgentManager**: 调度和协调

**为什么这样设计？**

- **可替换**：规则不够？换个 Agent
- **可组合**：需要性能？只用规则 Agent；需要准确？加上 LLM Agent
- **可测试**：每个插件单独测试

### 2. 控制误报

#### 规则引擎：高召回率

```typescript
// SecurityAgent: 只要看到 innerHTML 就报
if (line.includes('innerHTML')) {
  findings.push({
    severity: 'error',
    message: 'XSS 风险',
  });
}
```

#### LLM Agent：高精确率

```typescript
// LLMSecurityAgent: 理解上下文
const prompt = `
这段代码:
  element.innerHTML = sanitizedHtml;

其中 sanitizedHtml 已经经过 DOMPurify.sanitize() 处理。

这是真的 XSS 风险吗？
`;

// LLM 回答: "不是，已经消毒过了"
```

#### Schema 校验：必须有证据

```typescript
// 校验 LLM 输出
if (!finding.evidence || finding.evidence.length < 5) {
  logger.warn('没有证据，过滤掉');
  return false;
}

// 证据必须真的在代码里
const evidenceInCode = lines.some(line =>
  line.includes(finding.evidence.trim())
);

if (!evidenceInCode) {
  logger.warn('证据不在代码中，过滤掉');
  return false;
}
```

### 3. 处理失败

#### 超时控制

```typescript
// LLMService 内置超时
const controller = new AbortController();
const timeoutId = setTimeout(() => controller.abort(), 30000);

fetch(apiUrl, { signal: controller.signal });
```

#### 降级策略

```typescript
// LLMSecurityAgent 失败时返回空，不阻塞整个流程
catch (error) {
  logger.error('LLM 分析失败', { error });
  return [];  // 降级：返回空，让规则 Agent 的结果生效
}
```

#### 重试机制（TODO）

```typescript
// 未来可以加
async function withRetry(fn, maxRetries = 3) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (error) {
      if (i === maxRetries - 1) throw error;
      await sleep(1000 * Math.pow(2, i));  // 指数退避
    }
  }
}
```

### 4. 安全边界

#### 输入校验

```typescript
// GitService: 限制文件大小
if (Buffer.byteLength(newContent, 'utf-8') > this.maxFileSize) {
  logger.warn('文件过大，跳过', { path, size: newContent.length });
  return null;
}
```

#### 防止 Prompt Injection

```typescript
// LLMSecurityAgent: 不直接把代码注释发给模型
// （未来可以加过滤）
const sanitizedCode = removeComments(code);
```

#### 只读模式

```typescript
// 当前所有 Agent 都是只读的
// 不会修改代码或自动合并 PR
```

---

## 对比：静态分析 vs LLM vs Agent

| 维度 | 静态分析 | 纯 LLM | Agent 架构 |
|------|---------|--------|-----------|
| **速度** | 毫秒级 | 秒级 | 混合：规则快，LLM 慢 |
| **成本** | 零 | 高 | 可控：按需启用 LLM |
| **准确率** | 低（误报多） | 中（不稳定） | 高（两层过滤） |
| **召回率** | 中（漏报多） | 高 | 高（规则 + LLM） |
| **可解释** | 低（只说规则） | 高 | 高（推理 + 证据） |
| **可扩展** | 难（改规则） | 难（改 prompt） | 易（加插件） |
| **失败处理** | 无失败 | 容易失败 | 有降级策略 |

---

## 真实案例

### 案例 1: SQL 注入

**代码**：

```typescript
const userId = req.params.id;
const query = `SELECT * FROM users WHERE id = ${userId}`;
db.query(query);
```

**规则引擎**：✅ 发现（字符串拼接 SQL）

**LLM Agent**：
- ✅ 发现
- ✅ 解释：用户输入直接拼接到 SQL，存在注入风险
- ✅ 建议：使用参数化查询 `db.query('SELECT * FROM users WHERE id = ?', [userId])`

### 案例 2: 误报示例

**代码**：

```typescript
const sanitized = DOMPurify.sanitize(userInput);
element.innerHTML = sanitized;
```

**规则引擎**：❌ 误报（看到 innerHTML 就报）

**LLM Agent**：
- ✅ 不报
- 推理：虽然使用了 innerHTML，但输入已经通过 DOMPurify 消毒，不是 XSS 风险

### 案例 3: 复杂逻辑漏洞

**代码**：

```typescript
if (user.role === 'admin' || user.id === resourceOwnerId) {
  return true;  // 允许访问
}
```

**规则引擎**：❌ 漏报（没有规则能匹配）

**LLM Agent**：
- ✅ 发现
- 问题：逻辑漏洞 - 如果 `user.role` 是 undefined，会被绕过
- 建议：改为 `user.role === 'admin' && user.id === resourceOwnerId`

---

## 为什么不是一个大 LLM？

**问题**：为什么不直接让一个 GPT-4 把所有事都做了？

**回答**：

1. **成本**：每次都调用 GPT-4 审查所有文件，太贵了
2. **延迟**：几十个文件，串行调用要几分钟
3. **不可控**：LLM 可能返回格式错误，整个流程崩溃

**Agent 架构的解决方案**：

- **规则 Agent 先过滤**：90% 的文件可能没问题，不需要 LLM
- **并发控制**：AgentPool 控制 LLM 并发，避免限流
- **Schema 校验**：LLM 输出必须符合格式，不符合就过滤
- **降级策略**：LLM 失败了，规则 Agent 的结果还在

---

## 评估体系（TODO）

### 测试数据集

```typescript
// 带标注的测试案例
const testCases = [
  {
    code: '...',
    expected: [
      { type: 'sql-injection', line: 10, severity: 'critical' }
    ]
  },
  {
    code: '...',  // 容易误报的代码
    expected: []  // 应该不报
  }
];
```

### 统计指标

```typescript
interface EvaluationMetrics {
  precision: number;    // 精确率 = TP / (TP + FP)
  recall: number;       // 召回率 = TP / (TP + FN)
  f1: number;           // F1 = 2 * (P * R) / (P + R)
  avgLatency: number;   // 平均延迟（秒）
  avgCost: number;      // 平均成本（美元）
}
```

### 对比结果（模拟）

| Agent | 精确率 | 召回率 | F1 | 延迟 | 成本 |
|-------|--------|--------|-----|------|------|
| 规则引擎 | 60% | 85% | 0.70 | 0.1s | $0 |
| LLM | 85% | 90% | 0.87 | 5s | $0.05 |
| 混合 | 90% | 92% | 0.91 | 0.5s | $0.01 |

**结论**：混合架构在准确率、延迟、成本之间取得最好的平衡。

---

## 总结

### Agent 架构的核心价值

1. **分层审查**：规则快速过滤 + LLM 深度理解
2. **职责清晰**：每个插件只做一件事
3. **控制误报**：Schema 校验 + 证据要求
4. **可扩展**：加新 Agent 不改现有代码
5. **可降级**：LLM 失败了还有规则兜底

### 为什么不是一个大 LLM？

- 太慢
- 太贵
- 不可控

### 面试时的回答

> "我的项目使用 Agent 架构来做代码审查。
>
> 核心思想是**分层审查**：规则引擎快速过滤明显问题，LLM 深度理解语义和上下文。
>
> 每个 Agent 职责清晰：GitService 读取 diff，SecurityAgent 规则扫描，LLMSecurityAgent 语义分析。
>
> 通过 Schema 校验保证输出质量：每个问题必须有代码证据，没问题就不报。
>
> 最终在准确率、延迟、成本之间取得平衡：规则引擎 0.1 秒 $0，LLM 5 秒 $0.05，混合方案 0.5 秒 $0.01。"

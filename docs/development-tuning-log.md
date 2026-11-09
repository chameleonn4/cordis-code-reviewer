# Development 调优运行记录

## Round 1（中断）

- 运行 ID：`dev-r1-baseline-cap3-n2-20261104`
- Split：`development`；`offset=0`、`limit=2`；六个实验臂；语义裁判开启。
- 基线配置：`bcilab-flash`、thinking disabled、temperature `0.2`、max tokens `3000`、confidence threshold `0.5`、file context、模型请求并发上限 `3`。
- 预定候选：仅将 max tokens 改为 `4500`，在完全相同的 development PR 范围上运行。基线未完整结束，因此候选没有启动。
- 结果：运行约 15 分钟后停止。报告状态为 `interrupted`，完整完成 `0/2` PR；首个 PR 的六臂未能形成 PR 级 checkpoint，故无可比较的 Precision、Recall、Balanced、Token 汇总或成本结果。
- 停止原因：至少三个模型调用在配置的两次短暂网络重试后仍返回 `fetch failed`。运行期间也有 bciFlash 429 冷却重试；由于首个 PR 尚未完成，部分调用的重试统计未能写入完整 checkpoint。
- 代码指纹：`b995e4338793b02829e890c4b489542e2186c2ae3ee31042fa1eec568ceef322`。Git revision 为 `null`（仓库无可用 commit）。
- 成本单价未配置，不能估算美元成本。
- 结论边界：这是有限样本的基线尝试，不是完整 132 PR development baseline；没有候选结果，也没有选择或冻结配置。遵循停止条件，本轮不自动重试。

后续若要继续，应先查明 bciFlash `fetch failed` 的网络稳定性，再另行制定可复现的新实验方案；本记录对应的运行不自动重试，validation/test 数据不参与诊断或选择。

## Round 1 恢复检查（仍中断）

- 复核时间：2026-11-04（本地客户端时间）。
- 先进行 TCP 检查：`10.101.169.111:18080` 可达，但这不等价于模型服务可用。
- 启动过一个新的 development 恢复 smoke：`dev-recovery-smoke-specialized-20261104`，前 1 个 PR、`specialized` 单臂；因账号级 `max_parallel_requests=3` 响应和网络失败停止，`0/1` PR。
- 随后启动串行恢复 smoke：`dev-recovery-serial-symfony60956-20261104`，development PR `symfony/symfony#60956`、单 `specialized` 臂，环境变量 `AACR_LLM_MAX_CONCURRENT_REQUESTS=1`；前几次调用成功，随后仍出现账号级 HTTP 429，停止并记录为 `0/1` PR。
- 停止后等待约 4 分钟，向同一 bciFlash endpoint 发出两个最小单请求探测；均返回 HTTP `429`、`throttling_error`，没有有效模型响应。结论：本次检查时 bciFlash 仍未恢复，不能启动正式基线或候选。
- 关键诊断：服务端限制是账号级 `max_parallel_requests=3`。项目新增了同一进程同一 endpoint/API key 的共享并发与 429 冷却协调器，并用两个独立 `LLMService` 实例回归验证总并发不超过 3；但 Cordis Loader 的隔离 Context 可能拥有独立模块实例，正式实验仍需把账号级并发作为进程外约束处理，不能仅依赖单实例配置。
- 验证：core 测试 `40/40` 通过，core build 通过；当前没有 benchmark 进程。validation/test 标注未读取。
- 下一步：等待实验室服务恢复后，先用单请求探测确认 HTTP 200，再用新的 run ID、development 小范围基线运行；在确认总账号并发控制后才运行六臂和有限候选。

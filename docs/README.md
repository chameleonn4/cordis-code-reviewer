# 文档索引

下面这些文档描述当前架构和可运行流程，应与代码保持同步：

- [快速开始](GETTING-STARTED.md)：安装、演示和新 Agent 接入。
- [PR 审查 Agent 架构](review-agent-architecture.md)：当前 Agent 分工与评测流程。
- [AACR 评测协议](aacr-experiment-protocol.md)：数据隔离、实验组和复现要求。
- [AACR 数据划分](aacr-evaluation-split.md)：冻结数据集划分说明。
- [Cordis 概念](architecture/cordis-core-concepts.md)：Service、插件生命周期和 Loader 配置。
- [AgentPool 实现](architecture/agent-pool-implementation.md)：并发池的当前约束。

`development-plan.md`、带日期的推进文档、调优日志、组会汇报，以及 `architecture/why-agent.md`
和 `architecture/agent-concurrency-analysis.md` 都是历史或概念记录。它们保留当时的文件路径、
设计草图和实验描述，不代表当前代码状态；当前结构以仓库根目录 README 和
`packages/core/src/plugins/` 为准。

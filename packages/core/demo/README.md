# Cordis 插件演示

这些脚本展示当前 AACR PR 审查主线使用的 Cordis Agent 与服务插件。运行前在仓库根目录 `.env` 配置所选模型的 API Key。演示会调用真实模型，可能产生费用。

```dotenv
BCIFLASH_API_KEY=...
# 若使用 AIXJ，把演示中的 provider 改为 aixj，并配置：
AIXJ_API_KEY=...
```

从仓库根目录运行：

```bash
pnpm demo                 # 加载四个审查 Agent 并审查一个示例文件
pnpm demo:pool            # 用真实模型展示 AgentPool 并发限制
pnpm demo:llm             # 用安全审查 Agent 展示单次模型调用
```

所有业务插件位于 `src/plugins/`：`agents/` 存放审查 Agent，`services/` 存放 Cordis 服务，`dashboard/` 存放评测面板。`how-to-add-agent.md` 介绍新 Agent 的接入方式。

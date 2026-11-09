# AACR-Bench 评测划分

AACR-Bench 按 `githubPrUrl` 进行 PR 级划分，并按项目主语言保持近似比例。一个 PR 可能同时出现在
`positive_samples.json` 和 `negative_samples.json`，这两条记录必须进入同一集合，不能按 JSON 行随机拆分。

## 固定数据范围

原始划分按固定随机种子 `20261103` 将 200 个 PR 分为开发集 140 个、验证集 30 个和最终测试集 30 个。
完成 Git bare cache 后，9 个 PR 的固定 base/head 对象闭包仍不完整，因此从有效清单排除；没有替换样本，也没有把 PR 移到其他 split。

本项目冻结使用以下 191 个 PR，不再扩充数据集：

- 开发集：132 个 PR
- 验证集：30 个 PR
- 最终测试集：29 个 PR

每个有效 split 仍包含 AACR-Bench 的 10 种主语言。排除数量为开发集 8 个、验证集 0 个、测试集 1 个。有效清单的 `cacheSelection` 字段记录筛选规则、原始/保留数量和被排除 PR；完整的原始 200 PR 划分另存为 `benchmark-results/aacr-pr-split-original.json`。

## 本地清单与缓存

`benchmark-results/aacr-pr-split.json` 是评测入口使用的冻结清单，按 split 引用
`benchmark-results/aacr-pr-split-records/{development,validation,test}/` 中的参考文件。
参考文件按 PR 隔离；有效清单不引用被排除 PR 的记录。开发集运行器不读取原始正/负样本 JSON，
也不会打开验证集或最终测试集的参考文件。目录位于 `.gitignore` 下，不提交本地数据和评测结果。

Git 对象缓存使用 `benchmark-results/aacr-code-cache/repositories/` 下的 bare repositories，
按仓库共享对象，并在 `benchmark-results/aacr-code-cache/manifests/` 为每个 split 保存完整性清单。
缓存完整后评测可离线读取 base/head 和 diff；常规运行不会按需联网补对象。旧的
`benchmark-results/repositories/` 是历史缓存位置，不是当前评测入口使用的路径。

`scripts/create-aacr-split.py` 仍用于从原始数据生成 200 PR 的初始划分。不要把它的输出直接写到
当前有效清单路径，否则会覆盖冻结的 132/30/29 清单。`pnpm cache:aacr` 使用当前有效清单检查或补齐缓存；
本项目不再向该清单加入 PR。

开发集用于调试和迭代，验证集用于确定最终配置。代码、Prompt、模型参数和阈值冻结后，测试集只运行一次并用于最终报告。
2026-11-03 进行过一次本地链路验证的 Symfony PR 60956 位于开发集，不会作为最终测试样本。

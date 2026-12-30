# Adaptive Context Mode

**面向 Claude Code 的本地上下文管理插件。** 模型需要读懂一个函数时，优先返回带真实行号的连续源码。它主动要求某个范围时，让指定的行完整通过。插件在本地完成选择，不额外调用模型。

> **Modified by Can1017.** 本项目基于 Mert Koseoglu 的 [Context Mode 2.2.24](https://github.com/mksglu/context-mode/tree/3c6aebe41a73ab8ac1ff52a69508e4b8f3b93ccd) 修改，沿用 [Elastic License 2.0](LICENSE)。这是独立维护的衍生版本。详见[修改说明](docs/CHANGES.md)与[上游引用说明](docs/UPSTREAM-CREDITS.md)。

[查看首批 19 个源码文件改动](https://github.com/Can1017/adaptive-context-mode/commit/3492f06b812242ebe0d74b67d131d379fb7d5286) · [跟读一次 Read](docs/ARCHITECTURE.md) · [试跑示例](examples/readback.mjs)

**[逐题数据与离线复算](results/README.md)** · [缓存感知遮蔽实验](experimental/README.md) · [评测协议和局限](docs/EVALUATION.md)

无需密钥即可运行 `python3 -B examples/verify_results.py`。可复算 20 题双轮用量、不同模型的 Verified 子集结果、历史遮蔽模拟成本与多查询命中率。缓存感知遮蔽属于独立的请求级实验，默认插件不改写对话历史。

| 复核目标 | 直接入口 |
|---|---|
| 插件如何降低固定开销 | [20 题两遍逐会话结果](results/live.csv) · 保留 9 个工具，仅抑制空历史恢复提示，较上游输入 −12.9%、请求 −12.0% |
| 前缀缓存失效何时抵消压缩收益 | [离线回放器](experimental/replay.py) · [1,417 笔单因素复核与 238 笔组合实验](results/README.md#请求级中间件的离线模拟) |
| 多模型评测如何判分 | [四模型分批记录](results/verified.csv) · [Docker 判分与网关对账摘要](results/judging.csv) · [各批次适用范围](results/README.md#插件评测) |
| 源码补读与执行可靠性 | [Read 演示](examples/readback.mjs) · [Python 副作用计数及跨工具补读](tests/phase4-adaptive.test.mjs) · [多查询证据](results/query-pairs.csv) |

## 为什么做这个改动

在同一份脚本驱动的 Bash 调用里，原插件将工具回执从 6,271 B 缩到 449 B，前后两次模型请求的正文合计却从 69,295 B 增至 80,624 B。工具定义、启动提示和后续补读都可能抵消节省。字节数与模型计费 Token 各自单独统计。

评测时使用 Python 驱动 Claude Code，经网关记录请求用量，使用 Docker 独立判分，并用 MLflow 追踪实验。公开仓库提供插件、实验中间件及脱敏数据，完整付费评测环境未随仓库分发。

上游已提供 MCP 本地执行、SQLite FTS5 索引、检索和会话恢复。本项目保留这些能力，围绕以下问题改造了 Claude Code 路径。

| 问题 | 改动 | 如何检查 |
|---|---|---|
| 新会话需要加载哪些工具？ | 按启动配置注册工具。空历史跳过恢复提示，显式恢复保留入口。 | [工具表](src/core/tools/profile.ts) · [真实 stdio 测试](tests/phase5-profile-resume.test.mjs) |
| Python 执行脚本为何会执行两次？ | 将临时脚本从 `code.py` 改为 `_ctx_exec_script.py`，避免 `sys.path[0]` 遮蔽标准库 `code` 模块。 | [执行器](src/core/tools/execute.ts) · [回归用例](tests/phase4-adaptive.test.mjs) |
| 同一个长分块的多查询为何漏召回？ | 按已展示的**连续原文片段**判断是否覆盖，不再仅按块号去重；非空零命中顺序读回在表头追加固定 `(no match)` 提示。 | [检索实现](src/core/tools/search.ts) · [回归用例](tests/search-and-select.test.mjs) |
| 全量放得下时为何还要建临时 FTS5？ | 片段按原序且总字节（含分隔符）不超预算时直接拼接，跳过临时 FTS5 排序，持久索引照旧写入。 | [片段选择](src/core/index/select.ts) · [回归用例](tests/search-and-select.test.mjs) |
| 检索命中多段源码，如何保留正确行号？ | 结合符号与 BM25 选择一段连续原文，校验起始行。中等大小文件缺少定位依据时保留全文。 | [窗口选择](src/core/policy/source-window.ts) · [宿主适配](src/adapters/claude-code.ts) |
| 压缩后是否又把同一文件取了一遍？ | 扩展上游补读反馈，跟踪跨工具重新读取，区分编辑后的复查。 | [Hook 实现](src/core/hooks/dispatch.ts) · [回归用例](tests/phase4-adaptive.test.mjs) |

## 一次真实的工具回执

让 Claude Code 2.1.358 连到本地脚本端点，指定一个 Python 函数名，再整读包含 120 个函数的文件。原生返回了 16,659 B。上游返回 288 B，模型需要继续检索才能看到函数。Adaptive 的 `minimal` 配置返回 6,111 B，包含第 452 行的目标函数。返回的 208 行源码与原文件逐行相符。

同一实验里，首个请求体从上游的 26,121 B 减至 20,416 B，仍大于原生的 17,319 B。[这组数据](docs/EVALUATION.md)验证了工具协议和内容保留，脚本端点没有判断任务是否完成。

## 三分钟试用

需要 Node.js 24.15+、npm 和 Git。完整测试还需要可执行的 Python 3，建议使用 3.10+。以下命令在仓库根目录执行。安装依赖需要 npm 包源。演示使用合成文件和构建后的 Hook，无需 API Key、模型服务或全局安装。

```sh
npm ci
npm test
npm run demo
npm run results
```

[演示](examples/readback.mjs)在独立临时目录生成一个 TypeScript 文件，模拟 Claude Code 发来提示、整文件 Read、范围补读和再次整读。检查 `targetLine` 是否落在 `firstLine` 与 `lastLine` 之间，`exactLines`、`rangePassedThrough`、`repeatPassedThrough` 应为 true。每次运行结束后清理临时项目。它验证 Hook 行为，任务通过率另由独立判分获得。

### 在 Claude Code 中加载本地构建

```sh
npm run build
ACM_TOOL_PROFILE=minimal claude --plugin-dir "$PWD/dist/claude-code"
```

这一步会启动你自己的 Claude Code 会话，模型用量按你的配置计费。保留了上游插件标识 `context-mode`，请避免在同一会话同时启用两个版本。更新时拉取本仓库代码并重新构建。Claude Code 下的 `ctx_upgrade` 只说明本地更新和移除方法，不更改宿主设置。

| `ACM_TOOL_PROFILE` | 注册工具 | 用途 |
|---|---:|---|
| `full`（默认） | 9 | 保留上游工具名，升级和卸载只给出本地操作说明 |
| `coding` | 5 | 四项核心工具加批量执行 |
| `minimal` | 4 | execute、search、index、resume，使用精简描述 |
| `hook-only` | 0 | 保留 Hook 和原生范围读取，不能调用 MCP 检索或恢复工具 |

配置在进程启动时读取，切换需重启。工具列表为空仍可能启动 MCP 进程。Claude Code 的工具延迟加载设置会影响模型实际看到的定义。不要把配置档位数等同于请求内的定义数。上游执行工具会在本机以当前用户权限运行代码，请保留宿主权限设置。

## 已有结果与限制

以下按“明确有改进的公开基准与离线复核”和“未体现稳定优势的端到端留出集”分开记录，完整数据与反例见[评测说明](docs/EVALUATION.md)。

### 明确有改进的结果

- **Context Mode 官方 `live` 20 题 × 2 遍反序（Terra，仅启用空会话恢复抑制，9 工具）**：三组均 **40/40** 全过；相较上游请求减少 **12.0%**（92 → 81）、累计输入 Token 减少 **12.9%**（487,929 → 424,952，**19/20** 题更低）。此前历史开发版 `b42ca5c0`（`minimal` + 智能恢复）相对原生累计输入减少 **12.7%**（大输出测试统计类 **−37.6%**、JSON 查询类 **−26.5%**）。
- **上游公开检索材料（离线工具层复核）**：多查询同块漏召回在上游 `test-output.txt` 24 种查询排列中目标证据可见次数从 **12/24 升至 24/24**；在上游 10 份公开文档的 **338 组双查询配对**中双命中从 **313/338 升至 317/338**（0 退化，总回执 +1.84%），单查询 Recall@5（0.960）/ MRR@10（0.823）保持不变。
- **Python 沙箱执行可靠性（离线工具层复核）**：修复 `code.py` 遮蔽标准库问题后，5 种触发路径与 5 个已配置 `pytest` 虚拟环境（覆盖 4 种 Python/pytest 版本组合）的双重执行由 **5/5 降至 0/5**，[公开版单测](tests/phase4-adaptive.test.mjs)检查标准库导入和副作用计数。历史上游完整测试结果见[评测说明](docs/EVALUATION.md)。

### 开发集与独立留出集（诚实记录）

| 任务集 | 通过数（原生 / 上游 / 候选） | 相对上游累计输入 | 结论 |
|---|---|---:|---|
| 历史开发集 `pytest 16 题`（`b42ca5c0`，Terra） | 15 / 15 / 15 | −32.5% | 相对原生仍 +4.8%，仅作历史开发参考 |
| 独立留出集 Verified 18 题 × 2 遍（Terra，仅空会话恢复抑制） | 第一遍 15 / 16 / 14；第二遍 15 / 15 / 16 | 第一遍 −7.36%，第二遍 +1.04% | 两遍方向不一致，未达预设 −10% 线 |
| 独立留出集 Verified 17 题（Sol，仅空会话恢复抑制） | 14 / 14 / 14 | +18.1%（680 万 → 802 万） | 未体现稳定效率优势，已停止扩测 |

开放式多轮代码修复里，模型自身的探索路径方差和长轨迹“做对不收手”远大于首轮启动开销。累计输入下降不保证费用下降（冷启动重计揭示首轮缓存预热偏差）。详见[结果、反例与统计口径](docs/EVALUATION.md)和[一次工具调用的源码路线](docs/ARCHITECTURE.md)。测试日志提取和请求级历史遮蔽作为[可选研究路径](experimental/README.md)保留，默认关闭。

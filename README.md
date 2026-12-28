# Adaptive Context Mode

**面向 Claude Code 的本地上下文管理插件。** 模型需要读懂一个函数时，优先返回带真实行号的连续源码。它主动要求某个范围时，让指定的行完整通过。插件在本地完成选择，不额外调用模型。

> **Modified by Can1017.** 本项目基于 Mert Koseoglu 的 [Context Mode 2.2.24](https://github.com/mksglu/context-mode/tree/3c6aebe41a73ab8ac1ff52a69508e4b8f3b93ccd) 修改，沿用 [Elastic License 2.0](LICENSE)。这是独立维护的衍生版本。详见[修改说明](docs/CHANGES.md)与[上游引用说明](docs/UPSTREAM-CREDITS.md)。

[查看本项目的 19 个源码文件改动](https://github.com/Can1017/adaptive-context-mode/commit/3492f06b812242ebe0d74b67d131d379fb7d5286) · [跟读一次 Read](docs/ARCHITECTURE.md) · [试跑示例](examples/readback.mjs)

## 为什么做这个改动

在同一份脚本驱动的 Bash 调用里，原插件将工具回执从 6,271 B 缩到 449 B，前后两次模型请求的正文合计却从 69,295 B 增至 80,624 B。工具定义、启动提示和后续补读都可能抵消节省。字节数与模型计费 Token 各自单独统计。

上游已提供 MCP 本地执行、SQLite FTS5 索引、检索和会话恢复。本项目保留这些能力，围绕三个问题改造了 Claude Code 路径。

| 问题 | 改动 | 如何检查 |
|---|---|---|
| 新会话需要加载哪些工具？ | 按启动配置注册工具。空历史跳过恢复提示，显式恢复保留入口。 | [工具表](src/core/tools/profile.ts) · [真实 stdio 测试](tests/phase5-profile-resume.test.mjs) |
| 检索命中多段源码，如何保留正确行号？ | 结合符号与 BM25 选择一段连续原文，校验起始行。中等大小文件缺少定位依据时保留全文。 | [窗口选择](src/core/policy/source-window.ts) · [宿主适配](src/adapters/claude-code.ts) |
| 压缩后是否又把同一文件取了一遍？ | 扩展上游补读反馈，跟踪跨工具重新读取，区分编辑后的复查。 | [Hook 实现](src/core/hooks/dispatch.ts) · [回归用例](tests/phase4-adaptive.test.mjs) |

## 一次真实的工具回执

让 Claude Code 2.1.358 连到本地脚本端点，指定一个 Python 函数名，再整读包含 120 个函数的文件。原生返回了 16,659 B。上游返回 288 B，模型需要继续检索才能看到函数。Adaptive 的 `minimal` 配置返回 6,111 B，包含第 452 行的目标函数。返回的 208 行源码与原文件逐行相符。

同一实验里，首个请求体从上游的 26,121 B 减至 20,416 B，仍大于原生的 17,319 B。[这组数据](docs/EVALUATION.md)验证了工具协议和内容保留，脚本端点没有判断任务是否完成。

## 三分钟试用

需要 Node.js 24.15+、npm 和 Git。以下命令在仓库根目录执行。安装依赖需要 npm 包源。演示使用合成文件和构建后的 Hook，无需 API Key、模型服务或全局安装。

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

下表来自**此前开发版本** `b42ca5c0` 的 Terra 实验，固定 Claude Code 2.1.358，关闭 ToolSearch，使用 `minimal` 和智能恢复提示。数字包含失败尝试和缓存命中的输入。它们说明了历史组合配置的表现，新版本尚无正式留出集成绩。

| 开发任务 | 通过数（原生 / 上游 / Adaptive） | 相对上游累计输入 | 相对原生累计输入 |
|---|---|---:|---:|
| 上游 live 20 题，各两遍 | 40 / 40 / 40 | −22.7% | −12.7% |
| SWE-bench Verified 的 pytest 16 题 | 15 / 15 / 15 | −32.5% | +4.8% |
| FeatureBench Fast 10 题 | 3 / 1 / 2 | −6.5% | +6.4% |

累计输入下降不保证费用下降。FeatureBench 通过数也有差异。详见[结果、反例与统计口径](docs/EVALUATION.md)和[一次工具调用的源码路线](docs/ARCHITECTURE.md)。测试日志提取和请求级历史遮蔽作为[可选研究路径](experimental/README.md)保留，默认关闭。

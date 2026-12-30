# 从结果回到证据

在仓库根目录用 Python 3.10+ 运行 `python3 -B examples/verify_results.py`。只用标准库，无需 npm、API Key 或 Docker。脚本读取下列脱敏数据，检查顺序、样本数、汇总及成本公式。另可用 `npm run results` 查看汇总表。

| 问题 | 数据与检查 |
|---|---|
| 新会话提示抑制减少了多少请求？ | [live.csv](live.csv) 每行一次会话，含任务、遍次、组别、顺序、判分、请求数、累计输入、恢复调用数 |
| 四个模型分别跑了什么？ | [verified.csv](verified.csv) 分批列出公开任务 ID、状态、判分、请求和输入；仅含下文指定批次 |
| 固定遮蔽与按净收益遮蔽有什么区别？ | [masking.csv](masking.csv) 复算组合实验，[masking-only.csv](masking-only.csv) 复算全量单因素实验，[archive-counts.csv](archive-counts.csv) 核对分母 |
| 多查询去重能保住多少证据？ | [query-pairs.csv](query-pairs.csv) 按材料、查询顺序记录两条证据可见性与字节数，双命中 313 → 317 / 338，回执合计 +1.84% |

公开数据支持**离线复算统计量**。原始模型消息、执行环境、评测代理、容器镜像和未公开的标准答案未随仓库分发，无法仅据此重新生成付费轨迹或重新判补丁。插件行为可按[主文档](../README.md)运行测试和演示。研究中间件可在 experimental 目录运行 `python3 -B -m unittest middleware.test_middleware`。

## 插件评测

[详细协议和反例](../docs/EVALUATION.md)中，native 不加载插件，upstream 为固定上游，resume 对应汇总中的 resume_only。后者保留 9 个工具及原说明，只更改空历史提示。以 Claude Code 2.1.358、关闭 ToolSearch 的历史候选测得，不能用当前默认构建直接替代。Terra 的 live 20 题反序两遍，三组各 40/40。相对上游，输入 487,929 → 424,952（−12.91%），请求 92 → 81（−11.96%）。相对原生 403,751，输入仍多 5.25%。此批次独立于下面的历史回放。

各批次选取 SWE-bench Verified 子集，使用本地 Docker 独立判分，未提交官方榜单。不同批次用途、题目、限额及策略不同，不能合并比较模型强弱。

| 批次 | 模型 | 样本与组别 |
|---|---|---|
| repeat1、repeat2 | gpt-6.1-terra | 同一批 18 题两遍，native、upstream、resume |
| paired | gpt-6.2-sol | 17 题完整配对，组别同上；第 18 题未完成三组，按[停止记录](../docs/EVALUATION.md)排除 |
| pilot | Terra、deepseek-v4.1-flash-1214 | 各 4 道 pytest 开发题，native、minimal + smart、仅 Hook 加失败摘要、再加缓存感知遮蔽。DeepSeek 的 5787 / adaptive_a4 为 provider_error，保留记录 |
| diagnostic | 本地 Qwen3-4B（acm-qwen3:4b-2507） | 网关联调复跑 4 道 pytest 题，native、upstream、adaptive |

[judging.csv](judging.csv) 提供 Terra 两遍和 Sol 配对部分的 159 条判分及网关核对摘要。按 model、batch、task、arm 与 verified.csv 关联，核对 2,292 条网关事件和模型请求计数、测试完整性标记、目标和回归测试计数、退出码。网关匹配指实验端与网关事件匹配，不能替代供应商账单。

resolved 表示补丁独立判分通过，passed 还要求会话正常结束。输入包含缓存读取，失败也保留在总数中。请求与输入为各次执行记录，异常会话不保证有完整计费信息。多查询表中的 0 和 1 表示对应目标证据是否出现，两个顺序各算一组。

## 请求级中间件的离线模拟

[Python 实验原型](../experimental/middleware/observation_mask.py)通过请求适配器处理历史工具回执，普通插件未加载。两次实验都使用同一批历史 Terra 请求。把未缓存输入和缓存读取的单价设为 50:1，按实际会话顺序重放，保持模型后续动作不变，不计输出费用。每个会话独立维护遮蔽状态。结果只表示模拟输入成本，不能用于推断真实节费或任务通过率。

### 全量单因素复核

使用[公开回放器](../experimental/replay.py)对 198 个会话的 1,417 笔请求逐轮运行三种遮蔽策略。保留每条轨迹的工具声明和失败回执，关闭额外的失败摘要。基线为相同请求不遮蔽，按每组总成本算变化率。不同模型行为轨迹合并仅用于检验模拟成本。

| 轨迹来源 | 请求数 | 固定保留 4 轮 | 固定保留 6 轮 | 缓存感知保留 4 轮 |
|---|---:|---:|---:|---:|
| live 开发集 | 271 | 0 | 0 | 0 |
| Verified 开发集 | 423 | +0.23% | +0.76% | 0 |
| FeatureBench | 723 | +12.81% | +17.50% | −1.02% |
| 合计 | 1,417 | +6.45% | +8.95% | −0.51% |

三种策略分别触发 47、45、2 次批量遮蔽。两次缓存感知遮蔽集中在 FeatureBench，短会话没有体现收益。每轮使用 [contract.py](../experimental/middleware/contract.py) 检查变换范围。session 只在同一 suite、arm 内编号，turn 从 1 开始。`*_epoch` 标记实际触发。

### 历史组合实验

最初的开发实验统计过 1,417 笔请求，其中 Native 与 Adaptive 共 902 笔进入配置模拟，Upstream 仅计数。遮蔽实验只在 Verified 和 FeatureBench 两套的 Native、Adaptive 轨迹上运行。上面的全量单因素复核补充了缺失的组别，并移除了额外的预处理。

下表限定 **FeatureBench 的 10 个 Adaptive 会话、238 笔 Terra 请求**，为全量数据的一个子集。

| 配置 | 遮蔽批次 | 相对原请求 | 相对保留相同预处理、关闭遮蔽 |
|---|---:|---:|---:|
| original 原请求 | 0 | 0 | — |
| strip 去除 MCP 插件声明 | 0 | −2.56% | — |
| summary 再提取失败回执 | 0 | −2.83% | 0 |
| fixed4 在 summary 上固定遮蔽，保留 4 轮 | 14 | +5.64% | +8.71% |
| fixed6 同上，保留 6 轮 | 15 | +14.62% | +17.96% |
| aware4 在 summary 上按净收益决策，保留 4 轮 | 1 | −4.49% | −1.71% |

W=4 时可直接比较 fixed4、aware4。阈值 16 KiB，单项至少 1,536 B，最小间隔 4 轮。策略估计未来缓存读取节省，减去重建前缀和补读风险，满足安全余量才执行。aware4 仅在 t07 第 15 轮触发一次，不能外推为稳定节费或最优配置。去掉 MCP 声明仍沿用历史工具调用，只用于成本敏感性分析。

[复算脚本](../examples/verify_results.py)使用每轮原输入 prompt、已命中 cached、各配置相对原请求节省的 UTF-8 字节数 `*_bytes` 与发生遮蔽时失效的前缀 Token 估计 `*_lost`。模拟输入为原输入减去按 3.5 B/Token 用 Python round 换算的节省量，下限 100。首轮保留原命中且不超过新输入；其余轮从新输入中扣除原未命中量和失效量，限制在零至原命中量之间。按未命中量 × 50 加命中量求和后比较。公开表提供变换后的字节差与失效量。未公开原始提示和工具输出，外部读者能复算费用，可用合成数据或自备轨迹实际运行策略。

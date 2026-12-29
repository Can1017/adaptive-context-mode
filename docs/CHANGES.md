# 修改与来源

**Modified by Can1017.** 本仓库基于 Mert Koseoglu 的 [mksglu/context-mode](https://github.com/mksglu/context-mode/tree/3c6aebe41a73ab8ac1ff52a69508e4b8f3b93ccd) 2.2.24 修改。上游版权、[Elastic License 2.0](../LICENSE) 和[原有技能引用说明](UPSTREAM-CREDITS.md)随源码保留。本项目独立维护，不代表上游团队。

## 贡献边界

| 范围 | 内容 |
|---|---|
| 上游提供 | MCP 工具实现、SQLite 存储与 FTS5 检索、BM25 排序、会话日志和恢复、宿主适配及已有补读反馈 |
| 本项目修改 | 工具集合与精简说明、Claude Code 恢复提示、源码体积策略、连续窗口与起始行验证、跨工具补读观测、Python 执行脚本命名冲突修复、多查询连续原文覆盖去重与零命中 `(no match)` 提示、有序全量片段跳过临时 FTS5 |
| 实验分支 | 测试日志提取需要显式选择。独立 Python 中间件仅作研究，常规安装不加载 |
| 公开版打包 | 保留插件标识，使用独立仓库元数据和本地构建。只把 Claude Code 所需的入口和 Hook 文件装入 `dist/claude-code`，不分发上游发布流程或预编译发行物 |

## 如何核对代码归属

第一个提交只导入[上游源码、许可和引用说明](https://github.com/Can1017/adaptive-context-mode/commit/062206630191219f13e9f3547b0cdc53e338e8d5)，另附衍生说明。其 `src` 目录与上游固定提交具有相同的 Git 树对象。第二个提交展示[本项目对 19 个源码文件的修改](https://github.com/Can1017/adaptive-context-mode/commit/3492f06b812242ebe0d74b67d131d379fb7d5286)。打包、测试、示例和实验材料另行提交。这样可以直接检查代码差异。

## 来源标识

下列哈希用于区分历史证据与本次源码快照。公开仓库使用精简历史，开发提交不一定能在此检出。

- `3c6aebe41a73ab8ac1ff52a69508e4b8f3b93ccd` 为上游固定基线。
- `b42ca5c0` 为工具集合与恢复提示的历史开发对照。
- `e580fb25` 为 Hook-only 和中间件的开发试跑版本。
- `8e1f2cd3` 为范围收敛后的中间版本，关闭默认测试摘要，保留未配置安装的九个工具，补齐无锚点处理与连续行测试。
- `1e138325` 为公开版初始快照对应的开发提交，修复大段代码内的唯一命中词丢失、Hook-only 会话恢复误改标识符和本地升级指引。
- 本次追加合入两项经独立复核的修订补丁（源自固定上游 `3c6aebe4`）：
  - `src/core/tools/search.ts`（复核建议补丁 `2c66ff38`）：多查询同块去重改为**连续原文子串覆盖**（保留顺序、缩进与行间归属关系），非空零命中顺序读回在表头追加固定 `(no match)` 提示（保留上游原有 50% `lost-bet` 反馈语义）。
  - `src/core/index/select.ts`（`complete-selection` 补丁）：片段按原序且总字节（含分隔符）不超预算时直接拼接，跳过临时 FTS5 排序，持久索引照旧写入。
  - `src/core/tools/execute.ts` 已包含 `SCRIPT_NAME_BY_LANG = { python: "_ctx_exec_script" }`，避免临时脚本 `code.py` 遮蔽 Python 标准库 `code`。
- 开发仓 `feat/core-plugin` 已同步至 `1612bbaf`，与本仓当前源码树一致：`git rev-parse HEAD:src` = `b11eaa4799a5302050ec551885ea9302fac326a7`。

源码中的其他宿主适配器来自上游。本仓库只对 Claude Code 的本地加载方式给出验证说明。请不要把上游的下载量、多宿主支持或性能数据视作本项目的成果。

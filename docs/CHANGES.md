# 修改与来源

**Modified by Can1017.** 本仓库基于 Mert Koseoglu 的 [mksglu/context-mode](https://github.com/mksglu/context-mode/tree/3c6aebe41a73ab8ac1ff52a69508e4b8f3b93ccd) 2.2.24 修改。上游版权、[Elastic License 2.0](../LICENSE) 和[原有技能引用说明](UPSTREAM-CREDITS.md)随源码保留。本项目独立维护，不代表上游团队。

## 贡献边界

| 范围 | 内容 |
|---|---|
| 上游提供 | MCP 工具实现、SQLite 存储与 FTS5 检索、BM25 排序、会话日志和恢复、宿主适配及已有补读反馈 |
| 本项目修改 | 工具集合与精简说明、Claude Code 恢复提示、源码体积策略、连续窗口与起始行验证、跨工具补读观测、Python 执行脚本命名冲突修复 |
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
- `1e138325` 为公开版对应的开发提交，修复大段代码内的唯一命中词丢失、Hook-only 会话恢复误改标识符和本地升级指引。可通过 `git rev-parse HEAD:src` 核对本次快照的源码树 `0972b9d753b739b586990df7e5a5dec9d5ab9be7`。

源码中的其他宿主适配器来自上游。本仓库只对 Claude Code 的本地加载方式给出验证说明。请不要把上游的下载量、多宿主支持或性能数据视作本项目的成果。

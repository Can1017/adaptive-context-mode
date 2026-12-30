# 可选实验与适用边界

这两项实验沿用已归档的实现。普通 Claude Code 插件不需要 Python 或额外的模型调用。正式候选禁用两项实验。

## 测试日志

只有显式设置 `ACM_POLICY_MODE=experimental_testlog` 时，插件才尝试用规则提取失败用例、异常与位置。默认的 `adaptive` 模式沿用通用输出处理。若使用 `hook-only`，动态测试输出还需有可靠的落盘文件，否则原样传递。

**为什么关闭**　同一条 pytest 命令既可以排查失败，也可以找出最慢的通过用例。失败摘要可能漏掉后者。另一个反例是备份程序，成功和错误行混排时也可能被识别为测试日志。识别了格式无法推出调用目的。

## 请求级中间件

[逐轮脱敏数据与复算方法](../results/README.md)提供原请求与相同预处理两种对照。下文开发试跑和固定轨迹模拟分开统计。

Python 原型需要显式接入请求适配器。它能在失败 Bash 回执首次发出时提取信息，也能批量替换较早的工具回执。成本模型估算保留旧观测的费用、前缀重建代价和补读成本。旧日志的体积与时间无法证明其失效，新一次测试也可能覆盖完全不同的文件。宿主已经截断的内容无法靠存储回执恢复。

开发试跑中，两次批量遮蔽集中在一个未通过的长任务。该次试跑的累计输入降幅不能说明同等任务质量下的节省。其他测试组也曾达到请求上限。这个方向仅保留作对照和复盘。

Python 原型自带离线单测。在含有 `middleware` 包的目录执行以下命令。

```sh
python3 -B -m unittest middleware.test_middleware test_replay
```

请使用合成样本和隔离临时目录。实验不应持久化真实用户的完整会话，也不应将原始回执发布到仓库。

### 用独立回放器运行遮蔽策略

在仓库根目录用 Python 3.10+ 运行。脚本仅对本地消息对象做变换，不访问模型服务，不执行消息中的命令。

```sh
python3 -B experimental/replay.py
python3 -B examples/verify_results.py
```

第一条生成 14 笔合成请求，在同一轨迹上分别执行固定保留 4 轮、固定保留 6 轮和按净收益保留 4 轮的策略。输出每轮节省字节、是否触发新批次、估算失效的前缀 Token 数。第二条使用[公开的逐轮数据](../results/README.md)复算历史实验成本。

若有自己的本地轨迹，可运行 `python3 -B experimental/replay.py session.jsonl`。一个文件仅放一个会话，按时间顺序逐行提供完整的 Anthropic Messages 格式请求与对应的输入 Token 和缓存读数。prompt_tokens 包含 cached_tokens。示例首行如下。

```json
{"client":{"model":"demo","messages":[{"role":"user","content":"Inspect the file"}]},"prompt_tokens":210,"cached_tokens":0}
```

后续行应带完整历史，包括成对的 tool_use 和 tool_result。每次单独启动脚本都会重置策略状态。不要提交真实会话文件或身份凭据。

# dsh-dynamic-subagent-model

独立 DSH 插件，为主会话提供按调用选择子 Agent 模型的工具：

- `subagent_model`：spawn，新上下文；默认后台 continuable。
- `subagent_fork_model`：fork，继承父会话已完成轮次；默认前台 one-shot。

每次调用都必须提供：

```json
{
  "description": "审查渲染",
  "prompt": "审查 v027 正面渲染并输出问题清单",
  "provider": "shiel",
  "model": "gemini-3.7-flash-high",
  "max_tokens": 8192
}
```

`provider` 和 `model` 会直接组成本次 child 的 `agentOptions`，不会读取或修改父会话模型。已创建的 continuable child 后续仍使用创建时的模型。

## 安装

把本目录作为 DSH profile bundle 加载。插件依赖 DSH 已提供的 `ctx.subagents`、`defineTool` 和 `settleRun`，不修改 Harness 核心。

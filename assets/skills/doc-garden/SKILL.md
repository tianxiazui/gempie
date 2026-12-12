---
name: doc-garden
disable-model-invocation: true
description: 仅当用户显式调用 /doc-garden 时激活，禁止在普通对话中自动触发。巡检本地 Harness 运行态、全局指令、记忆与陈旧日志。
---

# 文档与状态巡检

优先执行 `node ~/.gempie/scripts/handoff.mjs doctor`，以确定性结果检查活动 Plan、孤立状态与归档门禁。

随后检查 `runtime/LESSONS-GLOBAL.md` 与 magpie-memory 的重复或过期条目，确认 `assets/instructions/global-instructions.md` 不超过 60 行，并列出 `runtime/logs/` 中超过 7 天且已归档任务的日志与临时 spec。

只清理已确认的失效索引、孤立状态和陈旧临时文件。保留 telemetry、近期验证证据、裁判报告与用户资产。

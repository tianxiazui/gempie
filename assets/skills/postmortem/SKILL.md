---
name: postmortem
disable-model-invocation: true
description: >-
  Explicit invocation only (/postmortem). Do not auto-trigger in ordinary conversations. Post-failure rework review for missing guardrails/hooks/tests and LESSONS-GLOBAL recording.
---

# 进化复盘（`postmortem`）

针对当前任务的阻塞、熔断、验收打回或人工返工执行根因复盘，将一次性踩坑固化为可复用防线：

1. **定位防线缺口**：强制回答「本地 Harness 或目标项目缺失了哪一条静态拦截、边界测试或规范，才导致本次失败？」。
2. **补考题 / 固防线**：
   - 在目标项目或 `verify.ps1` 中补一条可复现该问题的回归测试；
   - 若属通用环境/操作坑点，加固开发目录 `assets/hooks/` 或脚本逻辑后重新运行 `deploy.ps1` 与 `verify.ps1`。
3. **双层记忆沉淀**：
   - 将结构化记录（现象、报错指纹、根因、防范规则）追加至 `~/.gempie/runtime/LESSONS-GLOBAL.md`；
   - 通过 `magpie-memory` MCP 的 `memory_save` 写入跨端共享记忆，让反重力与 Codex 后续会话自动规避。

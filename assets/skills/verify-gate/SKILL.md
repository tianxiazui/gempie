---
name: verify-gate
disable-model-invocation: true
description: >-
  Explicit invocation only (/verify-gate or explicit harness pipeline). Do not auto-trigger in ordinary conversations. Deterministic verification gate running Typecheck/Lint/Test and Build with full exit codes.
---

# 确定性门禁技能（Verify Gate）

在宣称任何编码任务完成或提请裁判子代理打分前，必须完成确定性验证并保留可复现证据。

## 执行环境要求

运行任何校验命令前，确保注入非交互环境变量，防止分页器或颜色控制符阻塞输出：
- `CI=true`
- `NO_COLOR=1`
- `PAGER=cat`

## 默认验证阶段（只读并发 → 串行构建）

1. **类型与语法检查（Typecheck / Syntax）**：例如 `tsc --noEmit`、`mypy`、`pyright`、`node --check`。
2. **代码规范检查（Linter）**：例如 `eslint`、`ruff check`、`golangci-lint`。
3. **针对性单元测试（Targeted Tests）**：运行受当前 Plan Scope 影响的测试集与回归测试。
4. **构建与产物验证（Build / verify）**：只读检查全部通过后串行执行构建或 `verify` 脚本（前端任务需额外提供渲染截图与零 Console Error）。

## 一键探测脚本（跨平台 Node.js）

对于 Node/TS、Python、Go 或 Rust 项目，统一使用跨平台执行器 `run-verify.mjs`（默认并发执行只读的 `Typecheck ∥ Lint ∥ Test`，全过后再串行 `Build` / `verify`，并输出结构化 JSON 与日志文件）：

```powershell
node "$env:USERPROFILE\.gempie\scripts\run-verify.mjs" --task "<task_id>"
```
（支持 `--serial` 强制全串行、`--full` 强制忽略增量收窄跑全量、`--dry-run` 预览计划；Bash 下使用 `"$HOME/.gempie/scripts/run-verify.mjs"`）

执行器为每个阶段记录阶段名、实际命令和耗时，例如 `--- [Test] npm run test (0ms) ---`。子进程输出的每行加两个空格缩进，实际退出码以顶格的 `ExitCode: n` 单独记录。

独立目录可用 `--dir <workspace> --log <file>`。交接任务使用 `--task`，验证器会将受验文件集合与内容摘要写入本轮日志首行。非标准项目应在 `.gempie-verify.json` 中声明实际命令，或在执行前读取 `handoff inspect` 的 `workspace_revision`，以 `Workspace-SHA256: <摘要>` 写入日志首行。直接执行项目校验命令时，每个阶段都要记录 `--- [阶段] 实际命令 ---`，阶段名和实际执行的命令均须非空。日志正文的每行加两个空格缩进，并以顶格的 `ExitCode: n` 原样记录该命令的实际退出码。项目的实际执行命令负责通过退出码报告校验失败。不得把失败记为通过，也不得用无名阶段的 `ExitCode: 0` 充抵。

## 强制交付格式

必须在最终报告或交付给裁判的证据里原样贴出以下表格（严禁编造或省略失败项）：

| 检查阶段 | 实际执行命令 | 退出码 | 关键结果摘要 |
| --- | --- | --- | --- |
| Typecheck | `<command>` | `0` | `<摘要>` |
| Lint | `<command>` | `0` | `<摘要>` |
| Test | `<command>` | `0` | `<通过用例数/范围>` |
| Build | `<command>` | `0` | `<产物状态>` |

> 任意环节退出码非 `0` 时禁止宣称完成；若连续 2 轮出现相同报错指纹，必须立即停手触发熔断并交由人工裁决。

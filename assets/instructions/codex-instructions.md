# Codex 本机执行约定

- 所有命令使用 `CI=true`、`NO_COLOR=1`、`PAGER=cat`。
- 思考强度有效档位为 `medium`、`high`、`xhigh`、`max`、`ultra`。`gpt-6-luna`、`6luna` 和 `luna` 一律强制使用 `max`。

仅当任务经由 `codex-worker.mjs` 派发或用户显式调用 `/harness-auto` 时，才启用 Harness 流水线和以下约定。日常直接交互对话不自动触发。

- 使用 `$CODEX_THREAD_ID` 桥接会话。微切片按批并发使用 `fast-coder` 和 `auto-fixer`，一级快审使用 `contract-checker`。Worker 内不得重调 `handoff.mjs` 或裁判组。
- 派发前按固定格式播报 `[调度] 角色: <中文角色> | 模型: <model> | 思考强度: <effort> | 速率档位: <tier>`。角色可用高速编码、原地自愈、契约快审、后端开发、前端开发、只读探查、后端评审、前端评审、视觉评审或架构规划。
- 用户要求快速开发、极速、快一点、赶进度或 turbo 时使用 `--turbo`。
- 交付时附 `codex-worker.mjs stats` 看板。无 Codex 调用时注明「无 Codex 用量」。

# Codex 本机执行约定

- 所有命令使用 `CI=true`、`NO_COLOR=1`、`PAGER=cat`。
- 思考强度有效档位为 `medium`、`high`、`xhigh`、`max`、`ultra`。`gpt-6-luna`、`6luna` 和 `luna` 一律强制使用 `max`。

仅当任务经由 `codex-worker.mjs` 派发或用户显式调用 `/harness-auto` 时，才启用 Harness 流水线和以下约定。日常直接交互对话不自动触发。

- 使用 `$CODEX_THREAD_ID` 桥接会话。微切片与原地自愈使用 `fast-coder`，重逻辑开发使用 `dev-worker`，只读探查使用 `file-searcher`，统一代码与契约裁判使用 `code-reviewer`。Worker 内不得重调 `handoff.mjs` 或裁判组。
- Gemini 负责一级粗拆，输出模块边界、依赖关系、风险和候选文件；高风险或假设驱动需求须在粗拆头部给出实测基线与唯一裁决（`Verdict: adopt | adapt | reject | ask`）。Codex 负责读取粗拆结果并完成二级微切片、DAG 细化、施工、验证和评审：不得在 `reject`/`ask` 方向上继续施工，若为 `adapt` 须按修正后的边界切片。没有 Gemini 粗拆文件时，Codex 可以依据已有 Plan 和明确 Scope 继续执行，但必须在回报中说明粗拆输入缺失。
- Codex 技能运行期间通过 Gemini `PreInvocation` Hook 分发实时回报。回报正文固定使用“进展、结果与原因、处理结果”三段，其中结果和原因合并描述。回报失败不得阻塞 Codex 执行，也不得创建额外任务单。
- 派发前按固定格式播报 `[调度] 角色: <中文角色> | 模型: <model> | 思考强度: <effort> | 速率档位: <tier>`。角色可用只读探查、高速编码、深度开发或代码评审。
- 用户要求快速开发、极速、快一点、赶进度或 turbo 时使用 `--turbo`。
- 交付时附 `codex-worker.mjs stats` 看板。无 Codex 调用时注明「无 Codex 用量」。

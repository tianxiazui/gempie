# Harness 参数参考

本参考仅随用户显式调用 `/harness-auto` 启用。

## 10 代理高速矩阵（Magpie 预设）

| 角色 | 名称 | 默认模型 | 定位 |
|---|---|---|---|
| 探查 | `file-searcher` | `auto/gpt-6.1-terra` | 只读符号与行号锚点定位 |
| 规划 | `system-architect` | `auto/gpt-6.3-astra` | 跨模块一级契约架构划分 |
| 极速施工 | `fast-coder` | `auto/gpt-6.3-astra` (`codex-worker` 默认 `medium`) | 推荐单切片 1 个主文件（至多 `2` 个文件）、净改 `30–120` 行（上限 `150` 行）、Spec `≤3KB` 的原子微切片；优先 `nodes` + 精确 `deps` |
| 原地自愈 | `auto-fixer` | `auto/gpt-6.3-astra` (`codex-worker` 默认 `medium`) | 门禁/单测/扣分项秒级最小补丁 |
| 深度施工 | `backend-dev` / `frontend-dev` | `auto/gpt-6.3-astra` | L2 复杂核心算法与重度状态重构 |
| 快审裁判 | `contract-checker` | `auto/gpt-6.2-sol` | L1 Diff-Only 只读异构快审 |
| 代码评审 | `backend-code-reviewer` / `frontend-code-reviewer` | `auto/gpt-6.2-sol` | L2 按范围选择，混合范围由两个角色分别评审 |
| 视觉评审 | `frontend-visual-reviewer` | `auto/gpt-6.3-astra` | 单独检查运行界面 |

## 流水线与常用命令

- **仓库符号索引**：`handoff.mjs repomap --dir <path> [--out <file>] [--json]`
- **Diff-Only 审查包**：`handoff.mjs review-pack --task <id> [--json]`
- **一键流水线总线**：`codex-worker.mjs pipeline --task <id> [--dag <dag.json>] [--tier L0|L1|L2] [--judge-tier skip|fast|full] [--max-fix-rounds 2] [--max-concurrent <n>] [--allow-coarse-slice] [--auto-archive]`
  - `L0`：跳过施工与裁判，直走 `precheck` + `run-verify`。
  - `L1`：Batch 并发 `fast-coder` -> 增量校验 -> 失败自动 `auto-fixer`（连续 2 轮同指纹熔断）-> `contract-checker` 快审。
  - `L2`：重型开发与全量异构四维审查。
- **传统独立入口**：`research` / `parallel [--max-concurrent <n>] [--allow-coarse-slice]` / `threads` / `queue` / `gate --auto-judge-spec --auto-archive` / `rework --task <id>` / `stats`。
- **切片机械护栏**：`pipeline` 与 `parallel` 默认检查切片粒度；超出约定上限会以 `SLICE_TOO_COARSE` 阻止派发。仅在确认必须保留较粗切片时显式传入 `--allow-coarse-slice` 放行；用 `--max-concurrent <n>` 限定批内并发路数。

## 并发与环境变量配置

- **Magpie / Codex 环境变量**：支持在 `~/.codex/config.toml` 的 `[shell_environment_policy.set]` 或系统环境变量中配置：
  - `GEMPIE_MAX_CONCURRENT`：默认并发上限 `10`（允许范围 `1..150`），优先级：`--max-concurrent` > 进程环境变量 > `config.toml` > 默认 `10`。未显式传入 `--max-concurrent` 时，批次内有 3 个 Luna 节点时最多并发 2 路，有 4 个及以上 Luna 节点时最多并发 3 路。
  - `GEMPIE_CHANNEL`：`auto`（默认：只读节点及 Concrete Scope `≤ 2` 文件且总大小 `≤ 48 KiB` 的轻量写节点直连 `http` 通道，自动注入 Scope 文件原文与只读探查工具；超限、通配符或重型节点走 `app-server` / `exec` 通道）、`http`、`app-server`、`exec`。
  - `GEMPIE_GATEWAY_URL`：默认自动读取 `~/.config/magpie/gateway.json`（回退 `http://127.0.0.1:3425`）。

## 思考强度、速度与超时

- 非 Luna 模型的思考强度最低为 `medium`。`--reasoning-effort inherit` 读取 `config.toml` 顶层 `model_reasoning_effort`，`--subagent-effort inherit` 读取 `agents.default_subagent_reasoning_effort`。有效档位为 `medium`、`high`、`xhigh`、`max`、`ultra`，缺失或无效时回退到 `medium`。Luna 模型及其启用的子代理锁定 `max`。
- Magpie 同步的子代理 `.toml` 仅绑定模型。经 `codex-worker.mjs` 派发时，非 Luna 编码和探查默认 `medium`，规划和裁判默认 `high`（`--fast` 降为 `medium`）。原生 `spawn_agent` 直接调用继承 `config.toml` 的 `agents.default_subagent_reasoning_effort`。
- 仅 Luna 系列默认使用 `priority`。非 Luna 未指定 `--service-tier` 时沿用 `config.toml` 的默认速率档位。
- 用户明确要求快速开发、极速、快一点、赶进度或 turbo 时，使用 `--turbo` 启用 `priority`、`parallel` 热会话、`gate --fast --only-failed-dimensions` 和收紧后的看门狗（默认总超时 900s、静默 120s、TTFT 60s）。Luna 仍锁定 `max`，非 Luna 仍以 `medium` 为下限。
- 归档必须具备真实退出码 0 `verify_log`、合格 `*-judge.md` 与 `zero_git_clean`。

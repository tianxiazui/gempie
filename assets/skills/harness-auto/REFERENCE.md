# Harness 参数参考

本参考仅随用户显式调用 `/harness-auto` 启用。

## 4 代理高速矩阵（Magpie 预设）

| 角色 | 名称 | 默认模型 | 定位 |
|---|---|---|---|
| 探查 | `file-searcher` | `auto/gpt-6.3-astra` | 只读符号与行号锚点定位 |
| 极速施工与自愈 | `fast-coder` | `auto/gpt-6.3-astra` (`codex-worker` 默认 `medium`) | 推荐单切片 1 个主文件（至多 `2` 个文件）、净改 `30–120` 行（上限 `150` 行）、Spec `≤3KB` 的原子微切片，以及门禁/单测/裁判扣分原地微修；优先 `nodes` + 精确 `deps` |
| 深度施工 | `dev-worker` | `auto/gpt-6.3-astra` | L2 跨文件核心业务逻辑、前后端实现与重度状态重构（推荐单节点 Scope `≤4` 个文件、Spec `≤8KB`） |
| 代码评审 | `code-reviewer` | `auto/gpt-6.3-astra` | 唯一只读代码与契约裁判；L1（`--fast`）Diff-Only 快审（`medium`），L2 深度前后端质量与安全审查（`high`） |

## 流水线与常用命令

- **仓库符号索引**：`handoff.mjs repomap --dir <path> [--out <file>] [--json]`
- **Diff-Only 审查包**：`handoff.mjs review-pack --task <id> [--json]`
- **一键流水线总线**：`codex-worker.mjs pipeline --task <id> [--dag <dag.json>] [--tier L0|L1|L2] [--judge-tier skip|fast|full] [--max-fix-rounds 2] [--max-concurrent <n>] [--allow-coarse-slice] [--full] [--auto-archive]`
  - `L0`：跳过施工与裁判，直走 `precheck` + `run-verify`。
  - `L1`：Batch 并发 `fast-coder` -> 增量校验 -> 失败自动 `fast-coder` 原地自愈（连续 2 轮同指纹熔断）-> `code-reviewer`（`--fast`）快审。
  - `L2`：重型开发与全量四维审查。
- **传统独立入口**：`research` / `parallel [--max-concurrent <n>] [--allow-coarse-slice]` / `threads` / `queue` / `gate --auto-judge-spec --auto-archive` / `rework --task <id>` / `stats`。
- **切片机械护栏**：`pipeline` 与 `parallel` 默认检查切片粒度；超出约定上限会以 `SLICE_TOO_COARSE` 阻止派发。仅在确认必须保留较粗切片时显式传入 `--allow-coarse-slice` 放行；用 `--max-concurrent <n>` 限定批内并发路数。

## 并发与环境变量配置

- **Magpie / Codex 环境变量**：支持在 `~/.codex/config.toml` 的 `[shell_environment_policy.set]` 或系统环境变量中配置：
  - `GEMPIE_MAX_CONCURRENT`：默认并发上限 `10`（允许范围 `1..150`），优先级：`--max-concurrent` > 进程环境变量 > `config.toml` > 默认 `10`。未显式传入 `--max-concurrent` 时，批次内有 3 个 Luna 节点时最多并发 2 路，有 4 个及以上 Luna 节点时最多并发 3 路。
  - `GEMPIE_CHANNEL`：`auto`（默认：全部原生直连常驻 `codex app-server` 守护进程池，握手注入 Magpie 原生客户端标识，不可用时降级 `codex exec`）、`app-server`、`exec`。
  - 注：小范围精确读写切片（Scope `≤ 2` 文件且 `≤ 48 KiB`）会在派发 Prompt 中自动内联 `<scope_files>` 原文；单文件超预算但含 Spec 行号/符号锚点（且 `≤ 1 MiB`）时自动按锚点截取前后各 `120` 行窗口注入，减少 `codex.exe` 内部重复读取文件的 Shell 调用。

## 思考强度、速度与超时

- 非 Luna 模型的思考强度最低为 `medium`。`--reasoning-effort inherit` 读取 `config.toml` 顶层 `model_reasoning_effort`，`--subagent-effort inherit` 读取 `agents.default_subagent_reasoning_effort`。有效档位为 `medium`、`high`、`xhigh`、`max`、`ultra`，缺失或无效时回退到 `medium`。Luna 模型及其启用的子代理锁定 `max`。
- Magpie 同步的子代理 `.toml` 仅绑定模型。经 `codex-worker.mjs` 派发时，非 Luna 编码和探查默认 `medium`，裁判默认 `high`（`--fast` 降为 `medium`）。原生 `spawn_agent` 直接调用继承 `config.toml` 的 `agents.default_subagent_reasoning_effort`。
- 仅 Luna 系列默认使用 `priority`。非 Luna 未指定 `--service-tier` 时沿用 `config.toml` 的默认速率档位。
- 用户明确要求快速开发、极速、快一点、赶进度或 turbo 时，使用 `--turbo` 启用 `priority`、`parallel` 热会话、`gate --fast --only-failed-dimensions` 和收紧后的看门狗（未传 `--timeout` 时按角色分级超时：`file-searcher` 与 `--fast` 模式 `code-reviewer` 为 `240s`，`fast-coder` 为 `360s`，`dev-worker` 与 L2 `code-reviewer` 为 `600s`；默认静默 `120s` / `75s`、TTFT `60s` / `45s`）。Luna 仍锁定 `max`，非 Luna 仍以 `medium` 为下限。
- 归档必须具备真实退出码 0 `verify_log`、合格 `*-judge.md` 与 `zero_git_clean`。

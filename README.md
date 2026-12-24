# Gempie — 基于 Magpie、Antigravity 与 Codex 的本地多智能体 AI 编程框架

<div align="center">

### 守护全世界最好的Gemini猫猫

<img src="./docs/gemini-cat.jpg" alt="守护全世界最好的Gemini猫猫" width="260" />

</div>

Gempie 是一套运行于本机用户目录与 `Magpie` 控制面的多智能体 AI 编程编排框架，采用「开发仓库 + 本机操控目录」双层分离架构。它将全局指令、机械护栏、原生 Codex 并发编排、确定性验证门禁、独立上下文代码裁判与跨端记忆沉淀集中托管于 `%USERPROFILE%\.gempie`，不向业务代码仓库写入计划、日志或临时文件（Zero-Git 侵入）。

---

## 核心能力

- **原生 Codex 执行通道与桌面隔离**：统一通过原生 `codex.exe` 执行（默认常驻 WebSocket `app-server` 守护池并启用 `ephemeral: true`，不写入桌面端会话列表；不可用时自动降级 `codex exec`）。运行时从 `client-shapes.json` 解析原生客户端标识，并向 `codex.exe` 传递类型安全的 Slim 配置覆盖参数。
- **单次显式授权与机械护栏**：仅在当前用户消息开头显式调用 `/harness-auto`、`/postmortem` 或 `/doc-garden` 时生效。Antigravity 原生 `PreToolUse` 钩子逐次校验 `conversationId` 与 `lastUserInput`；普通追问、历史技能记录与压缩摘要不续授权。
- **高并发 DAG 编排与上下文预取**：通过 `GEMPIE_MAX_CONCURRENT` 与 AIMD 限流调度并发节点。写切片不超过 2 个文件 / 48 KiB 时内联 `<scope_files>` 原文；48 KiB 至 1 MiB 的文本文件在存在 Spec 锚点时自动提取上下文窗口摘录（`status="excerpt"`）。支持流式 SHA-256 Scope 快照兜底，并行节点超时且已落盘变更时保留现场并返回定向收尾提示。
- **确定性验证门禁与终审前置预检**：内置 `run-verify.mjs`（支持增量收窄、`--full` 全量验证与 Windows 前导环境变量解析）及 `pre-judge-check.mjs`（Go `gofmt`/`go vet`、TypeScript `tsc --noEmit` 与红线预检）。派发裁判前统一校验 Scope、验证证据、工作区版本及 `Attempt-ID`，提前拦截越界、缺失或过期证据。
- **Codex → Antigravity 实时回报桥**：通过 `harness-report.mjs` 与 `codex-report-inbox.js` 将 Codex 阶段进展以三段式消息（进展、结果与原因、处理结果）写入共享事件流，经 Gemini `PreInvocation` Hook（`metadata.user_markdown`）内联呈现在当前显式技能会话中。
- **一键部署、自检与冲突安全还原**：支持 `rg` (ripgrep) 自动检测与分级安装、基于内容哈希的增量同步、退役资产自动清理，以及基于初始快照摘要与 `config.lock` 的冲突检测与原子还原。

---

## 快速开始

### 环境要求

- **操作系统**：Windows（兼容 PowerShell 5.1；JSON 解析、配置合并与快照校验均由 Node.js UTF-8 处理）
- **Node.js**：`>= 18.19.0`
- **依赖工具**：`Magpie`、`Antigravity` 与原生 `Codex` CLI（`codex.exe`）

### 部署与自检

将 `Gempie` 仓库放置于任意本地路径（如 `F:\Gempie`），在 PowerShell 中执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy.ps1
powershell -ExecutionPolicy Bypass -File .\verify.ps1
```

`deploy.ps1` 会完成以下操作：

1. 将受管脚本、Hook 与运行目录同步至 `%USERPROFILE%\.gempie`（内容无变更时自动跳过冗余 `magpie library sync`）。
2. 将 3 个技能、4 个子代理模板及 `harness-codex-report` 回报 Hook 写入对应控制面（`codex-report-inbox.js` 直接维护于 `~/.gemini/config/hooks.json` 的 `PreInvocation` 字段）。
3. 按 `PATH` → `%USERPROFILE%\.gempie\bin` → 本机 IDE 内置 `rg.exe` → npm `@vscode/ripgrep` → GitHub 官方 Release 的顺序检测并按需安装 `rg`；全部失败时告警降级并继续部署。
4. 自动清理退役技能（`verify-gate`、`rubric-judge`）、8 个退役子代理、操控目录退役脚本及 `~/.claude` 下的旧版受管残留，保留用户自定义配置、Hook 与技能。

`verify.ps1` 执行全量环境核验并运行 `tests/` 下的全部 12 个自动化测试套件。所有检查通过且退出码为 `0` 表示部署可用。

### 启动开发任务

在 Antigravity 会话开头显式输入斜杠命令：

```text
请用 /harness-auto 目录：D:\your\project 需求：<具体需求描述>
```

---

## 工作流与门禁机制

```mermaid
flowchart LR
    A["Antigravity 一级粗拆"] --> B["file-searcher / repomap<br/>定位锚点"]
    B --> C["handoff.mjs init<br/>建立 Zero-Git 基线"]
    C --> D["二次微切片 DAG"]
    D --> E["codex-worker.mjs pipeline<br/>并发施工 / 自愈"]
    E --> F["run-verify.mjs &amp;<br/>pre-judge-check.mjs"]
    F --> G["code-reviewer<br/>独立上下文四维裁判"]
    G -->|PASS 且 ≥4/5| H["handoff.mjs archive<br/>归档"]
    G -->|IMPL_FIX| E
    E -.->|"codex-events.jsonl<br/>(PreInvocation)"| A
```

### 执行闭环

1. **一级粗拆与基线建立**：Antigravity 划定边界，通过 `handoff.mjs repomap` 或 `file-searcher` 定位目标文件与符号行号锚点，运行 `handoff.mjs init` 生成 Zero-Git 基线快照（默认忽略 `.tools`、`.gocache`、`.gomodcache` 等目录）。
2. **二次微切片 DAG 拆解**：按互斥文件边界生成 `dag.json` 并执行预算护栏：
   - `fast-coder`：最多 2 个文件 / 3 KiB（优选单文件，净改 `≤ 150` 行）
   - `dev-worker`：最多 4 个文件 / 8 KiB
   - 超限触发 `SLICE_TOO_COARSE` 与 `slice_warnings`（仅显式 `--allow-coarse-slice` 时放行）。
   - 按风险分级路由至 `L0`（零模型直通验证）、`L1`（`fast-coder` + `code-reviewer --fast`）或 `L2`（`dev-worker` + `code-reviewer` 深度评审）。
3. **托管流水线（`pipeline`）**：`codex-worker.mjs pipeline --task <id> --dag <dag.json>` 自动执行并发施工、增量验证、静态预检自愈与裁判复审。
   - 批内恰好 `3` 路 Luna 切片时默认并发上限为 `2`，`4` 路及以上默认上限为 `3`（可通过 `--max-concurrent <n>` 覆盖）。
   - `pre-judge-check.mjs` 命中确定性静态阻断时直接路由 `fast-coder` 原地修复；连续 2 轮同报错指纹自动熔断置 `BLOCKED`。
   - 裁判打回时自动提取阻塞项生成定向修复 Spec，下一轮默认对 `code-reviewer` 启用增量复审。
   - 并行节点触发总超时（`124`）或静默停滞（`126`）时，合并 `fileChange` 事件与 Scope 流式 SHA-256 快照判定变更状态；已产生文件变更时返回 `timed_out_with_edits` 与 `resume_hint` 保留现场。
4. **终审与归档**：确认汇总简报与真实退出码后执行 `handoff.mjs archive --task <id>`（或在 `pipeline` / `gate` 中开启 `--auto-archive`）。

### 授权与裁判配额约束

- **单次显式授权**：`/harness-auto`、`/postmortem`、`/doc-garden` 仅对当前显式请求生效；`before-tool-guard.js` 拦截未授权的受管脚本直接启动，仍允许状态查询。该检查作用于 Antigravity 可见的直接命令，不限制独立终端。
- **裁判调用配额**：每个任务单及其接力单累计最多派发 **12 个** 裁判 Worker（跨轮计数，预演不计，派发前原子预留）。同工作区同名活动任务的 `-v2` 等版本接力自动关联，或通过 `handoff.mjs init --parent-task <活动任务 ID>` 显式关联。触发 `JUDGE_BUDGET_EXHAUSTED` 后停止自动重试并交由人工裁决。

### 归档门禁条件

`handoff.mjs archive` 在归档前强制校验以下条件：

- 任务阶段为 `EXEC` 或 `READY_FOR_ACCEPT`（`READY_FOR_ACCEPT` 仅可由 `EXEC` 进入）。
- `baseline` 存在且未截断，`Scope` 非空，无 `Scope` 越界或 Harness 文件泄漏。
- 验证日志记录阶段名、实际命令、退出码、`Attempt-ID` 与运行前 `Scope` SHA-256，至少实际执行一个步骤且全部退出码为 `0`。
- 裁判报告包含 `PASS`、四项维度评分（每项 `>= 4/5`）、`Attempt-ID` 与同一工作区版本 SHA-256；`codex-worker.mjs judge` 需全部裁判进程通过后才发布报告。
- 归档后保留 `baseline`，并在归档状态中记录 `baseline`、验证日志与裁判报告的 SHA-256。

`run-verify.mjs` 遵循项目声明的 `packageManager`，未配置的 lint 显式标记跳过；显式 `.gempie-verify.json` 中任一阶段配置非法、缺少验证工具链（`MISSING_TOOLCHAIN`）或无可运行命令时均返回失败。

---

## 技能与子代理矩阵

### 3 个受管技能

| 技能 | 适用阶段 | 职责 |
| --- | --- | --- |
| `harness-auto` | 端到端研发闭环 | 一级定界与锚点探查 → 二次微切片 DAG → `codex-worker.mjs pipeline` 并发施工、验证、自愈与评审 → 终审归档 |
| `postmortem` | 进化复盘 | 任务熔断、打回或返工后定位防线缺口，补充回归测试或加固 Hook，并沉淀至 `LESSONS-GLOBAL.md` 与 `magpie-memory` |
| `doc-garden` | 巡检清理 | 检查 `runtime/plans/active/` 与 `handoff-index.json`，清理僵尸或孤立状态，精简双层记忆并核验 `global-instructions.md` ≤ 60 行 |

### 4 个受管子代理

模板默认模型统一为 `auto/gpt-6.3-astra`（可通过 Magpie UI 覆盖；`deploy.ps1` 会将模板模型写入 `library.json` 并同步至 `~/.codex/agents/*.toml`）。

| 子代理 | 分组与权限 | 模板默认模型 | 总超时 | 静默超时 | 职责 |
| --- | --- | --- | --- | --- | --- |
| `file-searcher` | 探查组（只读） | `auto/gpt-6.3-astra` | `240s` | `120s` | 定位文件、符号与调用链锚点，输出结构化摘要 |
| `fast-coder` | 执行组（可写） | `auto/gpt-6.3-astra` | `360s` | `120s` | 处理原子微切片（≤ 2 文件 / 3 KiB、净改 ≤ 150 行）与门禁/裁判原地微修 |
| `dev-worker` | 执行组（可写） | `auto/gpt-6.3-astra` | `600s` | `180s` | 负责跨文件核心业务逻辑、接口与状态流重构及定向自检 |
| `code-reviewer` | 裁判组（只读） | `auto/gpt-6.3-astra` | L1 `240s` / L2 `600s` | `150s` | 独立上下文四维代码与契约裁判；`--fast` 执行快审，L2 执行深度审查 |

> 启用 `--turbo` 时，静默超时统一收紧至 `75s`。`codex-worker.mjs agents` 会合并 `config.toml` 指定的模型目录与 `providers.json` 中已启用的自定义 Provider 模型，绑定 Provider 被禁用时会输出告警；可用 `MAGPIE_PROVIDERS_JSON` 显式指定配置文件。

---

## 双层目录架构

### 1. 开发仓库（如 `F:\Gempie`）

不含本机运行态数据，可独立版本管理或迁移：

```text
Gempie/
├── deploy.ps1                 # 一键部署与增量同步入口
├── verify.ps1                 # 全量环境自检与测试入口
├── restore.ps1                # 冲突检测与配置还原入口
├── scripts/
│   ├── apply-config.mjs       # 部署与还原引擎
│   ├── ripgrep-provisioner.mjs# 部署期 rg 检测与分级安装器
│   ├── verify.mjs             # 自动化自检引擎
│   ├── harness-lib.mjs        # 公共基础库、Windows 无文件内核锁与进程启动器
│   ├── handoff.mjs            # 任务状态机、基线总线、repomap 与 review-pack
│   ├── worker-runtime.mjs     # 原生 Codex app-server / exec 通道、预取与探测缓存
│   ├── dag-scheduler.mjs      # DAG 批处理、AIMD 限流、超时恢复与 pipeline 核心
│   ├── codex-worker.mjs       # 统一 CLI 入口
│   ├── harness-report.mjs     # 三段式实时回报写入器
│   ├── run-verify.mjs         # 确定性验证门禁执行器
│   ├── pre-judge-check.mjs    # 通用静态、Go/TS 增量检查与红线预检
│   └── audit-digest.mjs       # 会话与摩擦点增量采集器
├── assets/
│   ├── hooks/                 # session-start.js、before-tool-guard.js、codex-report-inbox.js
│   ├── instructions/          # global-instructions.md、codex-instructions.md
│   ├── rules/                 # redlines.md
│   ├── skills/                # harness-auto（含 REFERENCE.md）、postmortem、doc-garden
│   ├── subagents/             # 4 个受管子代理模板
│   └── templates/             # LESSONS-GLOBAL.md 模板
├── tests/                     # 12 个自动化测试套件及 helpers/fixture.mjs
└── docs/                      # 文档配图资产（gemini-cat.jpg）
```

### 2. 本机操控目录（`%USERPROFILE%\.gempie`）

运行态数据与开发仓库完全隔离，路径可通过 `GEMPIE_HOME` 自定义：

```text
%USERPROFILE%\.gempie\
├── hooks/                     # 已部署的 3 个 Hook 脚本
├── scripts/                   # 已部署的 9 个受管运行脚本
├── bin/                       # 按需落盘的便携 rg.exe
├── runtime/
│   ├── plans/
│   │   ├── handoff-index.json # 工作区与活动任务自动绑定索引
│   │   ├── active/            # 进行中的计划 <task_id>.md 与状态机 <task_id>.state.json
│   │   └── archive/           # 验收通过后归档的计划、状态与 baseline
│   ├── logs/                  # 基线快照、按轮隔离的验证日志、裁判报告与 Worker 摘要
│   ├── reports/live/          # codex-events.jsonl 与 gemini-cursor.json（5 MB 轮转）
│   ├── LESSONS-GLOBAL.md      # 本机结构化踩坑与经验账本
│   └── .probe-cache.json      # 环境与模型目录探测缓存
└── backups/initial-snapshot/  # 首次部署前的原始配置快照与清单（请勿删除）
```

---

## 常用命令速查

### 任务总线：`scripts/handoff.mjs`

| 命令 | 用途 |
| --- | --- |
| `handoff.mjs init --dir <目录> [--parent-task <id>]` | 建立 Zero-Git 基线与活动任务单 |
| `handoff.mjs resolve --dir <目录>` | 解析目录绑定的活动任务 |
| `handoff.mjs inspect --task <id>` | 查看任务状态、Scope 与阻塞原因 |
| `handoff.mjs status --task <id> --phase <阶段>` | 推进任务状态机阶段 |
| `handoff.mjs scope-add --task <id>` | 扩充任务 Scope 白名单 |
| `handoff.mjs reject --task <id>` | 退回任务并记录原因 |
| `handoff.mjs archive --task <id>` | 执行门禁校验并归档任务 |
| `handoff.mjs list` | 列出活动任务 |
| `handoff.mjs doctor --json [--task <id>] [--prune-days 7]` | 检查各阶段任务数、运行中 Worker 池、内核锁与单任务归档条件 |
| `handoff.mjs repomap --dir <目录>` | 跨语言符号与文件结构扫描 |
| `handoff.mjs review-pack --task <id>` | 生成 Diff-Only 最小审查包 |

### 执行与编排：`scripts/codex-worker.mjs`

| 命令 | 用途 |
| --- | --- |
| `codex-worker.mjs probe` | 探测 Codex、工具链与模型目录状态 |
| `codex-worker.mjs agents` | 列出可用子代理模板与模型绑定健康状态 |
| `codex-worker.mjs research --work-dir <目录> --spec-file <文件>` | 派发只读探查任务 |
| `codex-worker.mjs run` / `parallel` | 单路或多路并发执行 Worker 切片 |
| `codex-worker.mjs pipeline --task <id> --dag <dag.json>` | 托管并发施工、增量验证、自愈与评审闭环（支持 `--dry-run`、`--full`、`--coarse-plan`、`--auto-archive`） |
| `codex-worker.mjs precheck` | 运行确定性静态与红线前置检查 |
| `codex-worker.mjs judge` / `gate` | 执行独立上下文代码裁判或门禁终审（支持 `--fast`、`--only-failed-dimensions`） |
| `codex-worker.mjs rework` | 基于失败裁判报告提取阻塞项并生成定向返工 Spec |
| `codex-worker.mjs stats` | 汇总执行遥测统计 |
| `codex-worker.mjs help` | 查看完整参数说明 |

---

## 环境变量与配置

| 变量 | 可选值 / 默认值 | 说明 |
| --- | --- | --- |
| `GEMPIE_HOME` | 默认 `%USERPROFILE%\.gempie` | 自定义本机操控目录路径 |
| `GEMPIE_MAX_CONCURRENT` | `1..150`（默认 `10`） | 原生 Codex 并发上限；部署时默认写入 `~/.codex/config.toml` 的 `[shell_environment_policy.set]` |
| `GEMPIE_CHANNEL` | `auto` / `app-server` / `exec`（默认 `auto`） | 执行通道；配置 `http` 或非法值会抛出 `INVALID_CHANNEL` |
| `GEMPIE_NO_PROBE_CACHE` | `1`（或传入 `--no-probe-cache`） | 跳过 `runtime/.probe-cache.json`，强制重新探测 |
| `MAGPIE_PROVIDERS_JSON` | 文件路径 | 显式指定 Magpie `providers.json` 配置路径 |

- **模型目录探测**：统一读取 `~/.codex/config.toml` 中的 `model_catalog_json`（相对路径自动基于 `CODEX_HOME` 解析为绝对路径）；当 `config.toml` 的修改时间或文件大小变化时自动失效探测缓存。
- **实时回报约束**：`codex-events.jsonl` 与 `gemini-cursor.json` 共用 `${eventsPath}.lock`（15 秒过期锁回收、5 MB 日志轮转与原子重命名重试），`--dry-run` 不会写入实时回报。

---

## 配置还原与维护

### 还原受管配置

首次部署生成的快照包含内容摘要与 `deployed.json`，备份、部署与还原共用 `GEMPIE_HOME` 下的 `config.lock`。若部署后手动修改了受管文件或技能目录，还原会列出冲突并中止，请先备份个人改动后重试：

```powershell
powershell -ExecutionPolicy Bypass -File .\restore.ps1
```

如需单独将 Magpie 切回部署前保存的预设（仅影响 Magpie 预设）：

```powershell
& "$env:LOCALAPPDATA\Programs\magpie\magpie.exe" use pre-harness-backup
```

### 日常维护要点

- **资产修改流程**：编辑仓库源码或资产后统一执行 `.\deploy.ps1` 与 `.\verify.ps1`。
- **Skill 规范路径**：所有技能位于 `~/.config/magpie/library/skills/<skill-name>/SKILL.md`，`~/.codex/skills/<skill-name>` 为指向它的目录联接点。
- **Hook 部署位置**：`session-start.js` 与 `before-tool-guard.js` 均带顶层容错（`before-tool-guard.js` 额外拦截缺少 `-UseBasicParsing` 的 PowerShell `Invoke-WebRequest`）；`codex-report-inbox.js` 仅写入 `~/.gemini/config/hooks.json` 的扁平 `PreInvocation` 数组，输出严格符合 `{ injectSteps, terminationBehavior: "" }` 契约，不注册到 Magpie 的 Antigravity Hook 列表。
- **经验账本**：本机故障现象、根因分析与防线记录集中保存在 `%USERPROFILE%\.gempie\runtime\LESSONS-GLOBAL.md`。
- **异常锁排查**：若进程被强制终止导致 `config.lock` 残留，请核对锁内 PID 与现场备份状态后再处理。

---

## 许可证

本项目采用 [MIT License](./LICENSE)。

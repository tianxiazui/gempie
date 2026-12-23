# Gempie — 基于 Magpie、Antigravity 与 Codex 的本地多智能体 AI 编程框架

<div align="center">

### 守护全世界最好的Gemini猫猫

<img src="./docs/gemini-cat.jpg" alt="守护全世界最好的Gemini猫猫" width="260" />

</div>


Gempie 采用「开发文件夹 + 本机操控文件夹」双层分离架构，将全局精简指令与机械护栏、原生 Codex 并发编排、确定性验证门禁、异构模型独立裁判与跨端记忆进化落地于本机用户目录与 `Magpie` 控制面，不向任何业务代码仓库提交或残留临时文件（Zero-Git 侵入）。

---

## 核心特性

- **原生 Codex 执行通道与桌面隔离**：已移除直连 HTTP 通道，全部节点统一通过原生 `codex.exe` 运行（默认常驻 WebSocket `app-server` 守护池并启用 `ephemeral: true` 不写入桌面会话列表，不可用时自动降级 `codex exec`）；支持从 `client-shapes.json` 解析原生客户端标识，并向 `codex.exe` 传入类型安全的 Slim 配置覆盖参数。
- **单次显式授权与机械护栏**：仅在当前用户消息开头显式调用 `/harness-auto`、`/postmortem` 或 `/doc-garden` 时生效；Antigravity 原生 `PreToolUse` 逐次校验 `conversationId` 与 `lastUserInput`，普通追问、历史技能记录与压缩摘要不续授权。
- **3 技能 + 4 子代理精简矩阵**：收敛为 `harness-auto`、`postmortem`、`doc-garden` 3 个技能与 `file-searcher`、`fast-coder`、`dev-worker`、`code-reviewer` 4 个子代理（执行与裁判异构隔离），并由跨轮及接力单共享的 12 次裁判调用配额兜底。
- **高并发 DAG 编排与上下文预取**：通过 `GEMPIE_MAX_CONCURRENT`（默认 `10`，上限 `150`）与 AIMD 限流调度并发节点；写切片不超过 2 文件 / 48 KiB 时自动内联 `<scope_files>` 原文，超过 48 KiB 且不超过 1 MiB 的文本文件在提供 Spec 锚点时自动提取上下文窗口摘录（`status="excerpt"`）；按角色启用分层默认超时（`file-searcher` 与 `--fast` `code-reviewer` `240s`、`fast-coder` `360s`、`dev-worker` 与 L2 `code-reviewer` `600s`），并行节点超时且已产生文件变更时输出 `timed_out_with_edits` 与 `resume_hint` 保留现场。
- **确定性门禁与增量静态预检**：内置 `run-verify.mjs`（支持增量收窄与 `--full` 全量验证）与 `pre-judge-check.mjs`（含 Go `gofmt`/`go vet` 与 TypeScript `tsc --noEmit` 增量预检），命中确定性静态阻断时直接路由 `fast-coder` 原地自愈。
- **一键部署、自检与冲突安全还原**：支持 `rg` 自动检测与分级安装、无变更跳过冗余同步、旧版退役资产自动清理，以及基于初始快照内容摘要的冲突检测与原子还原。

---

## 双层目录分离架构

1. **项目开发文件夹（本目录，如 `F:\Gempie`）**
   - 纯净源码与便携资产仓库，可独立迁移、版本管理或复制到其他电脑，不含本机运行态数据：
     - `deploy.ps1`：一键部署/刷新入口（同步配置到 Magpie / Antigravity / Codex，检测并按需安装 `rg`，将受管脚本与 Hook 落盘至 `%USERPROFILE%\.gempie`，并自动清理已退役技能、子代理、脚本及 `~/.claude` 旧版受管残留）。
     - `verify.ps1`：全量自动化自检脚本（核验操控目录、`Magpie` 3 个 Skills 与 `magpie-memory` MCP、4 个子代理模型、Hook、`handoff.mjs` 与 `codex-worker.mjs` 全链路，并运行 `tests/` 全部 11 个自动化测试套件）。
     - `restore.ps1`：根据 `%USERPROFILE%\.gempie\backups\initial-snapshot\manifest.json` 校验并还原受管项。
     - `scripts/`：
       - `harness-lib.mjs`：公共基础库、Windows 无文件内核锁与安全启动器。
       - `apply-config.mjs`：部署与还原引擎。
       - `ripgrep-provisioner.mjs`：部署期 `rg` 检测与分级安装器。
       - `verify.mjs`：自动化自检引擎。
       - `handoff.mjs`：目录级任务状态与基线总线（支持 `repomap` / `review-pack` / `doctor`）。
       - `worker-runtime.mjs` / `dag-scheduler.mjs` / `codex-worker.mjs`：原生 Codex 执行通道、事件驱动 DAG 调度与一键 `pipeline` 总线。
       - `run-verify.mjs`：确定性验证门禁执行器。
       - `pre-judge-check.mjs`：通用静态、Go/TS 增量检查与红线前置预检。
       - `audit-digest.mjs`：增量会话与状态摩擦采集器。
     - `assets/`：`instructions/`、`rules/`、`hooks/`、`skills/`（3 个技能，含 `skills/harness-auto/REFERENCE.md`）、`subagents/`（4 个子代理）、`templates/LESSONS-GLOBAL.md`。
     - `tests/`：11 个自动化测试套件及 `helpers/fixture.mjs`。
     - `docs/`：文档配图资产（含 `gemini-cat.jpg`）。
2. **本机操控文件夹（`%USERPROFILE%\.gempie`，即 `~/.gempie`）**
   - 存放实际运行时的 Hook、交接调度脚本、计划状态机与原始备份（独立于开发目录所在盘符）：
     - `hooks/`：`session-start.js`、`before-tool-guard.js`。
     - `scripts/`：`harness-lib.mjs`、`handoff.mjs`、`worker-runtime.mjs`、`dag-scheduler.mjs`、`codex-worker.mjs`、`pre-judge-check.mjs`、`audit-digest.mjs`、`run-verify.mjs`。
     - `bin/`：按需落盘的便携 `rg.exe`。
     - `runtime/`：Zero-Git 本地工作台。
       - `plans/handoff-index.json`：目录与最近交接单自动绑定索引。
       - `plans/active/`：进行中的任务计划 `<task_id>.md` 与断点状态机 `<task_id>.state.json`。
       - `plans/archive/`：验收通过后归档的计划、状态和文件基线；归档状态的 `artifacts.baseline` 指向同目录基线文件。
       - `logs/`：基线快照 `<task_id>-baseline.json`、按轮隔离的验证日志和裁判报告，以及各轮 Worker 摘要与执行日志。
       - `LESSONS-GLOBAL.md`：本机结构化踩坑与进化经验账本。
       - `.probe-cache.json`：环境与模型目录探测缓存。
     - `backups/initial-snapshot/`：首次部署前保留的本机原始配置快照（切勿删除）。

> 如需自定义操控目录路径，可设置环境变量 `GEMPIE_HOME`。

---

## 两级极轻闭环（`harness-auto` + `codex-worker.mjs pipeline`）

技能仅对当前显式请求生效。Antigravity 原生 `PreToolUse` 逐次检查 `conversationId` 和 `lastUserInput`。请在消息开头使用 `/harness-auto`、`/postmortem` 或 `/doc-garden`。普通追问、历史技能记录和压缩摘要不续授权。缺少字段时拒绝直接启动受管脚本，仍允许查询状态。该检查作用于 Antigravity 可见的直接命令，不限制独立终端。

任务单累计最多派发 12 个裁判 Worker，跨轮计数，预演不计。派发前预留名额，执行失败也计入。接力使用 `handoff.mjs init --dir <目录> --parent-task <同工作区活动任务 ID>`，同工作区同名活动任务的 `-v2` 等版本接力自动关联。原单与接力单共享上限。出现 `JUDGE_BUDGET_EXHAUSTED` 时停止重试并交由人工裁决。

日常开发主入口，在 Antigravity 单窗口内直接发：
> 请用 `/harness-auto` 目录：`D:\your\project` 需求：<需求描述>

*极轻分工与流水线*：
1. **一级粗拆与探查**：Antigravity 划定边界，调用 `handoff.mjs repomap` 或委托 Magpie 预设 `file-searcher`（只读）定位精确文件与符号行号锚点，运行 `handoff.mjs init` 建立 Zero-Git 基线。
2. **二次微切片 DAG 拆解**：依据锚点做互斥微切片并写入 `dag.json`，按角色执行切片预算护栏：`fast-coder` 最多 2 文件 / 3 KiB（优选单文件、净改 `≤150` 行），`dev-worker` 最多 4 文件 / 8 KiB；过粗触发 `SLICE_TOO_COARSE` 并输出 `slice_warnings`，必要时可通过 `--allow-coarse-slice` 放行。再按风险分流为 `L0`（零模型确定性直通）、`L1`（`fast-coder` + `code-reviewer --fast`）或 `L2`（`dev-worker` 深度开发 + `code-reviewer` 深度异构裁判）。
3. **一键 `pipeline` 托管施工、验证、自愈与审查**：通过 `codex-worker.mjs pipeline --task <id> --dag <dag.json>` 自动执行多批并发施工、增量门禁、原地自愈与 Diff-Only 异构审查（配合 `handoff.mjs review-pack`）。
   - 正常施工批次共享一次施工轮次，修复另计；`L0` 默认在验证失败时直接返回。
   - `pre-judge-check.mjs` 命中确定性静态阻断时直接进入 `fast-coder` 原地自愈，连续 2 轮同报错指纹自动熔断置 `BLOCKED`。
   - 裁判失败返工时自动提取阻塞项生成定向修复 Spec，并在下一轮向 `code-reviewer` 启用增量复审。
   - 批内恰好 `3` 路 Luna 时默认并发上限为 `2`，`4` 路及以上默认上限为 `3`（亦可通过 `--max-concurrent <n>` 显式指定）。
   - 分层默认总超时：`file-searcher` 与 `--fast` `code-reviewer` 为 `240s`，`fast-coder` 为 `360s`，`dev-worker` 与 L2 `code-reviewer` 为 `600s`。并行超时且节点已落盘文件变更时，返回 `timed_out_with_edits` 与 `resume_hint`，保留工作区改动执行定向收尾而无需整批重跑。
4. **终审裁决与归档**：Antigravity 审阅 `≤30 行` 汇总简报与真实退出码，确认通过后执行 `archive` 归档。

### 实用运维入口

- **`handoff.mjs doctor --json` / `repomap` / `review-pack`**：毫秒级健康体检（僵尸单/孤立状态/超期日志）、跨语言符号表扫描与 Diff-Only 最小审查包生成。
- **`/postmortem`（进化复盘）**：任务触发熔断、验收打回或人工返工后使用，定位缺失的防线或单测并补充回归测试或加固 Hook，将经验写入 `LESSONS-GLOBAL.md` 与 `magpie-memory`。
- **`/doc-garden`（巡检清理）**：定期巡检 `~/.gempie/runtime/plans/active/` 与 `handoff-index.json`，清理僵尸或孤立状态，去重双层记忆，并核验 `global-instructions.md` ≤ 60 行。

### 归档门禁

使用 `handoff.mjs doctor --json` 查看各阶段任务数量、更新时间、运行中的 Worker 池与内核锁。指定 `--task <id>` 可额外检查该任务的归档条件。活动状态为 `null` 表示系统无法读取命名管道。确认任务编号后使用 `handoff.mjs archive --task <id>` 执行归档。

任务终审使用与归档相同的工作区版本检查。验证状态包括 `valid`、`missing`、`stale`、`failed`、`invalid`。执行中的任务缺少有效证据时保持当前轮次，验证失败或 Scope 越界时进入 `FIX_REQUIRED`，达到轮次上限时进入 `BLOCKED`。

`handoff.mjs archive` 在归档前强制检查以下条件：

- 任务处于 `EXEC` 或 `READY_FOR_ACCEPT`（施工完工后保持 `EXEC`，通过验证与裁判即可直接 `archive`，或先走 `status --phase READY_FOR_ACCEPT`）。
- baseline 存在且快照没有截断，Scope 不为空，没有 Scope 越界或 Harness 文件泄漏。
- 验证日志记录阶段名、实际命令和退出码，至少有一个步骤实际执行，全部退出码均为 `0`。
- 裁判报告包含 `PASS`、四项评分以及每项至少 `4/5`。`codex-worker.mjs judge` 的所有裁判进程均通过后才发布验收报告。
- 验证日志和裁判报告必须写入当前轮次的证据路径，且在该轮开始后生成。两份证据首行均记录运行前 Scope 文件集合与内容的 SHA-256，归档时逐项核对当前版本。历史任务缺少该标记时，需在当前轮次重跑验证与裁判。`READY_FOR_ACCEPT` 只能从 `EXEC` 进入。

归档会保留 baseline，并在归档状态中记录 baseline、验证日志和裁判报告的 SHA-256，方便复核归档时的文件差异和证据漂移。`run-verify.mjs` 遵循项目声明的 `packageManager`，执行项目 `verify` 脚本，支持增量收窄与 `--full` 全量验证，并把未配置的 lint 明确记录为跳过。显式 `.gempie-verify.json` 中任一阶段配置无效时，整个验证失败并返回字段位置。没有可执行验证命令的项目会返回失败。

---

## 快速使用：部署、验证与还原

### 1. 部署与自检
1. 确保目标电脑已安装 **Node.js 18.19.0 或更高版本**、**Magpie** 以及 **Antigravity / Codex**。
2. 将整个 `Gempie` 开发目录放在任意盘符或路径（如 `F:\Gempie`）。
3. 在 PowerShell 中执行（自动完成 `rg` 检测与分级安装，并将脚本与 Hook 同步到 `%USERPROFILE%\.gempie`）：
```powershell
powershell -ExecutionPolicy Bypass -File .\deploy.ps1
powershell -ExecutionPolicy Bypass -File .\verify.ps1
```
`deploy.ps1` 会自动清理已退役技能（`verify-gate`、`rubric-judge`）、8 个已退役子代理、已退役脚本以及旧版 Harness 写入 `~/.claude` 的受管残留。用户的 `CLAUDE.md`、自定义 Hook（如 `orca-agent-hook`）及自定义技能会完整保留。

看到全部检查通过、失败 `0` 项且退出码为 `0` 即部署成功。

### 2. 还原受管配置

首次部署会保存受管文件和技能目录的原件。新快照包含内容摘要，完整部署后生成 `deployed.json`。恢复前会核对当前用户目录、操控目录、Magpie 数据目录和备份内容。受管文件或技能目录在部署后被修改时，恢复会列出冲突并中止。请先另存个人修改，恢复部署时的版本再重试，完成后合并个人修改。自定义代理及其他非受管文件会保留。

旧版快照仅处理原清单中可识别的受管项，缺少初始摘要或部署记录时无法核对相应的历史内容。首次升级前请另存共享配置。备份、部署和还原共用 `GEMPIE_HOME` 下的 `config.lock`。进程意外终止后，如锁仍存在，请核对文件中的进程号及现场备份，再处理残留锁。
```powershell
powershell -ExecutionPolicy Bypass -File .\restore.ps1
```
如果首次部署时成功保存了 Magpie 预设，也可单独切回该预设（该命令只处理 Magpie 预设）：
```powershell
& "$env:LOCALAPPDATA\Programs\magpie\magpie.exe" use pre-harness-backup
```

---

## 3 个技能与 4 个子代理分工

### 3 个技能（Skills，双端统一软链/同步）

| 技能名称 | 适用阶段 | 核心作用 |
| --- | --- | --- |
| `harness-auto` | 两级拆解与流水线闭环 | 一级定界 + `repomap`/`file-searcher` 锚点 -> 二次微切片 DAG -> `codex-worker.mjs pipeline`（`L0`/`L1`/`L2` 并发、自愈、`run-verify.mjs` 验证、`code-reviewer` 4 维度独立裁判）-> 终审归档 |
| `postmortem` | 进化复盘 | 任务熔断或返工后定位防线缺口，补充回归测试或 Hook 防线并写入 `LESSONS-GLOBAL.md` 与 `magpie-memory` |
| `doc-garden` | 巡检清理 | 定期巡检 `active/` 僵尸或孤立状态、精简双层记忆并检查 `global-instructions.md` ≤ 60 行 |

### 4 个子代理定位与默认模型设定

便携包为 4 个 Magpie 子代理提供默认模型。重跑 `.\deploy.ps1` 会将模板模型写入 `library.json`，再通过 `magpie library sync` 同步到 `~/.codex/agents/*.toml`（并自动清理已退役的历史子代理残留）。

`codex-worker.mjs agents` 会合并桌面模型目录和 `providers.json` 中已启用的自定义 Provider 模型。绑定的 Provider 被关闭时，`agents` 会提示告警。`file-searcher` 的模型校验通过时，`research` 会自动挂载该预设。模型前缀发生变化时，运行时可映射到目录中的对应模型。可用 `MAGPIE_PROVIDERS_JSON` 显式指定配置文件。

探测结果缓存在操控目录的 `runtime/.probe-cache.json`。`config.toml` 的修改时间或大小发生变化时，相关探测结果会重新计算。设置 `GEMPIE_NO_PROBE_CACHE=1` 或传入 `--no-probe-cache` 可跳过读取缓存，强制重新探测。

| 子代理名称 | 分组与权限 | 默认模型设定（可在 Magpie UI 随时切换） | 核心职责 |
| --- | --- | --- | --- |
| `file-searcher` | 探查组（绝对只读） | `auto/gpt-6.1-terra` | 快速定位文件、符号与调用链摘要 |
| `fast-coder` | 执行组（高速极简与自愈-可写） | `auto/gpt-6.3-astra`（`codex-worker` 默认 `medium`） | 面向二次拆解原子微切片（优选单文件、至多 2 文件、净改 `≤150` 行、`Spec ≤3KB`）的高速实现，以及门禁/单测/裁判扣分原地微修；重逻辑自动分流给 `dev-worker` |
| `dev-worker` | 执行组（深度开发-可写） | `auto/gpt-6.3-astra` | 按 Plan Scope 实现跨文件核心业务逻辑、前后端接口与状态流重构，并使用 `run-verify.mjs` 完成定向自检 |
| `code-reviewer` | 裁判组（只读异构） | `auto/gpt-6.2-sol` | 唯一只读异构裁判；L1（`--fast`）基于 Diff 与日志快审，L2 按改动范围覆盖前后端质量与安全深度评审，按四个评审维度打分 |

完整评审默认统一派发 `code-reviewer`；L1 快审使用 `--fast`（默认 `medium`），L2 深度评审默认 `high`，并根据 Scope 是否包含前端文件（`.jsx`、`.tsx`、`.vue`、`.svelte`、`.css`、`.scss`、`.html`）自动应用对应检查维度。`--judge-agent` 可显式覆盖指定角色。

当 `.toml` 只绑定模型时，执行器依次从同名 Markdown 文件和 Magpie 的 `prompt` 读取角色正文。全部节点均通过原生 `codex.exe`（常驻 `app-server` 守护池或降级 `codex exec`）执行；写切片不超过 2 文件 / 48 KiB 时自动预取内联 `<scope_files>` 原文，超过 48 KiB 且不超过 1 MiB 的文本文件在存在 Spec 锚点时自动提取上下文窗口摘录（`status="excerpt"`），以减少重复 Shell 探查耗时。

---

## 日常维护与实战避坑要点

> 完整故障现象、根因分析与防线记录保存在 `%USERPROFILE%\.gempie\runtime\LESSONS-GLOBAL.md`：

1. **修改资产后统一走 `.\deploy.ps1` + `.\verify.ps1`**：更新开发目录资产后运行 `.\deploy.ps1`，基于内容哈希比对同步（无变更自动跳过 `magpie library sync`），再运行 `.\verify.ps1` 完成全量验收。
2. **Skills 规范路径**：所有 Skill 必须位于 `~/.config/magpie/library/skills/<skill-name>/SKILL.md`，`~/.codex/skills/<skill-name>` 为指向它的目录联接点。
3. **Hook 命令与容错规范**：Windows 下 `hooks.json` 统一使用 `node "<%USERPROFILE%\\.gempie\\hooks\\...>"`，Codex `PreToolUse` 已内置写操作 `matcher` 避免只读工具冷启；全部 Hook 脚本均带顶层 `try/catch` fail-open 兜底，`before-tool-guard.js` 亦拦截裸用无 `-UseBasicParsing` 的 PowerShell `Invoke-WebRequest`（防止非交互后台 0 字节卡死）。
4. **PowerShell 5.1 JSON 与编码注意**：套件内全部 JSON 解析、配置合并与基线快照对比统一交由 Node.js（UTF-8）处理。
5. **Magpie 环境变量并发与通道配置**：支持通过 `GEMPIE_MAX_CONCURRENT`（默认写入 `~/.codex/config.toml` 的 `[shell_environment_policy.set]`，默认 `10`，上限 `150`）与 `GEMPIE_CHANNEL`（仅支持 `auto`、`app-server`、`exec`，配置 `http` 或非法值时抛出 `INVALID_CHANNEL`）控制原生 Codex 并发与执行通道。

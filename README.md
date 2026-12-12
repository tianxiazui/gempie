# Gempie — Gemini (Antigravity) + Magpie + Codex 本地四层 Harness 便携开发包

本工具采用**「开发文件夹 + 本机操控文件夹」双层分离结构**，将「全局瘦身指令与机械护栏（Harness 底座） + 异构裁判评估（Eval） + 指定目录自动交接闭环（Loop） + 跨端记忆进化（Graph）」落地在本机用户目录与 `Magpie` 控制面中，**不向任何业务代码仓库提交或残留临时文件（Zero-Git 侵入）**。

---

## 双层目录分离架构

1. **项目开发文件夹（本目录，如 `F:\Gempie`）**
   - 纯净源码与便携资产仓库，可随时迁移、版本管理或复制到其他电脑，不含本机运行态垃圾文件：
     - `deploy.ps1`：一键部署/刷新入口（同步配置到 Magpie / 反重力 / Codex，并将操控脚本落盘到 `%USERPROFILE%\.gempie`）
     - `verify.ps1`：全量自动化自检脚本（含治理包的部署与运行态校验，核验操控目录、`Magpie` 5 个 Skills 与 `magpie-memory` MCP、10 个子代理模型、Hook、`handoff.mjs` 与 `codex-worker.mjs` 全链路）
     - `restore.ps1`：根据 `%USERPROFILE%\.gempie\backups\initial-snapshot\manifest.json` 还原受管项。
     - `scripts/`：`harness-lib.mjs`（公共基础库与安全启动器）、`apply-config.mjs`（部署引擎）、`handoff.mjs`（目录级任务状态与基线总线，支持 `repomap` / `review-pack` / `doctor`）、`worker-runtime.mjs` / `dag-scheduler.mjs` / `codex-worker.mjs`（双通道并发协程池、事件驱动 DAG 调度与一键 `pipeline` 总线）、`pre-judge-check.mjs`（通用静态与红线前置预检）、`audit-digest.mjs`（增量会话与状态摩擦采集器）
     - `assets/`：`instructions/`、`rules/`、`hooks/`、`skills/`（5 个技能，含 `skills/harness-auto/REFERENCE.md`）、`subagents/`（10 个子代理）、`sidecars/harness-daily-reform/`（默认停用）、`templates/LESSONS-GLOBAL.md`
2. **本机操控文件夹（`%USERPROFILE%\.gempie`，即 `~/.gempie`）**
   - 存放所有实际运行时的 Hook、交接调度脚本、计划状态机与原始备份（不依赖开发目录所在盘符）：
     - `hooks/`：部署落盘的 `session-start.js`、`before-tool-guard.js`
     - `scripts/`：部署落盘的 `harness-lib.mjs`、`handoff.mjs`、`codex-worker.mjs`、`pre-judge-check.mjs`、`audit-digest.mjs`、`run-verify.mjs`
     - `runtime/`：Zero-Git 本地工作台
       - `plans/handoff-index.json`：目录与最近交接单自动绑定索引
       - `plans/active/`：进行中的任务计划 `<task_id>.md` 与断点状态机 `<task_id>.state.json`
       - `plans/archive/`：验收通过后归档的计划、状态和文件基线。归档状态的 `artifacts.baseline` 指向同目录的基线文件。
       - `logs/`：基线快照 `<task_id>-baseline.json`、按轮隔离的验证日志和裁判报告，以及各轮 Worker 摘要与执行日志
       - `LESSONS-GLOBAL.md`：本机结构化踩坑与进化经验账本
     - `backups/initial-snapshot/`：首次部署前保留的本机原始配置快照（**切勿删除**）

> 如需自定义操控目录路径，可设置环境变量 `GEMPIE_HOME`。

---

## 两级极轻闭环（`harness-auto` + `codex-worker.mjs pipeline`）

默认采用**显式调用（Opt-In）**机制。在 Antigravity、Codex 或 Claude Code 的普通日常对话中，Harness 流水线不会自动触发，技能也不会隐式匹配。只有当用户显式调用 `/harness-auto`、`/verify-gate`、`/rubric-judge`、`/postmortem` 或 `/doc-garden` 时，才会激活对应的工作流与看板。

日常开发主入口，在反重力单窗口内直接发：
> 请用 `/harness-auto` 目录：`D:\your\project` 需求：<你想做什么>

*极轻分工与流水线*：
1. **一级粗拆与探查**：反重力先划定边界，并调用 `handoff.mjs repomap` 或委托 Magpie 预设 `file-searcher`（只读）定位精确文件与符号行号锚点，运行 `handoff.mjs init` 建立 Zero-Git 基线。
2. **二次微切片 DAG 拆解**：反重力依据锚点做互斥微切片并写入 `dag.json`，优选单文件（至多 2 文件）、净改 `≤150` 行、`Spec ≤3KB`；重逻辑自动分流给 `backend-dev` / `frontend-dev`。再按风险分流为 `L0`（零模型确定性直通）、`L1`（`fast-coder` + `contract-checker` 极速流）或 `L2`（深度开发 + 全量异构裁判）。
3. **一键 `pipeline` 托管施工、验证、自愈与审查**：通过 `codex-worker.mjs pipeline --task <id> --dag <dag.json>` 自动跑完多批并发施工、增量门禁、`auto-fixer` 原地秒级自愈（连续 2 轮同报错指纹自动熔断置 `BLOCKED`）以及 Diff-Only 异构审查（配合 `handoff.mjs review-pack`）。每次流水线的正常施工批次共享一次施工轮次，修复另计。L0 默认在验证失败时直接返回。机械护栏会以 `SLICE_TOO_COARSE` 阻断过粗切片，并通过 `slice_warnings` 提前预警；必要时可用 `--allow-coarse-slice` 放行。批内恰好 `3` 路 Luna 时默认并发上限为 `2`，`4` 路及以上默认上限为 `3`（亦可通过 `--max-concurrent <n>` 显式指定）。
4. **终审裁决与归档**：反重力仅审阅 `≤30 行` 汇总简报与真实退出码，拍板通过后走 `archive` 归档。

### 实用运维入口

- **`handoff.mjs doctor --json` / `repomap` / `review-pack`**：毫秒级健康体检（僵尸单/孤立状态/超期日志）、跨语言符号表扫描与 Diff-Only 最小审查包生成。
- **`hygiene-pack.mjs`**：只归档不删除、带全量快照、自动断言与 `rollback.ps1` 一键回滚的治理执行包。
- **`/postmortem`（进化复盘）**：任务触发熔断、验收打回或人工返工后使用，定位缺失的防线/单测并补充回归测试或加固 Hook，将经验写入 `LESSONS-GLOBAL.md` 与 `magpie-memory`。
- **`/doc-garden`（巡检清理）**：定期巡检 `~/.gempie/runtime/plans/active/` 与 `handoff-index.json` 清理僵尸/孤立状态，去重双层记忆，并核验 `global-instructions.md` ≤ 60 行。

### 归档门禁

`handoff.mjs archive` 会在归档前强制检查以下条件：

- 任务处于 `EXEC` 或 `READY_FOR_ACCEPT`（施工完工后保持 `EXEC`，通过验证与裁判即可直接 `archive`，或先走 `status --phase READY_FOR_ACCEPT`）。
- baseline 存在且快照没有截断，Scope 不为空，没有 Scope 越界或 Harness 文件泄漏。
- 验证日志记录阶段名、实际命令和退出码，至少有一个步骤实际执行，全部退出码均为 `0`。
- 裁判报告包含 `PASS`、四项评分以及每项至少 `4/5`。`codex-worker.mjs judge` 的所有裁判进程均通过后才发布验收报告。
- 验证日志和裁判报告必须写入当前轮次的证据路径，且在该轮开始后生成。两份证据首行均记录运行前 Scope 文件集合与内容的 SHA-256，归档时逐项核对当前版本。历史任务缺少该标记时，需在当前轮次重跑验证与裁判。`READY_FOR_ACCEPT` 只能从 `EXEC` 进入。

归档会保留 baseline，并在归档状态中记录 baseline、验证日志和裁判报告的 SHA-256，方便之后复核归档时的文件差异和证据漂移。`run-verify.mjs` 会遵循项目声明的 `packageManager`，执行项目的 `verify` 脚本，并把未配置的 lint 明确记录为跳过。显式 `.gempie-verify.json` 中任一阶段配置无效时，整个验证失败并返回字段位置。没有可执行验证命令的项目会返回失败。

---

## 快速使用：部署、验证与还原

### 1. 开发改造或迁移到新电脑后重新部署
1. 确保目标电脑已安装 **Node.js 18.19.0 或更高版本**、**Magpie** 以及 **Antigravity / Codex**。
2. 将整个 `Gempie` 开发目录放在任意盘符/路径（如 `F:\Gempie`）。
3. 在 PowerShell 中执行（会自动将脚本与 Hook 同步到 `%USERPROFILE%\.gempie`）：
```powershell
powershell -ExecutionPolicy Bypass -File .\deploy.ps1
powershell -ExecutionPolicy Bypass -File .\verify.ps1
```
`deploy.ps1` 会自动安全清理旧版 Harness 写入 `~/.claude` 的受管残留，包括 Harness Hook、红线规则、5 个技能链接和受管子代理 `.md` 文件。用户的 `CLAUDE.md`、自定义 Hook（如 `orca-agent-hook`）及自定义技能会完整保留。

看到全部检查通过、失败 `0` 项且退出码为 `0` 即部署成功。

### 2. 还原受管配置

首次部署会保存受管文件和技能目录的原件。新快照包含内容摘要，完整部署后还会生成 `deployed.json`。恢复前会核对当前用户目录、操控目录、Magpie 数据目录和备份内容。受管文件或技能目录在部署后被修改时，恢复会列出冲突并中止。请先另存个人修改，恢复部署时的版本再重试，完成后合并个人修改。自定义代理及其他非受管文件会保留。

旧版快照仅处理原清单中可识别的受管项，缺少初始摘要或部署记录时无法核对相应的历史内容。首次升级前请另存共享配置。备份、部署和还原共用 `GEMPIE_HOME` 下的 `config.lock`。进程意外终止后，如锁仍存在，请核对文件中的进程号及现场备份，再处理残留锁。
```powershell
powershell -ExecutionPolicy Bypass -File .\restore.ps1
```
如果首次部署时成功保存了 Magpie 预设，也可单独切回该预设。此命令只处理 Magpie 预设。
```powershell
& "$env:LOCALAPPDATA\Programs\magpie\magpie.exe" use pre-harness-backup
```

---

## 5 个技能与 10 个子代理分工

### 5 个技能（Skills，双端统一软链/同步）

| 技能名称 | 适用阶段 | 核心作用 |
| --- | --- | --- |
| `harness-auto` | 两级拆解与流水线闭环 | 一级定界 + `repomap`/`file-searcher` 锚点 -> 二次微切片 DAG（优选单文件、至多 2 文件、净改 `≤150` 行、`Spec ≤3KB`；重逻辑分流给 `backend-dev` / `frontend-dev`）-> `codex-worker.mjs pipeline`（`L0`/`L1`/`L2` 并发、自愈、Diff-Only 快审）-> 终审归档 |
| `verify-gate` | 验证门禁 | 在 `CI=true` / `NO_COLOR=1` / `PAGER=cat` 下并发验证 `Typecheck ∥ Lint ∥ Test` 后串行 `Build`（由 `run-verify.mjs` 驱动） |
| `rubric-judge` | 独立裁判 | 4 维度（1–5 分，任一 `<4` 打回）独立审校标准与 `PASS / IMPL_FIX / ARCH_MISMATCH` 路由协议 |
| `postmortem` | 进化复盘 | 任务熔断或返工后定位防线缺口，补充回归测试或 Hook 防线并写入 `LESSONS-GLOBAL.md` 与 `magpie-memory` |
| `doc-garden` | 巡检清理 | 定期巡检 `active/` 僵尸或孤立状态、精简双层记忆并检查 `global-instructions.md` ≤ 60 行 |

### 10 个子代理定位与默认模型设定

便携包为 10 个 Magpie 子代理提供默认模型。重跑 `.\deploy.ps1` 会将模板模型写入 `library.json`，再通过 `magpie library sync` 同步到 `~/.codex/agents/*.toml`。

`codex-worker.mjs agents` 会合并桌面模型目录和 `providers.json` 中已启用的自定义 Provider 模型。绑定的 Provider 被关闭时，`agents` 会提示告警。`file-searcher` 的模型校验通过时，`research` 会自动挂载该预设。模型前缀发生变化时，运行时可映射到目录中的对应模型。可用 `MAGPIE_PROVIDERS_JSON` 显式指定配置文件。

探测结果缓存在操控目录的 `runtime/.probe-cache.json`。`config.toml` 的修改时间或大小发生变化时，相关探测结果会重新计算。设置 `GEMPIE_NO_PROBE_CACHE=1` 或传入 `--no-probe-cache` 可跳过读取缓存，强制重新探测。

| 子代理名称 | 分组与权限 | 默认模型设定（可在 Magpie UI 随时切换） | 核心职责 |
| --- | --- | --- | --- |
| `file-searcher` | 探查组（绝对只读） | `auto/gpt-6.1-terra` | 快速定位文件、符号与调用链摘要 |
| `system-architect` | 规划组（只读方案） | `auto/gpt-6.3-astra` | 架构边界划分、Trade-off 推演与方案定界 |
| `fast-coder` | 执行组（高速极简-可写） | `auto/gpt-6.3-astra`（`codex-worker` 默认 `medium`） | 面向二次拆解原子微切片（优选单文件、至多 2 文件、净改 `≤150` 行、`Spec ≤3KB`）的高速实现；重逻辑自动分流给 `backend-dev` / `frontend-dev` |
| `auto-fixer` | 自愈组（可写） | `auto/gpt-6.3-astra`（`codex-worker` 默认 `medium`） | 静态门禁、Typecheck/Lint/单测报错与裁判单项扣分的原地秒级最小补丁 |
| `backend-dev` | 执行组（Scope 内可写） | `auto/gpt-6.3-astra` | 按 Plan Scope 实现后端逻辑并自检 `verify-gate` |
| `frontend-dev` | 执行组（Scope 内可写） | `auto/gpt-6.3-astra` | 按 Plan Scope 实现 UI/状态流并自检 `verify-gate` |
| `contract-checker` | 裁判组（只读异构快审） | `auto/gpt-6.2-sol` | 面向 L1 常规改动的 Diff-Only 只读异构快审并按 `rubric-judge` 打分 |
| `backend-code-reviewer` | 裁判组（只读） | `auto/gpt-6.2-sol` | 独立评审后端改动并按 `rubric-judge` 打分 |
| `frontend-code-reviewer` | 裁判组（只读） | `auto/gpt-6.2-sol` | 独立评审前端改动并按 `rubric-judge` 打分 |
| `frontend-visual-reviewer` | 裁判组（只读运行态） | `auto/gpt-6.3-astra` | 核验真实运行截图、视口布局与零 Console Error |

完整评审根据 Scope 中的扩展名选择角色。`.jsx`、`.tsx`、`.vue`、`.svelte`、`.css`、`.scss`、`.html` 走前端评审，其他条目走后端评审。混合范围会调用两个角色，两个报告都通过才可验收。`--judge-agent` 可显式指定单个角色。视觉评审需单独调用。

当 `.toml` 只绑定模型时，执行器依次从同名 Markdown 文件和 Magpie 的 `prompt` 读取角色正文。HTTP 写入任务必须返回 `completed` 状态和包含实际变更的 `edits` 数组，支持纯 JSON 或单个 JSON 代码块。只读任务需要非空最终正文。

---

## 日常维护与实战避坑要点

> 完整故障现象、根因分析与防线记录保存在 `%USERPROFILE%\.gempie\runtime\LESSONS-GLOBAL.md`：

1. **修改资产后统一走 `.\deploy.ps1` + `.\verify.ps1`**：更新开发目录的资产后运行 `.\deploy.ps1`，基于内容哈希比对同步（无变更自动跳过 `magpie library sync` 避免冗余备份与告警），再跑 `.\verify.ps1` 完成全量验收。
2. **Skills 规范路径**：所有 Skill 必须位于 `~/.config/magpie/library/skills/<skill-name>/SKILL.md`，`~/.codex/skills/<skill-name>` 为指向它的目录联接点。
3. **Hook 命令与容错规范**：Windows 下 `hooks.json` 统一使用 `node "<%USERPROFILE%\\.gempie\\hooks\\...>"`，Codex `PreToolUse` 已内置写操作 `matcher` 避免只读工具冷启；所有 Hook 脚本均带顶层 `try/catch` fail-open 兜底，`before-tool-guard.js` 亦拦截裸用无 `-UseBasicParsing` 的 PowerShell `Invoke-WebRequest`（防止非交互后台 0 字节卡死）。
4. **PowerShell 5.1 JSON 与编码注意**：套件内全部 JSON 解析、配置合并与基线快照对比统一交由 Node.js（UTF-8）处理。
5. **Magpie 环境变量并发配置**：支持通过 `GEMPIE_MAX_CONCURRENT`（默认写入 `~/.codex/config.toml` 的 `[shell_environment_policy.set]`，默认 `10`，上限 `150`）、`GEMPIE_CHANNEL`（`auto`/`http`/`app-server`/`exec`）与 `GEMPIE_GATEWAY_URL` 控制双通道并发与路径租约调度。

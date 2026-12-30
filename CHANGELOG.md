# 修改记录

## v1.3.5（2026 年 12 月 30 日）

本版以 `b90f3e8` (`v1.3.4`) 为基础，发布包为 `Gempie-20261230.zip`。

### 前置实证证伪门禁与子代理提示词精简

- `assets/skills/harness-auto/SKILL.md`、`assets/instructions/codex-instructions.md` 与 `assets/subagents/file-searcher.md` 融入高风险/假设驱动需求的前置低成本证伪阶梯与四选一唯一裁决（`Verdict: adopt | adapt | reject | ask`），低成本可逆小改自动豁免。
- `scripts/codex-worker.mjs` 新增 `parseCoarsePlanVerdict` 与 `loadCoarsePlanText`：在 `pipeline` 与施工入口加载 `--coarse-plan` 时扫描顶部裁决，遇到 `reject` 或 `ask` 直接阻断派发并返回 `COARSE_PLAN_NOT_ADOPTED`（退出码 `2`），只读 `research`、常规无裁决粗拆与代码块引用均正常放行。
- 按第一性原理、奥卡姆剃刀、消融实验、金字塔原理与交叉验证标准精简重构 `file-searcher.md`、`fast-coder.md`、`dev-worker.md`、`code-reviewer.md` 四个子代理提示词（总体积由 `13,104 B / 122 行` 降至 `5,549 B / 54 行`，缩减 `57.7%`），完整保留 YAML frontmatter 与裁判四维输出契约。

### Hook 安全加固与实时回报游标隔离

- `assets/hooks/before-tool-guard.js` 强化 fail-closed 策略（输入缺失、非法 JSON 或执行异常一律拒绝），并扩展拦截通过 `npx`/`bun`/`deno`/`tsx`/`npm exec` 及 `node -e/--eval/-p` 绕过授权调用受管脚本的行为。
- `assets/hooks/codex-report-inbox.js` 收紧显式技能匹配至消息开头，游标键按 `[conversationId, workspaceKey, taskId]` 维度隔离，防止跨工作区或跨任务串读游标。

### 并发状态一致性、预取安全与执行器健壮性

- `scripts/dag-scheduler.mjs` 新增 `normalizeDagScopeEntries` 校验节点 Scope 不越出工作区（`OUT_OF_SCOPE_SCOPE_ENTRY`）；`beginAttempt` 携带 `expected-phase` 与 `expected-token` 防止并发竞态回写。
- `scripts/handoff.mjs` `archiveTaskCore` 在内核锁内重读实时任务状态并原子更新活动索引，拒绝使用过期快照归档；`cmdReject` 支持 `--route` 路由校验。
- `scripts/worker-runtime.mjs` 宿主预取跳过敏感路径（`isSensitiveReviewPath`）；`runCodexStreaming` 仅在非成功完成时将 429 归类为限流退出码 `75`；`selectExecutionChannel` 在缺少原生 `WebSocket` 时显式报错 `WEBSOCKET_UNAVAILABLE` 或在 `auto` 模式下自动降级 `exec`。
- `scripts/run-verify.mjs` 对单步验证输出施加 `2 MiB` 上限与 `STEP_OUTPUT_TRUNCATED` 截断保护；`scripts/apply-config.mjs` 合并受管子代理时保留既有自定义有效模型；清理 `verify.ps1`、`apply-config.mjs`、`harness-lib.mjs`、`pre-judge-check.mjs` 与 `REFERENCE.md` 中的已退役参数、旧入口描述及未使用导出别名。

### 回归验证

- 扩展 `tests/pipeline.test.mjs`、`tests/worker-core.test.mjs`、`tests/handoff.test.mjs`、`tests/hooks.test.mjs`、`tests/harness-report.test.mjs`、`tests/deployment.test.mjs`、`tests/concurrency-and-dag.test.mjs` 与 `tests/verify-runner.test.mjs`。
- 本机 `deploy.ps1` 部署退出码 `0`；全量 `verify.ps1` 自检通过 `32/32` 项，12 个测试文件 `197/197` 用例通过（`fail 0`、`skipped 0`），`git diff --check` 通过。

## v1.3.4（2026 年 12 月 25 日）

本版以 `d95ca1d` (`v1.3.3`) 为基础，发布包为 `Gempie-20261225.zip`。

### Gemini 实时回报 Hook 迁移至 `PreInvocation`

- `scripts/apply-config.mjs` 将 `~/.gemini/config/hooks.json` 中的 `harness-codex-report` 由 `PostToolUse` 迁移为无 `matcher` 的扁平 `PreInvocation` 数组，并同步更新 `scripts/verify.mjs` 与 `tests/verify-config.test.mjs`。
- `assets/hooks/codex-report-inbox.js` 严格按 Antigravity `PreInvocation` 协议输出 `{ injectSteps, terminationBehavior: "" }`，同时填充模型侧 `systemMessage` 与前端内联渲染字段 `metadata.user_markdown`（兼容 `workspacePaths` 与多轮游标增量读取）。
- `tests/harness-report.test.mjs` 新增顶层键约束、`metadata.user_markdown` 与多轮 `PreInvocation` 游标增量读取回归用例。

### 子代理模板迁移至 `auto/gpt-6.3-astra` 与 Magpie Hook 清理

- `file-searcher`、`fast-coder`、`dev-worker` 与 `code-reviewer` 四个项目模板统一迁移至 `auto/gpt-6.3-astra`，按编程提示词约束收紧角色边界，补充独立判断、可恢复阻塞处理、正常入口验证与真实退出码要求，并同步更新 `assets/skills/harness-auto/REFERENCE.md`。
- `scripts/apply-config.mjs` 从 Magpie `library.json` 移除 `harness-codex-report`（仅由部署脚本直接维护在 Gemini `PreInvocation` 配置中），消除 Antigravity 分发告警；新增 `reassertManagedMagpieAssets` 在同步后校验并写回受管模板与哈希，配套补充 `tests/deployment.test.mjs` 回归用例。

### 文档重写

- 重写 `README.md`（保留顶部标题、「守护全世界最好的Gemini猫猫」及配图 `docs/gemini-cat.jpg`），新增工作流 Mermaid 流程图、技能与子代理超时矩阵、双层目录树、`handoff.mjs` / `codex-worker.mjs` 命令速查表与环境变量说明，并对齐当前 9 个受管脚本、3 个 Hook、3 个技能、4 个子代理及 12 个测试套件。

### 回归验证

- 本机 `deploy.ps1` 部署退出码 `0`；全量 `verify.ps1` 自检通过 `32/32` 项，12 个测试文件 `176/176` 用例通过（`fail 0`、`skipped 0`），`git diff --check` 通过。

## v1.3.3（2026 年 12 月 23 日）

本版以 `9a1c1e9` (`v1.3.2`) 为基础，发布包为 `Gempie-20261223.zip`。

### 环境探测、验证兼容性与快照

- 统一模型目录解析（`resolveModelCatalogPath` 读取 `config.toml` 的 `model_catalog_json`）、工具链探测（`probeToolchain` / `formatToolchainHint`）以及 Windows `PlanVerify` 命令的前导环境变量解析（`parseLeadingEnvAssignments` 注入子进程 `env`）。缺少验证工具链时返回 `MISSING_TOOLCHAIN`。
- `Scope` 快照改用流式 SHA-256（`captureScopeDigestSnapshot` / `hasScopeSnapshotChanged`）；并行执行结果合并 `fileChange` 事件与 Scope 快照并输出 `file_change_status` / `file_change_source`，变更状态未知时标记 `FILE_CHANGE_STATUS_UNKNOWN`。
- Zero-Git 快照默认排除 `.tools` 工具链目录，避免本地编译器与标准库文件导致 Scope 越界或快照截断。

### 终审前置预检、停滞分层与诊断

- `runLockedJudge` 在派发与预留配额前统一校验 Scope、验证结果与工作区版本：越界返回 `SCOPE_DRIFT_BEFORE_JUDGE`，验证失败返回 `VERIFY_FAILED`，缺失/过期/无效返回 `VERIFY_EVIDENCE_MISSING`；`rejectPreflight` 覆盖 `EXEC` 与 `READY_FOR_ACCEPT` 阶段。
- VerifyGate 与裁判报告写入 `Attempt-ID`，终审前校验验证证据、裁判证据与当前工作区版本属于同一执行轮次；`splitJudgeReviewerSections` 仅剥离文档开头连续元数据头，避免误删正文引用。
- `resolveWorkerStallTimeoutSec` 按角色分层设置默认静默超时（`file-searcher`/`fast-coder` 120s、`code-reviewer` 150s、`dev-worker` 180s、`turbo` 75s），记录静默停滞、通道降级与命令读取/跨盘搜索统计（`trackWorkerCommands` 按引号感知分段）；`app-server` 仅以 `turn/completed` 作为成功完成判定并保留 `rc=126` 快照兜底与 `exec` 降级重试。
- `reserveJudgeCalls` 文件替换增加重试；`assets/subagents/dev-worker.md` 补充读取与完成收敛约束。

### 一级粗拆交接、实时回报桥与 CLI 诊断

- 新增 `scripts/harness-report.mjs` 与 `assets/hooks/codex-report-inbox.js`，支持将 Codex 阶段进展以三段式消息（进展、结果与原因、处理结果）同步至 Gemini `PostToolUse` Hook（仅在显式技能会话触发，严格按工作区与任务编号过滤，共用 `.lock` 文件锁并支持 15 秒过期锁回收、5MB 日志轮转与原子重命名重试）。
- `apply-config.mjs` 与 `verify.mjs` 纳入 `harness-report.mjs` 与 `codex-report-inbox.js`；Gemini `PostToolUse` `matcher` 收敛至 `run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content`，Magpie Hook 仅绑定 `['agy', 'antigravity']`。
- `codex-worker.mjs` 新增 `--coarse-plan`（支持超过 12000 字符显式报错 `COARSE_PLAN_TOO_LARGE`，且 `--dry-run` 不写入实时回报），同步完善 `codex-worker.mjs` / `handoff.mjs` 的 `--help`、参数错误提示及 `handoff.mjs doctor --task` 命名管道活动与归档条件只读诊断。
- 同步更新 `README.md`、`assets/instructions/codex-instructions.md` 与 `assets/skills/harness-auto/SKILL.md`。

### 回归验证

- 新增 `tests/harness-report.test.mjs` 并扩展 `tests/handoff.test.mjs`、`tests/verify-config.test.mjs`、`tests/verify-runner.test.mjs`、`tests/worker-core.test.mjs`。
- 全量 `verify.ps1` 自检通过 `32/32` 项，12 个测试文件 `174/174` 用例通过（`fail 0`、`skipped 0`），`git diff --check` 通过。

## v1.3.2（2026 年 12 月 20 日）

本版以 `cf3a763` (`v1.3.1`) 为基础，发布包为 `Gempie-20261220.zip`。

### 技能入口收敛与巡检 Sidecar 移除

- 移除每日巡检 Sidecar（`assets/sidecars/harness-daily-reform/sidecar.json`），删除 `apply-config.mjs` 的 `--with-daily-sidecar` 写入逻辑与 `verify.mjs` 的 `--sidecar-only` 校验，并在快照校验与还原流程中保留对历史 `harness-daily-reform` 快照的兼容支持；`scripts/audit-digest.mjs` 保留供 `/postmortem` 与 `/doc-garden` 使用。
- 删除独立的 `/verify-gate` 与 `/rubric-judge` 技能入口，将 `run-verify.mjs` 迁移至 `scripts/run-verify.mjs` 并直接纳入受管 `CONTROL_SCRIPTS`，保留 `/harness-auto` 内部验证与独立裁判闭环。
- 受管技能收敛为 3 个（`harness-auto`、`postmortem`、`doc-garden`）；`apply-config.mjs` 部署时自动清理已退役技能残留并保持历史快照与 `claude-managed` 还原兼容，`before-tool-guard.js` 同步收窄显式技能授权正则范围。

### 上下文预取、超时策略与断点保留

- `worker-runtime.mjs` 新增 `extractAnchoredFileExcerpt`：超过 48 KiB 且不超过 1 MiB 的文本 Scope 文件在提供 Spec 锚点时自动按行号与符号提取上下文窗口摘录（`status="excerpt"`），降低重复 Shell 探查；`codex-worker.mjs` 与 `dag-scheduler.mjs`（含 `defer_prefetch` 延迟预取）同步透传 `specText`。
- `resolveWorkerTimeoutSec` 将 `fast-coder` 默认总超时由 `300s` 调整至 `360s`。
- `runAppServerWorker` 与 `runCodexStreaming` 新增 `has_file_change` 追踪；并行节点超时（`exit_code === 124`）且已产生文件变更时，由 `dag-scheduler.mjs` 输出 `timed_out_with_edits` 与 `resume_hint`，保留工作区改动执行定向收尾。

### 子代理提示词与主介绍文档更新

- 更新 4 个子代理提示词（`file-searcher.md`、`fast-coder.md`、`dev-worker.md`、`code-reviewer.md`），移除对已退役技能入口的引用并细化返工复审、不适用维度与流水线定向自检约束。
- 重写 `README.md` 以对齐当前 3 技能 + 4 子代理 + 原生 Codex 架构，移除已退役 `hygiene-pack.mjs` 等过时描述，补全受管脚本清单，并在顶部新增配图 `docs/gemini-cat.jpg`。

### 回归验证

- 同步更新 `tests/deploy-and-optin.test.mjs`、`tests/deployment.test.mjs`、`tests/handoff.test.mjs`、`tests/hooks.test.mjs`、`tests/verify-config.test.mjs`、`tests/verify-runner.test.mjs` 与 `tests/worker-core.test.mjs`。
- 全量 `verify.ps1` 自检通过 `29/29` 项，11 个测试文件 `159/159` 用例通过（`fail 0`、`skipped 0`），`git diff --check` 通过。

## v1.3.1（2026 年 12 月 19 日）

本版以 `e8a4949` (`v1.3.0`) 为基础，发布包为 `Gempie-20261219-r2.zip`。

### 配置覆盖与真实 Codex 兼容性修复

- 修复 `collectSlimCodexArgs` 将 TOML 布尔字段（`analytics.enabled`、`model_providers.magpie.requires_openai_auth`）误序列化为带引号字符串（导致 `codex.exe` 报错 `invalid type: string "true", expected a boolean`）的问题：为每个配置项显式声明 `'string'` / `'boolean'` 类型，布尔字段输出裸字面量 `true` / `false`，非法布尔值直接抛错。
- 修复 `ensureSlimCodexConfig` 原样保留相对 `model_catalog_json` 路径（通过 `-c` 传入 `codex.exe` 触发 `AbsolutePathBuf deserialized without a base path`）的问题：相对路径统一基于 `codexHome` 解析为绝对路径，已有绝对路径原样保留。

### 回归验证

- `tests/worker-core.test.mjs` 新增布尔字面量、非法布尔值抛错及 `model_catalog_json` 相对/绝对路径解析断言。
- 全量 `verify.ps1` 自检通过 `34/34` 项，11 个测试文件 `160/160` 用例通过（`fail 0`、`skipped 0`），真实 `codex.exe features list` 传入 `collectSlimCodexArgs` 参数返回退出码 `0`。

## v1.3.0（2026 年 12 月 19 日）

本版以 `17f143d` (`v1.2.0`) 为基础，发布包为 `Gempie-20261219.zip`。

### 破坏性变更与通道收敛

- 彻底移除直连 `http` 执行通道代码（`runDirectHttpWorker`、`applyStructuredEdits`、`inspectHttpWriteScope`、`resolveMagpieGatewayUrl` 与 `GEMPIE_GATEWAY_URL`）；`GEMPIE_CHANNEL` 仅允许 `auto`、`app-server`、`exec`，配置或请求 `http` 或非法值时统一抛出 `INVALID_CHANNEL`。
- 全部节点收敛至原生 `codex.exe`（默认常驻 `app-server` 守护池，不可用时降级 `codex exec`）；`resolveNativeCodexClient` 从 `~/.config/magpie/client-shapes.json` 解析原生 Codex 客户端标识并注入 `app-server` `initialize` 握手，缺少 `codex` 可执行文件时明确抛出 `CODEX_BINARY_NOT_FOUND`。
- 子代理矩阵由 10 个精简为 4 个：`file-searcher`（`auto/gpt-6.1-terra`）、`fast-coder`（`auto/gpt-6.3-astra`，兼任微切片实现与原地自愈）、`dev-worker`（`auto/gpt-6.3-astra`，深度开发）、`code-reviewer`（`auto/gpt-6.2-sol`，统一只读异构裁判，支持 `--fast` 快审与深度评审）。`apply-config.mjs` 部署时自动清理 8 个已退役子代理残留并兼容旧 10 角色快照升级与还原。

### 性能、调度与质量闭环

- 新增 `<scope_files>` 宿主预取（`buildScopePrefetchContext`，上限 2 文件 / 48 KiB，支持延迟至依赖节点完成时读取最新源码），并向子代理注入禁止重复逐文件 `Get-Content` 与流水线切片定向自检提示。
- 新增 `dev-worker` 切片预算护栏（最多 4 文件 / 8 KiB，`fast-coder` 保持 2 文件 / 3 KiB），并按角色启用分层默认总超时（`resolveWorkerTimeoutSec`：`file-searcher` 与 `--fast` `code-reviewer` 为 `240s`，`fast-coder` 为 `300s`，`dev-worker` 与 L2 `code-reviewer` 为 `600s`），同时对非法或负数 `--timeout` 显式返回 `INVALID_TIMEOUT`（退出码 `2`）。
- `pre-judge-check.mjs` 新增 Go（`gofmt -l --`、`go vet`）与 TypeScript（`tsc --noEmit`）增量静态预检（`go vet` 与 `tsc` 超时 `60s`）及 `GENERIC_DIR_ADVISED` 通用目录提示；流水线在 `precheck` 命中确定性静态阻断时跳过冗余重验证并直接进入 `fast-coder` 原地自愈。
- `run-verify.mjs` 与 `codex-worker.mjs` 新增 `--full` 标志以强制忽略增量收窄执行全量验证；`handoff.mjs review-pack` 默认 diff 预览行数由 60 增至 120 并标记 `diff_complete` 与变更文件数。
- 新增 `extractJudgeBlockers`，`rework` 回退至 `plan_path` 且存在失败裁判报告阻塞项时自动生成定向修复 Spec 并默认路由 `fast-coder`；返工第二轮默认向 `code-reviewer` 启用增量复审并附带上轮阻塞项，差异不完整时强制要求定向核对且不得判 `PASS`。

### 安全授权、并发与执行器修复

- 反重力原生 `PreToolUse` 钩子逐次校验 `conversationId` 与 `lastUserInput`，历史授权与压缩摘要不续授权；强化对只读文本命令重定向、破坏性 `git branch` 操作与弱测试断言替换的拦截。
- 新增跨轮次及接力单共享的 12 次裁判调用累计上限（`reserveJudgeCalls` / `MAX_JUDGE_CALLS`），派发前原子预留并拦截损坏计数。
- 统一 `app-server` 与 `exec` 通道的 429/配额退出码（`75`）和单次限流通知，避免重试层重复扣减 AIMD 窗口，并接通批次级限流回调；修复 `exec` 停滞检测时钟注入并忽略无效 stderr 噪声。
- 将 Slim Codex 配置通过 `-c` 覆盖参数实际传入 `app-server` 与 `exec` 并显式传递 `CODEX_HOME`；并发获取同一 `app-server` 端点时去重复用（并在预热或懒启动失败时缓存空端点避免重复重试），退出时通过 Windows 进程树清理回收。
- 修复 `--skip-git-check` 语义、DAG 首个根因保留，以及任务 `init`、`scope-add`、`reject`、`archive` 与索引写入的锁保护与原子替换；`judge_failed` 时按轮次与预算状态收口为 `FIX_REQUIRED` 或 `BLOCKED`。

### 回归验证

- 全量 `verify.ps1` 自检通过 `34/34` 项，11 个测试文件 `160/160` 用例通过（`fail 0`、`skipped 0`），`git diff --check` 通过。
- 升级注意事项：如本机配置仍设置 `GEMPIE_CHANNEL=http` 或依赖旧 8 个子代理名称，需移除或迁移至 `auto`/`app-server`/`exec` 及 4 个新子代理名称。

## v1.2.0（2026 年 12 月 16 日）

本版以 `3ebd888` (`v1.1.0`) 为基础，发布包为 `Gempie-20261216.zip`。

### 执行通道与桌面隔离

- 新增原生 Node.js WebSocket JSON-RPC v2 `app-server` 通道（`runAppServerWorker`），向 `thread/start` 传入 `ephemeral: true`、`approvalPolicy: "never"` 与 `config.notify: []`，使 Gempie 自动化任务不写入本地 `state_5.sqlite`、不在 Codex/ChatGPT 桌面端显示；`codex-worker parallel` 与 `pipeline` 默认开启 `ephemeral: true`（仅显式 `--persist-session` 时关闭）。
- `acquireAppServerEndpoint` 通过 `collectCodexDisableArgs` 在启动 `codex app-server` 时禁用桌面 MCP 服务与内置插件，本地 `buildCodexArgs` 同步抑制审批与通知；进程退出时通过 `shutdownActiveAppServers` 自动回收拉起的 `app-server` 进程树。
- 直连 HTTP 写通道启用 Responses API Structured Outputs（`HTTP_WRITE_RESPONSE_FORMAT`，严格 `json_schema`），支持 `expected_sha256: null` 与合法 `noop: true` 语义，继续拒绝非 noop 空补丁；只读 HTTP 默认轮次上限提升至 16 轮（`judge` 18 轮）、`read_range` 单次上限 400 行、倒数第 2 轮提示收敛，`auto` 模式下只读 HTTP 异常（含 429 额度、网络拒绝、超时、轮次耗尽）自动降级 CLI 重试一次。
- 统一识别 `app-server` RPC 与 HTTP 429 额度错误为退出码 `75`（`CODEX_INFRA_QUOTA`）并触发 `onRateLimit` 回调。
- `runCodexStreaming` 单独识别 `app-server` 通道、扣除并行工具执行耗时计算生成速率、自动注入 `GOCACHE`（Zero-Git 快照 `IGNORED_DIRS` 同步忽略 `.gocache` 与 `.gomodcache`）、修复子进程收到信号终止且退出码为 `null` 时按失败退出码 `1` 返回，并支持可选 `spawnFn` 故障注入；`recordWorkerTelemetry` 动态解析遥测日志路径以隔离单测写入；`normalizeDagNodes` 改为 `??` 保留合法数字 `0` 节点标识。

### 调度、内核锁与交接评审

- 新增 Windows 命名管道无文件内核锁（`resolveKernelLockEndpoint` / `acquireKernelLock` / `withKernelLock`），串行化跨进程裁判派发与状态提交，持锁进程异常终止后由内核自动释放且无锁文件残留。
- `gate` 默认路由至异构裁判预设，支持 `--only-failed-dimensions` 仅复审未通过维度，强化四维裁判完整性校验、连续 `IMPL_FIX` 限制与跨轮写回令牌保护。
- 未指定 `--raw-spec` 时自动注入无 `.git` 目录、PowerShell 5.1 语法与沙箱约束提示；交接单自动回填标题与目标、将工作区内绝对 Scope 路径转为相对路径，并在 `BLOCKED` 状态持久化基础设施错误统计；`audit-digest.mjs` 支持按会话窗口增量统计并识别 `CODEX_INFRA_QUOTA`。

### 部署还原与验证门禁

- `apply-config.mjs` 引入 `restored.json` 状态机（`restored` / `deploying`）：重复还原幂等跳过并保留用户未启用的 `sidecar.json`，二次部署中途失败后再还原仍完整回滚受管文件并保留用户 `sidecar.json`；`claude-managed` 的 `settings.json` 纳入清理摘要冲突检查、支持删除后恢复并对损坏备份抛出统一校验错误。
- `verify.mjs` 对预设缺失 TOML 顶层 `model` 输出具体来源、文件路径与同步修复提示，并补充数组结构防卫。
- `run-verify.mjs` 将 `PATH` 与 `PATHEXT` 纳入命令探测缓存，缺失 Go 工具链时标记跳过并输出 `stacks`，修复 `--plan-mode override` 下 `contractSource` 优先级，支持独立反引号计划命令提取与中止/超时退出码收口。

### 回归测试

- 全量测试套件扩展至 11 个测试文件 `122/122` 用例通过（较 `v1.1.0` 新增 54 项回归用例），`verify.ps1` `40/40` 项自检通过。

## 2026 年 12 月 12 日修订版

本版以 `042b2cb` 为基础，发布包为 `Gempie-20261212-r2.zip`。最低支持版本调整至 Node.js 18.19.0。

### 配置与还原

- 初始快照按受管文件和技能目录备份，记录内容摘要，在临时目录完成后发布。配置操作使用互斥锁。
- 还原前检查目录归属、条目完整性、备份内容和部署后修改。准备好全部替换项后逐项切换，替换或 Magpie 同步失败时回滚已切换项。
- 快照校验兼容旧版格式，旧快照按已有条目恢复。将 `claude-managed` 按目录还原，还原成功后清理部署记录。
- 保留非受管代理、脚本和 Hook。Gemini Hook 配置损坏时停止部署。拒绝重复操作模式，限制 Magpie 子进程执行时间。
- 统一部署和验证的数据目录解析。仅迁移目标 TOML 节的旧并发变量，保留 Windows 换行、引号键和用户已有值。并发上限的校验范围统一为 `1..150`。
- 操控目录不再分发缺少依赖的自检脚本，并清理旧版残留的此类脚本。
- `deploy.ps1` 部署阶段自动检测并分级安装 `rg` (ripgrep)：优先复用系统 `PATH` / 操控目录 `bin/`，其次零下载复用本机 IDE 内置 `rg.exe` 到操控目录 `bin/` 并写入用户 `PATH`，缺失时依次尝试 npm `@vscode/ripgrep` 与 GitHub 官方 Release 兜底并校验摘要；全部失败时告警降级继续部署，运行期自动前置注入子进程 `PATH` 并在无 `rg` 时向子代理注入 `git grep` / `Select-String` 提示。

### 执行与评审

- HTTP 执行器拒绝失败、未完成、空输出、工具轮次耗尽，以及无实际变更的写入结果。
- HTTP 补丁解析器支持补丁内容中嵌套的反引号代码块，仍拒绝包含多个顶层代码块的响应。
- 临时工作副本与原文件独立。创建副本前对 `scopeFiles` 中的路径去重，避免重复路径或仅大小写不同的路径引发冲突。
- 三种执行通道传递角色正文。模型配置缺少正文时读取同名 Markdown 或 Magpie 角色定义。只读角色保持只读。
- 普通并行与流水线检查微切片大小和 Luna 批次并发上限。前后端代码评审默认使用 `auto/gpt-6.2-sol`，开发预设保留 `auto/gpt-6.3-astra`。混合范围的完整评审同时收集前后端结论。
- 遥测按实际裁决记录 `judge_passed`。旧记录保留调用次数，缺少裁决的记录不计入通过次数。批次使用左闭右开时间窗口，待确认批次拒绝直接提交，非法会话数量返回错误。
- `harness-auto` 解除旧版 2–3 路批内上限提示，明确遵循 `GEMPIE_MAX_CONCURRENT`、优先 `nodes` + 精确 `deps` 细粒度并行拆分与大 Diff 分域并行评审。
- `worker-runtime.mjs` 与 `dag-scheduler.mjs` 修复直连 HTTP 可写节点无原文上下文问题（自动校验并注入 `<= 2` 文件、`<= 48 KiB` 具体 Scope 原文与只读探查工具，超限自动路由 `app-server`，`auto` 下 HTTP 补丁无效自动兜底 CLI），同时修复 `buildCodexArgs` `--remote` 参数集与 `app-server` 沙箱隔离。

### 验证与发布

- 清除嵌套测试继承的 `NODE_TEST_CONTEXT`。空 Node 清单允许使用 PowerShell 验证，损坏清单明确报错。默认合并计划中的额外验收命令。
- 去除 JavaScript 检查的 30 文件截断，每次最多并发 8 项。保留子进程启动错误，按实际目录和名称逐项检查 Hook 与 10 个代理。
- 新增部署、还原、验证计划及运行配置回归，强化 HTTP、角色、评审、并发、会话和审计断言。发布包包含源码、资产、全部测试、许可证及修改记录。

### 升级注意事项

旧快照没有新版本的内容摘要。升级前另存个人配置，保留原快照。新版本在恢复时按完整受管文件或技能目录检查冲突，遇到冲突会中止。外部 Magpie 程序的内部状态与进程被强制终止后的现场恢复不属于文件回滚范围。

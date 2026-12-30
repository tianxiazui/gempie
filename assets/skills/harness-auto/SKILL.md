---
name: harness-auto
description: 仅当用户显式调用 /harness-auto 时激活，禁止在普通对话中自动触发。启动本地 Harness 两级拆解、Magpie 探查、Codex 蜂群流水线与终审闭环。
disable-model-invocation: true
---

# Harness 极速协作编排

以下流程仅限当前用户显式调用 `/harness-auto` 的请求。历史调用、压缩摘要和任务单不续授权。Gemini 负责一级粗拆，Codex 负责二级微切片、施工、验证和评审，施工和增量验证由流水线托管。

接力使用 `handoff.mjs init --parent-task <原活动任务单 ID>`，共享累计裁判上限。单次终审遇阻即报告。收到 `JUDGE_BUDGET_EXHAUSTED` 后停止派发并交由人工裁决，禁止更名建单重试。

1. **Gemini 一级粗拆与前置证伪**。当前 Gemini 会话负责理解用户目标，并通过已部署的 Gemini `PreInvocation` Hook 接收 Codex 阶段回报。Gemini 用 `handoff repomap --dir <path>` 获取符号索引，输出模块边界、依赖关系、风险和候选文件，粗拆结果写入 `~/.gempie/runtime/plans/<task-id>-coarse-plan.md`，不直接生成可执行微切片。
   - **低成本/可逆改动**（明确 Bug 修复、局部小改）：直接完成粗拆并交给 Codex 二级拆解。
   - **高成本/难逆转或假设驱动需求**（大重构、技术选型、引入新依赖、未经实测的性能优化主张）：进入施工前先将主张改写为可证伪命题（预期改善指标、实测基线与不可退化底线），按最低成本阶梯核验（查代码与日志 → 测现有基线 → 限时最小验证），并在 `coarse-plan.md` 顶部写入唯一裁决行 `Verdict: adopt | adapt | reject | ask` 及实测依据。裁决为 `reject` 或 `ask` 时直接向用户报告事实并停止，不派发 Codex 施工。
2. **二次微切片 DAG 拆解**。结合符号索引和探查锚点划分互斥 Scope，按 L0 确定性直通、L1 `fast-coder` + `code-reviewer`（`--fast`）、L2 `dev-worker` 与深度 `code-reviewer` 分流。`fast-coder` 切片推荐 1 个主文件、净改 `≤150` 行、Spec `≤3KB` 且附精确行号锚点。涉及 `≥4` 个文件且接口契约已在 Plan 锚定时，按 `1 文件 1 切片` 将业务源码与独立测试文件拆为同批并行节点；单文件禁止拆并发写节点，净改 `≤20` 行的紧密关联小改不强拆串行链。优先使用 `nodes` + 精确 `deps` 替代整批同步等待的 `batches`；并发路数遵循 `GEMPIE_MAX_CONCURRENT`（默认 `10`，Luna 批次自动收口至 2–3 路）。只读探查按子系统拆 3–6 路并行，超大 Diff 按领域分路并行评审。预计单文件改动 `>200` 行或涉及核心状态机、并发池、多协议重逻辑时，继续重切片或显式改派 `dev-worker`。凡涉及多形态字符串/正则匹配或 Windows 批处理/信号边界，须在 Plan 阶段将边界等价类矩阵落为单测。生成 `dag.json` 后先跑 `pipeline --dry-run`，检查 `SLICE_TOO_COARSE` 与 `slice_warnings`。
3. **流水线托管与双红线**。派发前播报 `[调度] 子代理: <name> | 模型: <model> | Codex速率档位: <service_tier|N/A>`。运行 `codex-worker.mjs pipeline --task <id> --dag <dag.json> --auto-archive`，托管并发施工、`run-verify.mjs` 增量验证、`fast-coder` 原地自愈、`code-reviewer` 独立只读审查与归档。裁判四个维度均须达到 4 分，低于 4 分的维度须局部修复后重验；`attempt >= 2` 返工复审走单路锁定复核（仅复核既有阻塞清单与门禁，不重复发散全审）。单任务自修复最多 5 轮。连续 2 轮出现相同报错指纹时立即熔断，将状态写入 `<task>.state.json`，列出至少 2 个根因假设交人工裁决。严禁删改测试断言凑绿灯。
4. **终审拍板**。核验 `≤30 行` 的裁决简报及可复现的 Typecheck、Lint、单测命令和真实退出码。前端还须提供渲染截图与零 Console Error 的验证结果。交付附 `codex-worker.mjs stats` 按模型看板，`速度档位` 与 `实测速率` 分列，实测速率仅用 `t/s`。`输入`仅计未缓存的新输入，`输入`、`已缓存`、`输出`均以 `M` 为单位保留两位小数，省略 `Total` 列，末列 `缓存` 为加权命中率（%）。没有 Codex 调用时注明「无 Codex 用量」。

思考强度、速度与超时参数见同目录 `REFERENCE.md`。

## Gemini 实时回报格式

Codex 在关键阶段通过 Gemini `PreInvocation` Hook 向 Gemini 分发实时回报。每条回报固定包含“进展”“结果与原因”“处理结果”三段，结果和原因合并在同一段。回报不创建额外任务单，不阻塞执行，不要求 Gemini 接管 Codex 的二级拆解或代码修改。

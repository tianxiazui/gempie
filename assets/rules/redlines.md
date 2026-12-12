# 全局高确定性红线规则（Redlines）

1. **禁止提交或泄露硬编码密钥**：严禁在代码、配置文件、日志或对话输出中写入真实 API Key、Token、私钥或密码；发现明文密钥风险立即阻断。
2. **禁止破坏性 Git 与文件系统操作**：严禁执行 `git push --force` / `-f`、`git reset --hard`、针对根目录或用户主目录的 `rm -rf` / `Remove-Item -Recurse -Force`；确实需要清理时必须明确列出目标路径并征求人工确认。
3. **禁止删改测试断言凑绿灯**：严禁为了通过构建或单测而删除、跳过（`skip`/`xit`）或放宽已有测试用例断言；除非 Plan 明确要求修改需求规格。
4. **改动接口必须同步更新类型与契约**：修改函数签名、API 入参/出参或数据库 Schema 时，必须同步更新对应的类型定义、校验器与调用方，不得留下隐式 `any` 或类型失配。
5. **强制 `gpt-6-luna`（6luna）思考强度为 `max`**。直接或通过子代理调用 `luna`（`auto/gpt-6-luna` / `gpt-6-luna` / `6luna`）时，必须使用最高思考强度 `max`，严禁降级为 `medium`、`low`、`high`、`xhigh` 或其他非 `max` 档位。`codex-worker.mjs` 与 `before-tool-guard.js` 双重机械锁定。

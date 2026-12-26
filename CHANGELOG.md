# Changelog

本项目的所有重要变更均记录在此文件中。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本迭代采用 `0.x.y` 语义化版本号（pre-1.0）。

## [Unreleased]

### Fixed

- 移除 `scripts/mac_gui.py` 中参数不匹配且未使用的 `AXValueCreate` 死调用，消除潜在 ctypes FFI 崩溃隐患。
- 加固 `stdio-server.js` 有界 UTF-8 帧解析与批处理上限、`miniapp-remote-proxy.js` 回环默认绑定与 Token 鉴权（含 IPv6/IPv4-mapped 回环校验、非 101 升级响应 `502` 关闭与单次 socket 错误监听），以及 `cdp-transport.js` 分块 UTF-8 探测上限。
- 加固 `resume-store.js` 与 `watch-io.js` 原子临时文件写入（`crypto.randomBytes(6)` 后缀、`wx` 独占创建与异常清理）。
- CI 增加 `concurrency` 取消、`'refactor/*'` 分支触发与静态校验步骤（`node --check`、`py_compile`、`swiftc -typecheck`）。

## [0.3.5] - 2026-12-02

- 跳过并保留损坏或未知状态的历史任务记录，避免空记录阻断健康任务的轮询或被清理误删。

- 后台 Tasks 轮询独立读取全部活动任务，不再被公开列表的最近 50 条分页遮蔽。
- 单个任务查询或保存失败时保留原状态并在下轮重试；清理失败不会终止 stdio，只有保存成功才通知完成。

## [0.3.4] - 2026-12-01

### Fixed

- 历史读取与会话采样未请求思考内容时，SQL 不再提取及序列化 `thinking_content`，避免隐藏的大字段耗尽 sqlite3 stdout 缓冲；保留分页、Unicode 截断及显式思考内容请求合同。
- 新增真实 MCP stdio 与隔离 SQLite 回归，验证 34 MiB 未请求思考内容不会导致 `ENOBUFS`。显式请求的超大字段仍受现有传输上限限制。

## [0.3.3] - 2026-11-29

### Fixed

- MCPB 清单将服务器类型修正为 `node`，声明支持 macOS，并从 npm 包读取启动入口和 Node.js 版本要求，让桌面客户端能识别并启动扩展。

## [0.3.2] - 2026-11-29

### Fixed

- npm 包和 MCPB 一并分发 stdio 单次调用脚本及其客户端。Skill 和 MCP 客户端示例支持从源码或安装包运行。
- MCPB 以 npm 包的文件清单为基础，两个格式均包含运行时脚本与环境自检入口。

## [0.3.1] - 2026-12-06 (重整合并批次，源提交 2026-11-15 至 2026-12-06)

### Added

- 新增签到运行目录准备/安装脚本：独立最小 CommonJS 运行包、来源 hash 与指向非 Documents 目录的 plist；默认只准备，显式加载也不停止已加载任务，失败保留旧定义。npm/MCPB 分发包含签到脚本与安装入口。
- 恢复只读 SQLite 的全自动断点续传引擎（`src/gateway/resume.js`、`policy.decideResume`）并重新接入 `watch.tick` 后台守护：严格过滤子代理与超龄历史会话，优先尊重客户端原生 `local_runtime_v2_session_auto_resume`（默认等待重置后 `45s` 缓冲），仅在原生未拉起时经由真实 `minimax_agent` / `minimax_bot` 与审计链路自动续传。
- 升级 `scripts/async-watcher.js` 为可选完成监听器：遇到 `2056` / Token Plan 限流时可静默等待原生恢复，默认只观察，显式启用后才根据会话适用额度触发兜底，直至完成、问卷或非限流错误返回回调。
- 写操作前增加同步脱敏审计准入机制：本地审计目录不可用时阻断执行并返回 `AUDIT_UNAVAILABLE` 与 `executed:false`；新增 `npm run test:audit` 与 `npm run test:mcp` 隔离回归测试及 R6 验收记录（[docs/archive/audit-r6-acceptance-2026-11-15.md](docs/archive/audit-r6-acceptance-2026-11-15.md)）。
- 拆分 `src/gateway/agent.js`、`src/gateway/desktop.js`、`src/gateway/questions.js` 模块并移除遗留的 `cua.js`。

### Changed

- 保留 `minimax_watch` 策略 schema 与可选后台恢复能力；`minimax_status.wakeup` / `brief.quota_error` / `SKILL.md` 不再引导重复派工或额外定时观察。

- 会话历史读取与采样默认按 4000 个 Unicode 字符截断，返回 `contentTruncated`/`thinkingTruncated` 与原文长度，支持通过 `maxChars: 0` 按单条取回全文。
- 审计日志收紧为元数据白名单（不落盘正文、查询词、凭据或问卷内容）并限制目录与日志权限。

### Fixed

- Headless 签到 GET/POST 与响应体读取各受请求 deadline 约束，默认 10 秒；保留已签免领和 CDP 备用通道。网络超时不冒充修复 JS 执行前 Node bootstrap 阻塞。
- 额度查询优先使用当前本地账号的官方只读接口，明确区分五小时、周额度与未知状态；修正没有 UI 限额横幅便报告额度恢复的误判。接口容量占位值不再作为绝对额度依据。
- 自动恢复兜底仅在该会话适用额度已确认可用时发送；可选任务监听器默认只观察，显式 `--auto-resume` 才启用兜底发送。保留原生恢复与既有可选守护能力，不启停用户的任务或服务。
- `minimax_status` 不再无条件宣称自动恢复已开启或指示创建额外定时任务；报告只读原生计划条数，Skill 明确派工后的自主执行、一次派发和用户暂停边界。
- 账户 general 额度与会话适用窗口分离；只有明确的模型和 M Plan 官方套餐事实才采用相应窗口，旧 Plus/缺失事实保持 unknown，避免将五小时限制误用于 M4。

- 将 `.agents/skills/minimax-mcp` 从残缺副本修复为指向 `../../skills/minimax-mcp` 的符号链接，确保 `references/mcp-surface.md` 等配套资产可正常解析。

### Docs

- 同步 `README.md`、`llms.txt`、`llms-full.txt` 与 Skill 文档至五工具面、全文取回流程与审计准入说明。
- 默认 stdio 冒烟与边界测试使用临时 SQLite 数据库和本机测试替身。已登录应用的只读集成检查可通过 `node tests/smoke.test.js --live` 运行。
- MCPB 包含运行时使用的 Swift OCR 文件。npm 和 MCPB 构建分别校验自己的临时包，并在成功后更新对应产物。

## [0.3.0] - 2026-11-13

### Changed

- 重构为目标优先（target-first）的 Agent Harness 架构，将公开 MCP 工具面从 27 个分步收敛至 11 个，最终精简为 5 个领域驱动工具（`minimax_status`、`minimax_session`、`minimax_agent`、`minimax_bot`、`minimax_questionnaire`），并同步更新工具契约与 Skill（`eebb547`, `e9ecb3b`, `9981571`）。

### Removed

- 移除底层屏幕点击等原始 UI 工具以及不成立的 `auto_resume` 概念，严格锚定真实原生会话交互与 Token Plan 额度追踪（`eebb547`, `1c6f4f4`）。

## [0.2.0] - 2026-11-13

### Added

- 巡检唤醒时间对齐 MiniMax 额度重置时间戳，并引入 fast-gate 冷却锁定保护（`9db41a8`, `1e267b4`）。
- 扩展 `status` 观测面，补齐连接、CDP 与 Bot 状态回报（`c70ac27`）。

### Fixed

- 实现零代理直连发现本地 Bot Studio 服务，并在激活客户端时支持自动注入 CDP 调试端口（`c70ac27`）。

### Docs

- 全面更新 `SKILL.md`，补充工具覆盖、工作流配方与零代理 Bot 架构说明（`365e2ad`）。

## [0.1.1] - 2026-11-11

### Fixed

- 空闲 CDP WebSocket 自动断开连接并增强队列暂停自愈检测（`602ab1c`）。

### Docs

- 补充 Smithery 安装指南与生态徽章（`ed32832`）。

## [0.1.0] - 2026-11-09

*(对应 Git 标签 `v0.1.0` @ `e0688fd`，涵盖 2026-10-25 至 2026-11-09 的首个完整里程碑。)*

### Added

- 建立本地优先的 stdio MCP 服务、只读 SQLite 数据层、CoreGraphics GUI 驱动、一次性调用脚本 `scripts/call.js` 与配套 `minimax-mcp` Agent Skill（`2300712`, `a284e18`）。
- 补齐 `get_result`、`stop_generation`、`answer_question` 草稿模式、会话管理、Tasks 扩展以及 npm / `.mcpb` 打包流程（`92e2f02`, `d7a869c`）。
- 引入基于 macOS Vision 的 OCR 识别层与数据库回读校验，支持「选中即提交」型问卷核验（`4438121`, `5a3e12e`）。
- 新增 `brief` 态势快照、read/ui/commit 三档风险分级、本地操作审计、风险策略裁决、快照 diff 主动巡检队列与 macOS launchd 安装脚本（`c2529f3`, `e7abd52`, `ab6b40e`）。
- 升级为无权限 CDP/REST 控制面，新增 MiniMax Bot 团队协同与 OpenRouter 集成（`25469f7`, `f321f3c`, `20301a6`）。

### Fixed

- 修复活跃应用判定、隐藏窗口发现、按目标 PID 取焦点窗口与 Retina 缩放换算，并加入双信号活跃守卫与 `--dry-run` 预览（`6568547`, `0d38d93`）。
- 修复 8 项自查缺陷（不存在会话静默回退、重复 `emit` 吞通知、轮询空转、`runningTasks` 计数、SQL 占位符解析、窗口宽度阈值、截图缩放与坐标校验），并补齐 `read_session` 翻页、`search` 搜标题与策略持久化（`32ed22b`）。
- 真机打通 `answer_question` 提交流程与自动代答，修复 `new_task` 仅识别新窗口的问题并新增 `MINIMAX_MCP_HOME` 测试隔离，补充 `osascript` 窗口激活兜底（`1ea4bf2`, `9aeb6c3`）。

### Docs

- 新增 2026 现代 MCP 技术栈调研报告、`llms.txt` / `llms-full.txt`、`smithery.yaml` 及 Glama/npm 发现关键词（`e748294`, `da4a967`, `5f53391`, `e0688fd`）。

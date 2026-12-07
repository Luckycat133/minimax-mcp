# 额度与恢复行为修正验收

日期：2026-12-06，北京时间。实现版本：0.3.1，工具契约版本仍为 1。

## 结果

- `minimax_status` 可在 CDP 离线时通过已登录账号的官方只读接口取得通用文本额度；五小时与周额度分别报告，未知值保持 `null`。
- 本轮真实 stdio 查询返回 `source:official-api`、五小时剩余 0%、周剩余 13%。这是观测时点的账户通用额度，不是每个模型的可用性判决，也没有取得绝对套餐容量或逐请求扣费账单。
- 独立复核后，将 general 观测与会话 eligibility 分离。逐会话使用明确模型、官方会员 `subscription_type` 与档位选择窗口；只有明确 M Plan 时才按 M4/Scale 仅周规则判断。旧 Plus 或缺失事实保持 unknown，不把 general 五小时限制自动用于 M4。只读实测当前会员字段为 `token_plan` / `Plus` / `311002`，对 M4 的会话 eligibility 返回 unknown，未发起推理。
- 无限额横幅不再被视作已恢复；2056 不再被解释为周额度耗尽。API 返回值经白名单投影，不返回凭证、会员原始对象、API Key 或容量占位字段。
- 状态查询不再要求创建一次性定时器或宣称守护已运行。原生恢复计划计数只读，不触发 wake/retry/compact。
- `async-watcher` 默认只观察。显式 `--auto-resume` / `autoResume:true` 保留兜底能力；已知该会话适用额度可用才允许发送，并沿用原生恢复缓冲和审计路径。已有 `watch` 持久策略及签到功能未修改。内部已验证、绑定目标的 session-scoped 额度注入仍兼容；未绑定会话的裸布尔值不能充当适用性证据。

## 检查

| 命令/检查 | 结果 |
| --- | --- |
| `node --test tests/quota.test.js` | 15/15，退出 0；含 M Plan M4、Scale、旧 Plus/缺失上下文、两个地区请求链和 observer/resume 分支 |
| `node tests/edge.test.js` | 29/29，退出 0；包括显式跨重置续传和未知额度零发送 |
| `node tests/contract.test.js` | 契约与版本一致性通过，退出 0 |
| `node tests/session-output.test.js` | 隔离 SQLite/stdio 字符预算检查通过，退出 0 |
| `npm run test:logic` | policy 34/34、questionnaire 15/15、OCR 13/13，退出 0 |
| `npm run test:audit` | 7/7，退出 0；隔离数据目录和假 Bot gateway |
| `node tests/control.test.js` | 隔离 CDP/SQLite/Bot HTTP fixture 通过，退出 0 |
| `npm run doctor` | 6/6，退出 0 |
| `quick_validate.py skills/minimax-mcp` | 通过，退出 0 |
| `npm pack --dry-run --json` | 补齐签到入口后为 44 项；gateway、监听器、签到和 Skill 都在清单；未写归档 |
| CHANGELOG 日期/版本脚本 | 0.3.1/2026-12-06 为首个发布段落，所有日期倒序，package 与服务版本一致；历史已发布段落保留 |
| 真实 MCP stdio `minimax_status({includeBrief:false})` | `isError:false`、服务版本 0.3.1、官方额度与原生计划计数返回成功 |

没有运行会读取用户 Bot 对话的完整 `tests/smoke.test.js`；只针对本次改变做了真实只读 status 验证。没有向真实 MiniMax 模型/Bot 发送任何推理、重试、续传、压缩或唤醒请求。单元测试中的发送仅进入隔离假 gateway。

## 运行状态边界

只读检查发现，当前全局 `com.minimax-mcp.watch` 与 `com.minimax.daily-checkin` 已是 enabled、loaded，与 12 月 4 日暂停快照不同。本轮没有启停或重新安装这些服务，没有改持久策略，也没有改用户当前 mmx 会话。不能把这次工具改动描述为恢复了签到或守护。

《亲爱的艾丝特实况》七个已知 native 根会话及 33 个后代均无 active 状态、无原生恢复计划。根会话为五个 idle、剪辑与 QC 两个 error。全局返回的一条恢复计划不属于这些会话，未读取其正文。watch-state 保留项目历史 ID；tasks.json 未发现这些项目 ID。全局 watch 策略仍为 act、允许所有会话；这不是项目专属任务。

## 文档专员限制

尝试按现有维护约定调用 `claude-subagent --agent changelog-versioner`，但保存的默认路由返回：`API Error: 400 openrouter/nvidia/nemotron-3.5-super-vl:free is not a valid model ID`，退出 1。没有更改全局模型设置。版本、README、Skill 契约说明与 CHANGELOG 改由当前执行方同步；历史发布段落保留。

此实现未做第三方发布、模型切换、套餐或全局服务变更。CN 官方接口已实测；EN 路由和错误降级仅由隔离 fixture 覆盖。官方接口变化或本地账号不唯一时返回 unknown，不承诺自动恢复。

独立复验关闭此前 P2：general 额度不再用于所有模型的统一兜底门槛。明确的覆盖局限是，新 M Plan 会员字段组合目前只有 fixture 验证，没有真实 M Plan 账号实测；当前真实旧 Plus 账号在模型/旧计划适用性证据不足时，额外 watch 的兜底发送将保持 unknown、不发送。显式参数仍存在不等于旧账号全自动兜底已被真实验证。客户端原生恢复没有被修改或停用。

窗口适用性依据在本日重新核对的 [M Plan 官方用量说明](https://platform.minimax.cn/docs/m-plan/usage-rules) 与 [Token Plan 老用户安排](https://platform.minimax.cn/docs/m-plan/token-plan-notice)。后者保留旧权益，不能用新档位规则替代旧 Plus 的未知细节。当前已有代码的原 Unreleased 记录已并入 0.3.1，包含本次包实际承载的合法改动；0.3.0 及更早发布段落未改。

## 签到安装耐久性追加检查

只读检查确认生产 LaunchAgent 当前指向 `~/.local/share/minimax-mcp/checkin-runtime/scripts/auto-checkin.js`，沿用此前临时恢复副本；仓库原来没有签到 installer，npm/MCPB 也未分发该脚本。原 headless GET/POST 没有请求 deadline。生产副本 SHA-256 为 `6404767f691a904ba6e6e4ff3fa3152914b7c1a3a06e223633d05ea650fd99b8`，与本次修改后的源文件不同：本轮没有部署或改写该副本。

补充 `scripts/install-checkin-agent.js`：默认只生成 `~/.local/share/minimax-mcp/checkin-runtime/<内容hash>/` 的独立包和 plist 候选；含签到脚本、CDP、当前本地 quota 依赖、最小 CommonJS package 与来源文件 hash。入口和 WorkingDirectory 指向独立包；不依赖 Documents 源目录在后台可读。默认不写 LaunchAgents，也不加载任务。只有显式 `--load` 才对不存在的任务 bootstrap 并回读；已加载任务直接拒绝替换，不 bootout、不清除 disabled 标记，失败恢复原 plist。若 bootstrap 返回成功而验证读取失败，状态未知，应先检查，不声称任务未加载。

`auto-checkin.js` 中 GET 与 POST 各使用独立的 10 秒 AbortSignal deadline，覆盖响应体读取；保留已签免领、只查状态不领取及 CDP 备用通道。网络 deadline 只在 JS 开始执行后生效，不能修复 Node 执行前的 Documents 父 package.json 读取阻塞；后者由独立运行目录解决。

验收：`npm run test:checkin` 6/6、契约 20/20、`git diff --check` 均退出 0；独立复核同样通过，无新增 P2 及以上问题。测试仅使用临时 HOME、localhost HTTP 和 mocked launchctl：真实本地 HTTP 证明 GET/POST/body 卡住会超时；删除模拟 Documents 源目录后仍可加载独立包；已加载和 bootstrap 失败分支保留旧定义。npm dry-run 44 项包含两个签到入口及其本地依赖。未真实安装或重载 launchd、未真实签到、未发模型请求、未更改当前 mmx/服务或运行库。

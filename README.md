# minimax-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)
[![Glama](https://glama.ai/mcp/servers/Luckycat133/minimax-mcp/badge)](https://glama.ai/mcp/servers/Luckycat133/minimax-mcp)

`minimax-mcp` 是 macOS 上 MiniMax Code 的本地 stdio MCP 服务和 Agent Skill。它提供会话检索、任务调度、Bot Studio 对话、问卷和额度状态。会话数据从 MiniMax 的 SQLite 运行时库只读获取，原生会话的定向控制通过 Chrome DevTools Protocol（CDP）完成。

0.3.5 的后台任务观察覆盖全部活动任务；短暂数据库或落盘失败保留待处理状态，不会报告假完成或中断 stdio。未发布加固项（见 `CHANGELOG.md` `[Unreleased]`）涵盖 `scripts/mac_gui.py` 清理冗余 `AXValueCreate` 声明、stdio 帧长度上限与 UTF-8 边界校验、代理环回/令牌鉴权与响应上限，以及原子临时落盘。

## 工具

| 工具 | 用途 |
| --- | --- |
| `minimax_status` | 查看应用、数据库、CDP、额度和待处理事项。 |
| `minimax_session` | 列出或采样最近会话，读取历史，搜索标题和消息。 |
| `minimax_agent` | 激活窗口、预览或发送指令、查询回复、打开新任务、停止轮次。 |
| `minimax_bot` | 打开 Bot Studio、查看名册、读写对话、取消或恢复轮次、回答卡片。 |
| `minimax_questionnaire` | 查看待答问卷、预览推荐答案、提交选项。 |

历史读取与会话采样默认每条文本最多 4000 个 Unicode 字符，截断会带 `contentTruncated`/`thinkingTruncated` 和原长度。全文取回用同一 `sessionId`、`limit:1`、`before:消息id+1`、`maxChars:0`，核对返回消息 ID；思考字段另加 `includeThinking:true`。这不影响 `minimax_agent` 的最终结果。 未请求思考内容时，数据库查询不再提取该字段，避免隐藏的大字段撑满传输缓冲；显式请求的超大正文或思考内容仍受现有 32 MiB sqlite3 输出上限约束。

常用参数和旧调用的迁移方式见 [MCP 工具面](skills/minimax-mcp/references/mcp-surface.md)。会话、Bot 和问卷的工作流见 [MiniMax MCP Skill](skills/minimax-mcp/SKILL.md)。

`minimax_status.quota` 优先读取当前本地账号的官方只读额度接口，分别报告五小时和周额度、来源及观测时间。`isLimited:null` 表示无法确认；没有界面限额横幅不表示额度已恢复，2056 也不证明周额度耗尽。账户 general 观测与会话模型适用性分开：兜底恢复只有在模型及官方套餐事实明确时才选择该会话适用窗口；旧 Plus 或缺失事实保持 unknown。状态查询不创建定时器、不恢复任务；已有原生恢复由客户端负责。可选 `async-watcher` 默认只观察，显式 `--auto-resume` 才允许已授权且会话额度已确认的兜底续传。派工后让执行方自主推进，仅围绕实际阻塞和结果验收沟通。

## 安装与配置

需要 macOS、Node.js 22+、Python 3、SQLite 3，以及已登录的 [MiniMax Code](https://agent.minimax.cn/)。

```sh
git clone https://github.com/Luckycat133/minimax-mcp.git
cd minimax-mcp
npm run doctor
```

在支持 `mcpServers` 的客户端（如 Claude Desktop 或 Cursor）中添加以下配置，将脚本路径替换为本机的绝对路径。若客户端找不到 `node`，在 `command` 中填写 Node.js 的绝对路径。

```json
{
  "mcpServers": {
    "minimax-mcp": {
      "command": "node",
      "args": ["/path/to/minimax-mcp/mcp-server.js"],
      "env": {
        "MINIMAX_PYTHON": "python3",
        "MINIMAX_SQLITE_BIN": "sqlite3",
        "MINIMAX_MCP_HOME": "/path/to/isolated-home",
        "MINIMAX_DB_PATH": "/path/to/isolated-home/mm.db"
      }
    }
  }
}
```

在本机使用 `npm link` 或全局安装 npm 包后，客户端的 PATH 能找到 `minimax-mcp` 时，可直接使用 [MCP 配置示例](skills/minimax-mcp/assets/mcp-client-config.json)。

只调用一次工具时，可在源码根目录运行以下命令。若已把该包安装为当前项目的 npm 依赖，先执行 `cd "$(npm root)/minimax-mcp"`。

```sh
node scripts/call.js minimax_session '{"query":"example","limit":1}'
```

从仓库根目录运行以下命令可启用 CDP，脚本在端口未启用时会重启 MiniMax Code。默认端口为 `9223`，就绪后可在 `minimax_status` 的 `cdp.online` 字段确认。

```sh
node scripts/launch-with-debug.js
```

## 调用与验证

每日签到可用 `npm run checkin:prepare` 准备独立运行目录和 plist 候选。脚本及其本地依赖复制到 `~/.local/share/minimax-mcp/checkin-runtime/<内容hash>/`，带最小 CommonJS `package.json` 和来源 SHA-256，launchd 入口和工作目录均不再指向 Documents 仓库。该命令不加载或启停服务；只查看规划用 `node scripts/install-checkin-agent.js --dry-run`。

明确需要安装新签到任务时运行 `npm run checkin:install`：仅对未加载的任务执行 bootstrap 并回读验证，已有任务保持原样，不自动停旧或清除 disabled 标记。沿用每日 00:05、09:00、两小时补查和 RunAtLoad 日程。网络 GET/POST 各有 10 秒超时；这只约束 JS 执行后的网络等待，不能修复 Node 执行前的 Documents 读取阻塞。准备配置、加载任务与实际签到成功是不同状态，成功以真实回执为准。

先通过 `minimax_session` 获取已有会话的完整 `sessionId`。发送前可用 `minimax_agent` 的 `preview:true` 检查目标和守卫状态。默认 `send:false` 只填写草稿，实际发送需显式传 `send:true`。服务端从 SQLite 核对消息，确认后返回 `sent:true`、`verified:true` 和 `messageId`。将该消息 ID 作为 `afterMessageId` 查询本轮结果。若返回 `sent:null`，先读取目标会话确认。

原生会话控制需要 CDP 已连接。用 `minimax_agent({action:"activate"})` 将窗口切到前台。停止时传 `sessionId`，可用发送回执的 `messageId` 作为 `afterMessageId` 锁定该轮。运行库确认后返回 `stopped:true`。问卷默认返回题目和推荐答案，提交前打开目标卡片并传 `preview:false` 和 `force:true`。

用 `minimax_bot({action:"open"})` 启动 Bot Studio 实时连接。写入需传具体的 `target`，读历史时可用 `source` 判断数据来源。控制动作的审计记录位于 `~/.minimax-mcp/audit.jsonl`。

执行发送、提交答案等写操作前，MCP 会同步写入脱敏准入记录。收到 `AUDIT_UNAVAILABLE` 和 `executed:false` 时，修复本地审计目录后再调用。读取、预览和原生停止仍可用。若回执包含 `audit.state:"outcome-unavailable"`，按原回执与历史核对结果后再决定是否重试。

在 MiniMax Code 已登录的 Mac 上，从仓库根目录运行 stdio MCP 冒烟测试和只读基准。基准记录 MCP 调用耗时。

```sh
npm run test:mcp
node tests/benchmarks/all-tools-benchmark.js
```

用 `npm run test:audit` 在临时目录运行审计准入与脱敏回归。测试使用隔离的 stdio 服务和 loopback Bot 替身。

## 后台巡检

可用 macOS launchd 按默认 5 分钟间隔运行巡检。巡检记录状态变化，并按本地策略处理会话和待答问卷。报告和审计保存在 `~/.minimax-mcp/`。遇到额度限制，通过 `minimax_status` 查看可用的重置时间，再决定何时继续任务。

```sh
node scripts/install-watch-agent.js --dry-run
node scripts/install-watch-agent.js
node scripts/install-watch-agent.js --uninstall
```

## 文档、更新日志与许可证

- 文档索引：[docs/README.md](docs/README.md)
- 变更记录：[CHANGELOG.md](CHANGELOG.md)
- 许可证：[MIT](LICENSE)

运行 `npm run pack:npm` 或 `npm run pack:mcpb` 可在 `dist/` 生成对应安装包，两种格式可同时保留。MCPB 扩展面向 macOS，要求 Node.js 22 或更高版本，使用 stdio 与桌面客户端通信。

`npm test` 使用临时数据运行回归和 stdio 冒烟。验证已登录桌面应用时，单独运行 `node tests/smoke.test.js --live`。

---
name: minimax-mcp
description: "Inspect MiniMax Code (MCode) status and quota, read native sessions, dispatch tasks, or collaborate with Bot Studio on macOS via minimax-mcp."
---

# MiniMax Code Controller (`minimax-mcp`)

`minimax-mcp` is invoked headlessly via Node without mounting permanent MCP tools (zero idle context tax):

```bash
/Users/jack/.local/bin/node -e '
  require("/Users/jack/Documents/DevProjects/minimax-mcp/mcp-server")
    .callTool("<tool_name>", <json_args>)
    .then(r => { for (const c of r.content || []) console.log(c.text); });
'
```

| Tool | Purpose |
| :--- | :--- |
| `minimax_status` | App/CDP status, active tasks, native pending recovery count, and sourced five-hour/weekly quota (`isLimited:true/false/null`). |
| `minimax_session` | Search sessions (`{query, limit}`), read history (`{sessionId, limit, before, maxChars: 0}`), or sample recent activity (`{perSession: 2}`). |
| `minimax_agent` | Activate window (`{action:"activate"}`), send task (`{sessionId, message, send:true}` or `{newSession:true, message, send:true}`), poll result (`{action:"result", sessionId, afterMessageId, timeoutSeconds:60}`), or abort (`{action:"stop", sessionId}`). |
| `minimax_bot` | Open/query Bot Studio (`{action:"open"}` / `{target:"剪辑师", limit:5}`), send (`{action:"send", target, text, clientMessageId}`), or answer Bot cards (`{action:"answer", target, messageId, answers}`). |
| `minimax_questionnaire` | List pending cards (`{}`) or submit answers (`{requestId, selections, preview:false, force:true}`). |

## Execution Rules

1. **Direct Dispatch**: When the user asks you to dispatch a task or reply in MiniMax, pass `send: true` directly (no extra `preview: true` confirmation round-trip). Use `preview: true` only when self-checking an uncertain target before sending.
2. **Handle Truncation**: Default history truncates at 4000 chars (`contentTruncated: true`). Re-read a specific message in full with `{sessionId, limit: 1, before: messageId + 1, maxChars: 0}` (`includeThinking: true` if needed).
3. **Config Boundary**: Never copy or symlink external IDE skill directories into `~/.minimax/` (`skills.external.enabled` is intentionally `false`). Full tool contracts live in [mcp-surface.md](references/mcp-surface.md).
4. **Audit Admission**: Sends, answer submissions and Bot writes require a writable audit log. With `AUDIT_UNAVAILABLE` and `executed:false`, repair the audit directory first. Read-only previews and native stop remain available. With `audit.state:"outcome-unavailable"`, use the original receipt and session history to determine the result.
5. **Quota evidence**: Read `quota.source`, `observedAtMs`, and the separate `windows.fiveHour` / `windows.weekly`. `isLimited:null` means unknown; an absent UI banner is not evidence of recovery. Error `2056` establishes that a request was restricted, not which window is exhausted. The `general` boolean describes those account windows; session recovery separately requires the session model and verified plan applicability. Under explicitly identified M Plan terms, M4 uses weekly quota and Scale uses weekly quota for all text models; legacy Plus/Max/Ultra and missing plan/model facts remain unknown. See the dated [official rules](https://platform.minimax.cn/docs/m-plan/usage-rules) and [legacy-plan notice](https://platform.minimax.cn/docs/m-plan/token-plan-notice). Do not turn missing/zero capacity placeholders into a package-size estimate or an unknown applicability into permission to resume.
6. **Dispatch, then let the executor work**: Send the objective, relevant context and acceptance criteria once. Intervene for actual blockers, necessary clarification or result acceptance. Read status/history when needed; do not spend model requests on repeated guidance, "continue" loops or activity checks. A timeout or uncertain receipt calls for checking the original operation, not redispatching it.
7. **One recovery owner**: Existing native recovery plans belong to the MiniMax client. `recovery.nativePendingPlans` reports observed rows; it does not prove a watcher/daemon is running or authorize recovery. Do not add an observer, schedule, daemon, fallback send or wake request merely because a task was dispatched or hit a limit. Respect user pauses; tool maintenance does not authorize resuming Bots or their schedules.
   - The optional `scripts/async-watcher.js <sessionId> --after <messageId>` can provide a completion callback when requested and no existing controller already does so. It observes by default. Only explicit `--auto-resume` enables the fallback sender, which also requires confirmed quota availability for that session's applicable windows and yields to native plans first. The existing `watch` daemon remains an optional controller; installation/enabling is a separate action, not a dispatch requirement.

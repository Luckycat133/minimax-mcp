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
| `minimax_status` | App/CDP status, active tasks, and quota (`quota.resetAtMs` / `waitSeconds`). |
| `minimax_session` | Search sessions (`{query, limit}`), read history (`{sessionId, limit, before, maxChars: 0}`), or sample recent activity (`{perSession: 2}`). |
| `minimax_agent` | Activate window (`{action:"activate"}`), send task (`{sessionId, message, send:true}` or `{newSession:true, message, send:true}`), poll result (`{action:"result", sessionId, afterMessageId, timeoutSeconds:60}`), or abort (`{action:"stop", sessionId}`). |
| `minimax_bot` | Open/query Bot Studio (`{action:"open"}` / `{target:"剪辑师", limit:5}`), send (`{action:"send", target, text, clientMessageId}`), or answer Bot cards (`{action:"answer", target, messageId, answers}`). |
| `minimax_questionnaire` | List pending cards (`{}`) or submit answers (`{requestId, selections, preview:false, force:true}`). |

## Execution Rules

1. **Direct Dispatch**: When the user asks you to dispatch a task or reply in MiniMax, pass `send: true` directly (no extra `preview: true` confirmation round-trip). Use `preview: true` only when self-checking an uncertain target before sending.
2. **Handle Truncation**: Default history truncates at 4000 chars (`contentTruncated: true`). Re-read a specific message in full with `{sessionId, limit: 1, before: messageId + 1, maxChars: 0}` (`includeThinking: true` if needed).
3. **Config Boundary**: Never copy or symlink external IDE skill directories into `~/.minimax/` (`skills.external.enabled` is intentionally `false`). Full tool contracts live in [mcp-surface.md](references/mcp-surface.md).
4. **Audit Admission**: Sends, answer submissions and Bot writes require a writable audit log. With `AUDIT_UNAVAILABLE` and `executed:false`, repair the audit directory first. Read-only previews and native stop remain available. With `audit.state:"outcome-unavailable"`, use the original receipt and session history to determine the result.
5. **Autonomous End-to-End Wait & Auto-Resume (No Manual "继续" Loops)**: Never manually loop on `"继续"` or push wakeup chores onto the user when MiniMax quota exhausts (`quota.isLimited === true`, error `2056`).
   - **Async Task Completion Watcher**: After dispatching a task via `minimax_agent`, run `/Users/jack/.local/bin/node /Users/jack/Documents/DevProjects/minimax-mcp/scripts/async-watcher.js <sessionId> --after <messageId>` in the background. It silently tracks the turn, waits across `2056` quota resets, respects MiniMax's native `local_runtime_v2_session_auto_resume` grace period first, triggers `resume.autoResume` fallback only if native auto-resume did not revive the session, and wakes you **once** with `TASK_FINISHED` (`QUESTION_PENDING` if a decision card appears, or `TASK_ERROR` on non-quota failures).
   - **Daemon Watch + Schedule Fallback**: Keep `com.minimax-mcp.watch` (`scripts/watch-tick.js`) enabled for unattended background auto-resume across restarts. If an async background watcher cannot stay running across a long reset window, read `wakeup.wakeAfterSeconds` from `minimax_status` and use `schedule` as a one-shot wakeup fallback.

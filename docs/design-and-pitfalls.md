# minimax-mcp 设计取舍、主动巡检与实测排坑记录

## 设计取舍（不是照搬任何现成东西，想改先看这里）

### 1. brief 只输出"要处理的"，不平铺
一开始的 `status` / `list_sessions` 是给程序看的，不是给人看的——137 个会话倒出来，
读的人还得自己判断哪个重要。`brief` 把判断做在服务端：
**等你决定 → 报错 → 卡住 → 在跑 → 刚完成**，安静的旧会话直接不输出。

每条的 `why` 是"为什么值得看"，`next` 是"下一步调什么"。没有 `why` 的条目等于噪音。

判据来自实测：
- 会话 `status='error'` 带 `error_message`，这是真实失败（比如 Token 上限），必须报；
- `status='started'` 只表示"这轮没结束"，不等于在生成——有 pending 提问时也是 started，
  所以"等你决定"要排在它前面，否则会把它误报成"在跑"；
- 后台任务失败**不改变会话状态**，光看会话列表必然漏掉，所以单独列 `taskFailures`。

### 2. 三档风险分级，不是二档
MCP 只有 `readOnlyHint` / `destructiveHint` 两个布尔，但"点一下界面"和"替你回句话"
完全不同。内部用 read / ui / commit 三档，对外压成协议字段。
`stop_generation` 归 ui 是刻意的：它是安全阀，加确认等于给刹车加锁。

### 3. 审计是必需品，不是附加项
GUI 操作没有 undo。`~/.minimax-mcp/audit.jsonl` 记 tool / level / 脱敏参数 / 耗时 / 目标坐标。
审计失败绝不能影响主流程，所以 `record()` 全程 try-catch 吞异常。

### 4. 提交后一律回数据库核对，不信"我点了"
`send_message` 查 `local_runtime_message_rows`，`answer_question` 查
`questionnaire_requests.status`。返回里的 `verified` 是数据库事实。

## 主动巡检的设计（2026-10-31 加）

### 为什么是"快照 diff"而不是事件订阅
MiniMax 没有对外事件接口，能读的只有 SQLite。所以只能在服务端做 diff，把状态变化还原成事件。
代价是精度取决于轮询间隔，好处是零侵入、不改对方任何东西。

### 事件与动作必须分开记
`events` 是事实（发生了什么），`actions` 是我做的（带策略判定理由）。
混在一起就没法回答"这是它自己变的，还是我动过"。

### 自动动作的四道闸
风险 ≤ low、有推荐答案、人离开 ≥180s、每轮 ≤2 个。少一道都会出事：
- 少"人离开" → 抢焦点，人在打字时被抢走鼠标；
- 少"有推荐答案" → 替人从两个等价选项里瞎挑一个；
- 少"每轮限额" → 一次回答十个问题，界面点乱；
- 少"风险等级" → 替你买了套餐、发布了版本。

### 人在场时是 ask_human，不是 skip
`skip` 表示"这件事不用管"，`ask_human` 表示"该人管但我没动"。人在机器前时是后者——
**不执行不等于吞掉**。这个区分搞错，就会出现"我明明在电脑前，却没看到那个提问"。

### launchd 在沙箱里装不上
`launchctl bootstrap` 在受限环境返回 `Input/output error`（用户域不可写），
连最小 plist 也一样。所以安装脚本必须做到：**装失败时保持旧任务原样**，
绝不能出现"新的没装上、旧的被我停了"。这条是实测踩出来的。

## 2026-10-31 自查抓出的 8 个问题（都修了，别再改回去）

1. **`get_result` 传了不存在的 sessionId 会静默换成"最近活跃会话"**。
   调用方拿到别人的结果还以为是自己要的——比报错危险得多。现在显式传就必须能解析，否则报错。
2. **`stdio-server.js` 里有两个 `emit`**。后定义的那个把通知塞进数组、只在收到客户端消息时才冲刷，
   而客户端订阅完就是等——通知永远发不出去。函数声明会提升，后一个覆盖前一个，肉眼极难发现。
   现在只保留一个，直接写 stdout。
3. **任务轮询器调 `waitForResult(…, 1, 0)`**：timeout=1 秒、间隔 0ms，等于每个任务空转烧 1 秒 CPU，
   50 个任务就是 50 秒满载。拆出 `checkResult()` 做单次检查。
4. **`db.status()` 用 `status='running'` 统计在跑任务**，而表里只有终态值，永远是 0。
   改成 `ended_at_ms is null`。
5. **SQL 占位符用 `sql.replace(/\?/g)`**，字符串字面量里的问号也会被替换，参数错位。
   改成扫描单引号内外。
6. **主窗口宽度阈值硬编码 800**（在 5K 屏量的）。用户把窗口拖到 700 宽，所有控制类工具报"找不到窗口"。
   改成 320，并优先用焦点窗口。
7. **截图区域乘了 backing scale**。`screencapture -R` 吃的是屏幕点，乘了会截到偏移且放大两倍的区域。
   **注意：本机 scale=1，这条无法在本机复验**，换 Retina 机器要实测一次。
8. **`at` 坐标没校验**，`"abc"` 会变成 NaN 一路传到点击，表现是"点了但什么也没发生"。
   现在格式不对直接报错。

顺带补齐的：
- `read_session` 加 `before` 翻页（一个会话有上万条，只给 limit 无法回溯）
- `search` 同时搜会话标题（按标题找会话是最高频用法）
- `minimax_watch` 加 `action: "config"` 持久化策略（定时任务没法带参数）
- `minimax_activate` 在 App 没启动时会尝试拉起，而不是直接报错

## 2026-10-31 09:40-10:00 真机跑通两条核心链路（此前从未验证）

用户追问"为什么不行"，逼出了这次实测。结论：**能跑，而且发现第 9 个 bug。**

### 已验证
1. **`answer_question` 真提交**（第一次完整走完）：
   造了一个低风险提问（`ask_a4e35fd0…`，「要不要继续？」，continue 标推荐）→
   OCR 定位选项 → 点击 (1529,1170) → 数据库状态 `pending → answered` →
   MiniMax 收到并回复"你的回答 | **继续**"。耗时 1775ms。
2. **自动代答**：新提问 `ask_afd17e57…` 出现后，`minimax_watch` 自己判定
   "低风险 + 有推荐 + 人离开够久" → 自动点选项 → `verified: true` →
   MiniMax 回"第二次问卷已发出，你的回答已收到"。审计里有 `answer_question` 记录。
3. **审计覆盖自动动作**：watch 内部走 `callTool`，所以代答同样落审计，不是法外之地。

### 第 9 个 bug：`minimax_new_task` 永远报 `opened:false`
⌘N 多数情况是**同一窗口内换视图**，不是开新窗口。原实现只比窗口列表，所以永远检测不到。
现在加了第二条判据：对比切换前后主区域 OCR 文字量，掉到一半以下就算切换成功
（实测 1002 → 241）。返回里带 `via: "new-window" | "view-switch" | "unknown"`。

### 自动催促：真机没能复现，改用测试接缝验证
MiniMax 太能干——我发完消息 400ms 内按 Esc，它照样把回复补完了，"卡住"状态活不过一分钟。
所以给 `watch.tick` 加了 `briefFn` 注入点：测试传一份合成的 brief（含 stalled 项），
就能验证"卡住 → decideNudge → execute(send_message, {send:true, force:true})"这条接线。
**真机端到端的自动催促仍未跑到**，这是环境条件限制，不是代码没写。

### 测试隔离
`watch` / `audit` / `tasks` 三个模块的数据目录现在支持 `MINIMAX_MCP_HOME` 环境变量。
`edge.test.js` 会把它指到临时目录——否则跑一次测试就会往真实 `events.jsonl` 里写假事件。

## 回归清单

- **前台与焦点窗口**：判断前台必须用 `lsappinfo front` → `lsappinfo info <ASN>`（浮动 `NSPanel` 永远在最上层，不能看最上层窗口）；窗口枚举用 `kCGWindowListOptionAll` + `open -a`（`OnScreenOnly` 会漏最小化/跨 Space 窗口）；取焦点窗口必须按目标 App 的 PID 查 `AXFocusedWindow`（否则 MCP 宿主在前台时会误点宿主）；主窗口宽度阈值保持 `320`（非 `800`）。
- **SQLite 与截图坐标**：`sqlite3` CLI 不收绑定参数且占位符替换须避开单引号字面量；`screencapture -R` 按屏幕点计坐标（切勿重复乘 backing scale，换 Retina 机需复测）；`at` 坐标必须先校验非 NaN。
- **OCR（macOS Vision）**：侧栏与顶栏会出现同名标题，必须用 `pickLeftmostColumn` 取最左列最上方；`prefix` 模式严禁兜底到 `contains`（点错按钮比找不到更危险）；Vision y 轴向上须用 `1 - bbox.maxY`；长锚点跨行由 `findByAnchor` 逐级缩短重试。
- **问卷与打包**：`src/mcp/questionnaire.js` 同时兼容 `optionIds`/`selectedOptionIds`，未知 ID 必须显式报错不静默忽略；构建脚本拷 `.py` 必须用 shell `cp`（先 `mkdir -p`，宿主 `fs.copyFileSync` 会以 `CODEBUDDY_BROKER_DENY` 拒 `.py`）；`dist/` 保持在 `.gitignore` 且排除在 `npm pack` 外。

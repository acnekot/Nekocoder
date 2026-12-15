# nekocoder

Windows 上的 Agentic Coding Harness CLI：流式 Markdown 终端界面、折叠式工具卡片、彩色 Diff 预览、`Esc` 打断与排队纠偏、400k KV-Cache 友好上下文引擎（L1–L7 分层提示词 + 320k 软预警 + 400k 自动压缩归档）、8 个核心编码工具 + 渐进式 Skills + MCP Client、**任务委派与 PR 式审阅**（隔离 worktree、hunk 级接受/拒绝、评论/要求修改/interdiff、冲突三选项、蜂群协作），以及原生 Windows Computer Use 驱动 `win-gui-driver.exe`。

零运行时依赖：纯 TypeScript ESM（Node 直接原生运行 `.ts`），C# 驱动为独立 Sidecar（JSON-RPC 2.0 over stdio）。

---

## 环境要求

- Windows 10/11
- Node.js **>= 22.18**（利用原生 TypeScript type stripping；已在 v26.14.0 上验证）
- .NET 10 SDK（仅重新构建驱动时需要）与 **.NET 10 Desktop Runtime**（运行驱动需要）

## 快速开始

```powershell
# 安装开发依赖并创建 workspace 链接（运行时无第三方依赖）
npm install

# 交互式 TUI（当前目录为工作区）
npm run nekocoder

# 或者直接调用入口
node packages/cli/src/index.ts --help
```

也可 `npm link` 后全局使用 `nekocoder` 命令（root `package.json` 的 `bin` 指向 `packages/cli/src/index.ts`）。

首次启动会在 `~/.nekocoder/` 生成默认 `config.json`、`NEKO.md`、`skills/`、`sessions/`、`bin/`。填入 API Key 后即可使用：

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
# 或写入 ~/.nekocoder/config.json 的 providers.anthropic.apiKey
```

---

## 使用方式

```bash
nekocoder                          # 启动交互式 TUI（默认当前目录为工作区）
nekocoder -p "修复登录超时"         # 非交互单次任务模式（Headless / 脚本集成）
echo "解释这个仓库" | nekocoder -p  # 从 stdin 读取任务
nekocoder --resume                 # 选择并恢复历史会话
nekocoder --resume <session-id>    # 直接恢复指定会话
nekocoder --gui                    # 启动时直接激活 Windows Computer Use 工具集
nekocoder --plan                   # 以只读规划模式启动
nekocoder task list                # 离线管理当前仓库的委派任务（list/show/diff/comment/resume/merge/reject/clean）
nekocoder -p "重构并跑测试" --tasks --output-format json   # headless 允许主 agent 委派任务，结束后等待并输出 JSON
```

| 选项 | 说明 |
| :--- | :--- |
| `-p, --print [prompt]` | 非交互单次任务模式；省略 prompt 或传 `-` 时从 stdin 读取任务 |
| `--resume [id]` | 恢复最近一次会话，或指定 session id |
| `--gui` | 启用 Windows Computer Use 工具（5 个 `computer_*` 原语） |
| `--plan` | 以只读规划模式 (PLAN) 启动：屏蔽写入与危险命令 |
| `-m, --model <alias>` | 使用 `config.models` 中的模型别名（默认 `config.defaultModel`） |
| `-y, --yolo` | 自动批准所有非阻断操作（跳过审批，谨慎使用） |
| `--tasks` | 非交互模式启用任务委派工具（`task_create` 等），主回合结束后等待所有后台任务结束 |
| `--merge <policy>` | 非交互模式结束后的自动合并策略：`never`（默认）\| `clean`（仅预演干净且 verify 通过的任务）\| `all`（无条件合并，需 `--yolo`） |
| `--swarm[=plan-only]` | 自动确认蜂群计划并创建任务；`--swarm=plan-only` 只把计划输出到 stderr，不创建任务 |
| `--output-format <fmt>` | 输出格式：`text`（默认）\| `json` \| `stream-json` |
| `--cwd <dir>` | 指定工作区目录（默认当前目录） |
| `--no-color` | 禁用 ANSI 颜色 |
| `-h, --help` / `-v, --version` | 帮助 / 版本号 |

**Headless 模式**：文本流直接输出到 stdout；工具卡片、压缩进度、提示与错误输出到 stderr。退出码：`0` 正常结束，`1` 出错或被拒，`2` 参数错误，`3` 主回合成功但存在失败/冲突/超时的后台任务，`130` 被 `Ctrl+C` 中断。非交互模式下权限门默认拒绝需要审批的操作（`-y` 全部放行）。

- `--output-format json` / `stream-json`：stdout 只输出 NDJSON。`stream-json` 逐事件输出（子任务事件带 `taskId` 字段扁平化，不包含截图 base64）；两种模式最后一行都是结果对象 `{ "type": "result", "result": "<主 agent 最终文本>", "sessionId", "usage", "costUsd", "tasks", "stopReason" }`，其中 `usage` / `costUsd` 已计入所有子任务，`tasks` 为任务信息数组。
- 使用 `--tasks`（或 `--swarm`）时任务停留在 `review` / `conflicted` 等状态供事后审阅，可用 `nekocoder task ...` 离线处理；`--merge=clean` 会跳过 verify 失败或合并预演冲突的任务。

### TUI 布局

```text
────────────────────────────────────────────────────────────────────────────
nekocoder v0.1  |  Model: claude-sonnet (claude-sonnet-4-5)  |  Ctx: 42.3k / 400k (Cache 94%)
Mode: [NORMAL]  |  GUI: [OFF]  |  Workspace: D:\projects\demo (main*)
────────────────────────────────────────────────────────────────────────────
> 请帮我重构 auth.ts 的 token 刷新逻辑并跑测试

▸ [read_file] src/auth.ts (L1-180) ··· 12ms ✓
▸ [grep] "refreshToken" (6 matches) ··· 18ms ✓

✎ 提议修改 src/auth.ts (+14 / -8)
  @@ -42,6 +42,10 @@
  - if (token.expired) return null;
  + if (token.expired) return await refreshWithLock();

  [y] 允许本次  [a] 本会话自动允许编辑  [n] 拒绝  [e] 附带修改意见
────────────────────────────────────────────────────────────────────────────
> 输入指令，/ 查看命令，Esc 中断当前生成，Shift+Tab 切换模式
```

- **快捷键**：`Enter` 发送 · `Esc` 中断当前生成（独立按键 40ms 超时判定）· 生成中可先输入纠偏指令并回车排队，当前生成结束后自动发送 · `Shift+Tab` 在 `NORMAL → AUTO-EDIT → PLAN` 间切换 · `↑/↓` 历史 · `Ctrl+C` 清空输入 / 中断生成 / 连按两次退出 · `Ctrl+D` 空输入退出（有任务在运行时先弹出确认）· `Ctrl+L` 重绘 · 滚动正文：`PageUp/PageDown` 翻页、鼠标滚轮 3 行、`Shift+↑/↓` 1 行、`Ctrl/Alt+↑/↓` 3 行（上滚时状态栏显示 `↕ 上滚 N 行`；选择和复制文本请按住 `Shift` 拖拽）· `/` 命令补全弹窗（`Tab` 补全，`↑/↓` 选择，`Esc` 关闭）。
- **任务快捷键**：`Ctrl+T` 任务面板 · `Ctrl+R` 审阅（当前任务或最早待审阅任务）· `Ctrl+B` 蜂群看板 · `Ctrl+Y` 处理任务审批 · `Alt+1..9` 直接打开第 N 个任务的实时视图 · `Ctrl+X` 在任务视图中取消/中断正在查看的任务（先确认）。头部第二行实时显示 `Tasks N▶ N⏸ N✓`（运行 / 待审阅或阻塞 / 已合并）。
- **实时 Thinking**：流式 `thinking_delta` 实时渲染（`✻` 前缀、暗色斜体、行尾 `▍` 光标，最多保留最近 400 行并提示折叠）；正文开始输出后思考内容仍保留在回答上方。
- **审批**：`[y]` 允许本次 · `[a]` 本会话自动允许编辑 · `[n]` 拒绝 · `[e]` 附带修改意见（行编辑器支持光标移动与中文输入）。
- **工具卡片**：`▸ [name] summary ··· 12ms ✓/✗`；`edit_file` 显示彩色 Diff；失败显示错误摘要；GUI 截图显示 `[截图 WxH · path]`；历史恢复的卡片显示 `已归档`。

### 内置斜杠命令

| 命令 | 功能 |
| :--- | :--- |
| `/plan` | 切换只读规划模式（屏蔽写/危险命令，先输出方案再动手） |
| `/gui on \| off` | 动态开启或关闭 Windows Computer Use 工具集（默认关闭，按需激活） |
| `/compact [焦点]` | 手动触发一次上下文压缩（可附带保留重点） |
| `/model [name]` | 查看或切换当前模型：无参数时打开选择器并实时从网关拉取模型列表（无需重启）；也可直接输入已配置别名或网关模型 id |
| `/resume` | 浏览并恢复 `~/.nekocoder/sessions/` 中的历史会话 |
| `/cost` | 展示本会话 Input / Output / Cache Hit Token 与估算费用（含各任务明细） |
| `/clear` | 清空当前上下文开启新会话 |
| `/tasks` | 打开任务面板（同 `Ctrl+T`） |
| `/task <id>` | 打开指定任务的实时视图 |
| `/task new <标题>` | 手动新建一个 edit 任务并以标题作为目标，随后可在实时视图中发消息补充要求 |
| `/task cancel <id>` / `/task retry <id>` / `/task clean` | 取消任务 / 用同一份 brief 重建任务 / 清理已结束任务的 worktree 与过期记录 |
| `/review [id]` | 打开 PR 式审阅界面（默认最早待审阅的任务） |
| `/merge <id>` | 不进审阅界面直接合并任务（自动预演，冲突不改主工作区） |
| `/reject <id>` | 拒绝任务并清理它的 worktree |
| `/swarm <目标>` | 让主 agent 先用 `swarm_plan` 出蜂群计划，经你确认后创建角色任务 |
| `/board` | 查看蜂群共享黑板、成员与发给 lead 的消息（同 `Ctrl+B`） |
| `/help` | 查看快捷键与命令说明 |

---

## 任务委派与 PR 式审阅

主 agent 可以把独立的工作拆成**后台任务**交给子 agent 执行；每个任务在隔离的 git worktree 中修改代码、自动提交并进入 **review**，由你像审阅 PR 一样按 hunk 接受/拒绝、评论、要求修改，最后合并或拒绝。子 agent 永远不能直接改主工作区，也不能自行合并。

### 工作流概览

1. 主 agent 调用 `task_create`（或你输入 `/task new <标题>`）创建任务。brief 必须自包含：`goal`、`context`、`acceptance`、`constraints`，可选 `mode: edit | readonly`、`model`（不同任务可混用不同供应商的模型）、`scope`、`depends_on`。
2. edit 任务在 `<configDir>/wt/<repoKey>/<taskId>/` 创建 worktree（分支 `neko/t/<id>`），从当前 `HEAD` 或脏工作区快照（`baseRef: "snapshot"`）分出；非 git 目录自动退化为 `<configDir>/shadow/<repoKey>` 影子 git 仓库（超过 `shadowMaxFiles` 文件时只允许 readonly 任务）。可按配置 `copyIgnored` 复制被忽略文件、`linkDirs` 链接目录、`setup` 预执行初始化命令。
3. 子 agent 被硬隔离在 worktree 内：越界路径编辑、越界 shell cwd、指向主工作区的 git 重定向参数都会被权限门拒绝。需要审批的操作在 TUI 中进入**非模态审批收件箱**，不阻塞主对话；`-y` / `--yolo` 时全部放行。
4. 子 agent 调用 `task_report` 汇报后，任务自动 commit、生成每轮补丁 `round-N.patch` 与累计补丁 `cumulative.patch`，并运行可选 `tasks.verify` 命令，状态进入 `review`。没调用 `task_report` 就结束回合时自动从最后一条回答合成报告并标记风险。
5. 你在审阅界面检查报告与 diff，按 hunk 接受/拒绝或评论，可直接合并，也可请求修改进入下一轮（同一子会话、同一 worktree）。任务记录持久化在 `task.jsonl`，进程退出/崩溃后重启：未完成任务标记为 `interrupted` 可续跑，其余保持原状态，可离线用 `nekocoder task ...` 管理。

### 工具

- **主 agent 侧**（仅主 agent 可见）：`task_create`、`task_status`、`task_wait`、`task_message`、`task_cancel`、`task_diff`、`task_comment`、`swarm_plan`。
- **子 agent 侧**：`task_report`（summary / files_changed / tests / open_questions / risks）、`task_ask`（向父会话/用户提问）、`board_post`、`board_read`、`send_message`（蜂群内）。
- **计量**：子任务的 usage 与费用实时累加到父会话的 `/cost`、头部统计和 `--output-format json` 的 `usage` / `costUsd`；子会话带 `parentSessionId` / `taskId`，不会出现在 `/resume` 列表中。

### TUI 视图与按键

头部第二行显示 `Tasks N▶ N⏸ N✓`（运行中 / 待审阅或阻塞 / 已合并），有待审批或待审阅时高亮。状态变化以 `[任务 <id>] state · title — summary` 提示写入主对话记录。

**任务面板（`Ctrl+T` / `/tasks`）**：按蜂群分组列出所有任务（id、状态、标题、轮数、模式、增删行、文件数、费用、verify 徽章、stale 标记）。`↑/↓` 或 `j/k` 选择 · `Enter` 打开实时视图 · `r` 审阅所选任务 · `b` 打开蜂群看板 · `Esc` 返回。

**任务实时视图（`Enter` / `/task <id>` / `Alt+1..9`）**：显示该子 agent 的思考摘要、助手输出和工具卡片（`▸ [name] summary ··· 用时 ✓/✗`），带状态徽章、轮数、模式、stale、verify、蜂群角色与冲突文件提示。底部输入框直接发消息给子 agent（`task_message`：推进、纠偏、补要求）。`Ctrl+R` 审阅 · `Ctrl+X` 取消任务（先确认）· `PgUp/PgDn`/滚轮滚动 · `Esc` 返回主对话。

**审阅界面（`Ctrl+R` / `/review [id]`）**：左栏文件列表（状态符号 `✓` 全接受 / `✗` 全拒绝 / `◐` 部分 / `·` 未定，含 `+a −d`），右栏当前文件彩色 diff；头部显示任务状态、轮数、verify、stale、蜂群、最新 `task_report`（摘要、测试结果、风险、开放问题）与评论。

| 按键 | 作用 |
| :--- | :--- |
| `Tab` | 切换焦点：diff hunk 级 ↔ 文件列表（文件列表中的 `a`/`x` 对整个文件生效） |
| `j/k` 或 `↑/↓` | 在当前焦点内移动（hunk 或文件）；`n/p` 切换文件（循环） |
| `a` / `x` | 接受 / 拒绝当前 hunk（或整个文件），再按一次清除为未定；决定实时显示在状态行，`s` 或离开时持久化 |
| `c` | 对当前文件/hunk 添加评论（`Enter` 保存，`Esc` 取消） |
| `r` | 要求修改：把未解决评论 + 被拒绝的 hunk 发给同一子会话开始下一轮；没有未解决评论且没有被拒绝的 hunk 时会提示先评论或拒绝 |
| `m` | 合并（按当前接受/拒绝决定过滤补丁，自动预演；冲突时不改主工作区并显示冲突选项） |
| `i` | 切换本轮 interdiff（只读，默认在 `round > 1` 时显示）与累计 diff |
| `z` | 展开/折叠超过 2000 行 diff 的文件 |
| `f` / `y` / `d` | 仅 `conflicted` 状态：跟进主线 / 我自己解决（把带冲突标记的补丁应用到主工作区）/ 放弃任务（拒绝） |
| `Esc` | 保存决定并返回主对话；评论输入中时 `Esc` 取消评论 |

- **多轮修改**：每轮产生新的 `round-N.patch` 与新的 `task_report`；旧轮评论自动标记为 outdated 折叠显示，interdiff 只显示上一轮到本轮的变化。
- **冲突三选项**（主工作区始终保持未改动，直到你选择）：`f` 让子 agent 把当前主线 HEAD 合入自己的 worktree、解决冲突并重新 `task_report`（直接推进一步，推荐）；`y` 把含冲突标记的补丁应用到主工作区由你手动解决（需再次确认）；`d` 放弃并清理任务。
- **verify 与 stale**：`tasks.verify` 在任务 worktree 中、子 agent 汇报后执行，结果显示为 `verify:pass/fail` 徽章（失败不阻止进入 review）；其他任务合并后修改了某任务涉及的文件时标记为 `stale`，提示可能需要 `f` 跟进主线。

**任务审批收件箱**：子 agent 需要权限时（无 `--yolo`）不弹模态框，只在状态行显示 `⏸ <id> 想运行 <命令> · Ctrl+Y 处理`（工具请求显示 `请求 <tool> ...`）。按 `Ctrl+Y` 打开审批弹层：`[y] 允许本次` · `[t] 本任务内允许` · `[a] 本会话允许此类命令` · `[n] 拒绝` · `[e] 附带修改意见`（`Esc` 拒绝）。任务结束/取消/被拒绝时其排队审批自动拒绝。

**蜂群看板（`Ctrl+B` / `/board`）**：显示蜂群成员及状态、共享黑板帖子（`[时间] from #topic` + 正文）、发给 lead 的消息；`↑/↓`/`PgUp/PgDn`/滚轮滚动，`Esc` 返回。

**退出与取消**：`Ctrl+D` 在输入为空时退出；若有任务正在运行会先确认「退出会中断它们，下次启动可以续跑」；`Ctrl+C` 在主对话中的行为不变；`Ctrl+X` 在任务视图内取消正在查看的任务（review/conflicted 任务会提示改用 `/reject` 或审阅界面放弃）。

### 蜂群（Swarm）

`/swarm <目标>` 让主 agent 调用 `swarm_plan` 制定多角色计划（roles 含 `name`、`brief`、`owns` 文件 glob、`depends_on`、`mode`、`model`）。计划会校验依赖环与 `owns` 重叠，展示给用户确认后才创建任务（TUI 弹确认，`--swarm` 自动确认，`--swarm=plan-only` 只输出计划）。蜂群任务共享黑板与消息（`board_post` / `board_read` / `send_message`、发给 lead 的收件箱），有并发上限 `swarm.maxAgents`，依赖任务在 `unblockOn`（`merged` 或 `review`）达成后解锁。

### 合并策略与 `nekocoder task`

审阅界面按 `m`、`/merge <id>` 或 `nekocoder task merge <id> [--strategy <s>]` 合并。策略来自 `tasks.mergeStrategy`（默认 `apply`）：

| 策略 | 行为 |
| :--- | :--- |
| `apply`（默认） | 过滤后的补丁 `git apply --3way` 应用到主工作区并暂存，**不提交**；支持部分 hunk 接受/拒绝 |
| `apply-commit` | 同 `apply`，随后自动 commit |
| `merge` | `git merge --no-ff --no-edit neko/t/<id>`，生成合并提交；要求主工作区干净且全部 hunk 被接受 |
| `squash` | `git merge --squash neko/t/<id>`，改动暂存待你提交；同样要求主工作区干净且没有拒绝的 hunk |

合并前总是先做 `git apply --3way --check` 预演（或策略对应的合并）：不干净时返回 `conflicted`、记录冲突文件、**不修改主工作区**；成功后清理 worktree（`keepBranches: true` 时保留分支）并对其余任务做 stale 检测。所有 hunk 都被拒绝时无法合并。

```powershell
nekocoder task list [--json]                     # 列出当前仓库的委派任务（离线读取 task.jsonl）
nekocoder task show <id> [--json]                # 状态/文件/费用/报告/评论/决定
nekocoder task diff <id> [--round N] [--inter]   # 累计 diff / 第 N 轮 diff / 轮间 interdiff
nekocoder task comment <id> --file F --line L [--hunk H] "内容"
nekocoder task resume <id> [说明] [--yolo]       # review/conflicted: 按未解决评论+被拒绝 hunk 请求修改；
                                                 # interrupted/failed/blocked/queued: 发消息续跑；等待到稳定后打印结果
nekocoder task merge <id> [--strategy apply|apply-commit|merge|squash]
nekocoder task reject <id> [--reason 原因]       # 拒绝并清理 worktree
nekocoder task clean                             # 清理已结束任务的 worktree 与超过 cleanupDays 的记录
```

`task` 子命令不调用模型（`resume` 除外，它会驱动子会话运行），exit code：`0` 成功，`1` 失败/任务不存在，`2` 用法错误，`merge`/`resume` 遇到冲突或最终任务仍失败/冲突时为 `3`。`task list/show/diff/...` 会自动按任务记录的 `repoRoot` 定位主工作区，因此可在任意目录管理其它仓库的任务。

### 配置

`config.json` 中与任务相关的字段（`tasks` 还可在项目 `.nekocoder/settings.json` 中按字段覆盖）：

```jsonc
{
  "tasks": {
    "maxConcurrent": 2,              // 同时运行的任务数
    "baseRef": "head",               // head（当前 HEAD）| snapshot（含未提交改动）
    "copyIgnored": [".env"],         // 复制进 worktree 的 gitignored 文件
    "linkDirs": ["node_modules"],    // 链接进 worktree 的主工作区目录
    "setup": ["npm ci"],             // 子 agent 启动前在 worktree 中执行的命令
    "verify": "npm test",            // 汇报后在 worktree 中执行的验证命令（结果作为徽章）
    "mergeStrategy": "apply",        // apply | apply-commit | merge | squash
    "preReview": false,
    "mcpAllowlist": [],              // 允许子任务看到的 MCP 服务器名称（空 = 子任务不加载 MCP）
    "keepBranches": false,           // 合并/拒绝后保留 neko/t/<id> 分支
    "cleanupDays": 30,               // clean 清理已结束任务的记录期限（天）
    "shadowMaxFiles": 20000,         // 影子 git 模式允许的最大文件数
    "defaults": { "maxTurns": 40, "timeoutMin": 60 }
  },
  "swarm": { "maxAgents": 4, "maxMessagesPerTask": 50, "unblockOn": "merged" }
}
```

### 存储布局

```text
<configDir>/
├── tasks/<repoKey>/<taskId>/
│   ├── task.jsonl               # 状态机、brief、报告、评论、决定、用量、合并记录（append-only）
│   └── patches/round-N.patch, cumulative.patch, merge.patch
├── tasks/<repoKey>/swarm-<id>.jsonl   # 蜂群黑板
├── tasks/<repoKey>/inbox/<task>.jsonl # 点对点消息 / lead 收件箱
├── wt/<repoKey>/<taskId>/       # git worktree（分支 neko/t/<taskId>）
└── shadow/<repoKey>/            # 非 git 目录的影子仓库
```

---

## 配置

配置目录默认为 `~/.nekocoder/`，可用环境变量 **`NEKOCODER_HOME`** 覆盖。

```text
~/.nekocoder/
├── config.json          # 默认模型、Provider/API Key、权限、上下文与 GUI 参数、MCP 服务器
├── NEKO.md              # 全局用户规则（注入 L3）
├── skills/              # 全局技能目录（仅索引元数据，按需 load_skill 读取 SKILL.md）
├── sessions/            # <session_id>.jsonl + screenshots/ + tmp/
├── tasks/               # 委派任务记录 task.jsonl、补丁、蜂群黑板与消息
├── wt/                  # 任务隔离 worktree
├── shadow/              # 非 git 目录的影子 git 仓库
└── bin/win-gui-driver.exe (+ .dll / .runtimeconfig.json / .deps.json)

<project_root>/
├── NEKO.md              # 项目级规则（优先级 NEKO.md > AGENTS.md > CLAUDE.md）
└── .nekocoder/
    ├── settings.json    # 项目级命令白名单、ignore、model、gui、MCP 配置
    └── skills/          # 项目专属技能
```

### `config.json` 主要字段

```jsonc
{
  "defaultModel": "claude-sonnet",
  "models": {
    "claude-sonnet": {
      "provider": "anthropic",
      "model": "claude-sonnet-4-5",
      "maxTokens": 16000,
      "contextWindow": 400000,
      "pricing": { "inputPerM": 3, "outputPerM": 15, "cacheReadPerM": 0.3, "cacheWritePerM": 3.75 }
    }
    // 内置别名：claude-sonnet / claude-opus / gpt / gemini；可自由新增
  },
  "providers": {
    "anthropic": { "type": "anthropic", "baseUrl": "https://api.anthropic.com", "apiKeyEnv": "ANTHROPIC_API_KEY" }
    // type: anthropic | openai | gemini；也可直接写 apiKey（或 apiKeyEnv 指定环境变量）
  },
  "permissions": {
    "mode": "normal",                 // normal | auto-edit | plan
    "autoApproveEdits": false,
    "shellWhitelist": ["..."]         // 默认只读白名单 + 自定义前缀
  },
  "context": { "softLimit": 320000, "hardLimit": 400000, "hotTailTokens": 36000, "keepRecentScreenshots": 3 },
  "gui": { "enabled": false, "driverPath": "", "maxLongEdge": 1280, "overlay": true, "settleMs": 350, "autoPauseOnHuman": true, "humanMoveThresholdPx": 20 },
  "maxTurns": 60,
  "pricing": { /* 可选：按模型别名覆盖计费 */ },
  "ignore": ["..."],
  "mcpServers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_TOKEN": "..." }, "enabled": true }
  }
}
```

### 环境变量

| 变量 | 作用 |
| :--- | :--- |
| `NEKOCODER_HOME` | 覆盖配置目录（默认 `~/.nekocoder`） |
| `NEKOCODER_API_KEY` | 通用 API Key 覆盖（也可用 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` 等，及按别名的 `<NAME>_<ALIAS>`） |
| `NEKOCODER_BASE_URL` | 覆盖当前 Provider 的 Base URL（中转/代理） |
| `NEKOCODER_PROVIDER` | 覆盖当前 Provider 类型 |
| `NEKOCODER_MODEL` | 使用别名名，或直接指定上游模型 ID（自动创建 `custom` 别名） |

### 动态模型发现（热更新）

打开 `/model` 选择器时会立即显示 `config.models` 中的别名，同时在后台向当前 Provider 的网关请求可用模型列表（Anthropic 风格 `/v1/models`、OpenAI 兼容 `/models`、Gemini `/v1beta/models`），返回后直接合并进当前选择器，无需重启。

- 网关新增/下线的模型，重新打开 `/model` 即可看到（每次打开都实时拉取；网关不可用或不支持 `/models` 时只显示已配置别名）。
- 列表中与已有别名指向同一上游模型的条目会自动去重；其余显示为「`<provider> · 网关模型 · ctx … · 显示名`」。
- 选中未配置的网关模型时自动以模型 id 为别名切换，并把该别名写回 `~/.nekocoder/config.json` 的 `models`（仅合并该键，其它配置原样保留），之后 `/model <别名>`、`--model`、`--resume` 都可继续使用。
- `/model <name>` 在别名不存在时也会到网关的实时模型列表里查找（按 id、大小写不敏感 id 或显示名）。
- 网关模型没有内置价格，初始费用统计为 $0.00，可在 `config.json` 的 `pricing` 中按别名补充单价。
- Anthropic 的 `baseUrl` 可写裸域名（`https://api.anthropic.com`）或带 `/v1` 的网关地址（如 `http://127.0.0.1:3425/v1`），程序会自动拼出正确的 `/v1/messages` 与模型列表地址。

### 工具与权限

- **编码与编排工具（默认常驻）**：`read_file`、`glob`、`grep`（L0 自动放行，只读并发）；`edit_file`、`write_file`（L1 审批 / auto-edit）；`run_shell`（L2 白名单 / 审批）；`spawn_subagent`（隔离只读调研子代理）；`todo_write`；以及按需加载的 `load_skill`。
- **MCP**：`config.json` 或 `.nekocoder/settings.json` 中的 `mcpServers` 会在启动时拉起并发现工具，以 `mcp__<server>__<tool>` 暴露。
- **入口截断**：大文件读取分段（800 行 / 40KB），长命令输出保留头尾并将完整日志落盘到会话临时目录，截图长边限制 `<= 1280px`。
- **权限安全**：只读 shell 白名单对每个由 `&&` / `||` / `;` / `|` / `&` / 换行拆出的片段逐一匹配，并拒绝含重定向（`>` `<`）、命令替换/子表达式（`$()`、反引号、括号）、变量展开（`$VAR`、`%VAR%`）的片段，防止 `echo *` / `git status*` 被注入或重定向绕过；`read_file`/`glob`/`grep` 与 `cat *` 等白名单 shell 命中敏感路径（`.env`、`~/.ssh`、`~/.nekocoder/config.json`、`/etc/shadow` 等）时不会自动放行，而是要求确认并显示警告；Plan 模式下直接拦截。
- **子代理中断**：`Esc` 的中止信号会透传给运行中的 `spawn_subagent` 子代理，立即取消其流式请求与工具调用。

### 400k 上下文引擎

- **L1–L7 提示词排布**（最静态 → 最动态）：L1 静态系统提示词 → L2 固定顺序工具 Schema → **B1** → L3 规则（NEKO.md）+ Skills 索引 → **B2** → L4 追加式对话历史与工具结果（Append-Only 直到 400k）→ **B3** 滑动缓存 → L5 按需加载的 SKILL.md、L6 `<environment_context>` 动态环境快照、L7 用户输入 + `<system_reminder>`。
- **四级水位**：`0–320k` 只追加不改写（最大化 KV-Cache 命中）；`320k–400k` 软预警，在 L7 注入收敛提醒；`>= 400k` 自动压缩：
  - 保留热尾（最近约 36k tokens + 最近 3 张关键截图）；
  - 冷头提炼为结构化交接单（`<handoff_summary>`），旧截图坍缩为文本轨迹；
  - 以 `[L1 + L2 + L3 + 交接单 + 热尾]` 重建消息数组并写入新的缓存断点；压缩前原始消息完整保留在 `sessions/<id>.jsonl` 不删除。
- **Overflow Guard**：本地估算 + 每轮 API 真实 `usage` 双向校准；超限先截断单条工具输出再强制压缩。
- 头部 `Ctx: X / 400k (Cache N%)` 实时显示上下文占用与 KV-Cache 命中率。

---

## Windows Computer Use（`win-gui-driver.exe`）

独立原生 Sidecar，JSON-RPC 2.0 over stdio（NDJSON），由 `packages/core/src/gui/driver-client.ts` 拉起。启用方式：`nekocoder --gui` 或交互中 `/gui on`。

| 工具 | 说明 |
| :--- | :--- |
| `computer_screenshot` | 截取显示器（默认主屏 `display=0`）；DXGI Desktop Duplication + BitBlt 回退；PNG 长边缩放至 `<=1280px`；可选 `region`（逻辑坐标无损裁剪）与 `with_uia`（前台窗口简化 UIA 控件树） |
| `computer_mouse` | `move / click / double_click / right_click / middle_click / drag / scroll / down / up`；坐标 `norm_1000`（默认）或逻辑/物理像素；返回 `visual_changed` 与 `settle_ms` |
| `computer_keyboard` | `type`（ASCII 走 `KEYEVENTF_UNICODE`，中文/非 ASCII 走剪贴板粘贴并恢复文本内容）、`key`、`hotkey` |
| `computer_window` | `list / focus / restore / maximize` |
| `computer_wait` | 等待 UI 动画/加载（0..60000ms），默认随后返回截图（`screenshot_after=false` 可跳过） |

### 安全与可靠性

- **DPI**：进程 Per-Monitor Aware V2，窗口几何使用 DWM 扩展边框。
- **真人礼让**：全局低级鼠标/键盘钩子；忽略带 `LLMHF_INJECTED`/`LLKHF_INJECTED` 标记的自身注入事件，只响应真实（非注入）输入；检测到真人鼠标移动（≥ `gui.humanMoveThresholdPx`，默认 20 物理像素，可按鼠标 DPI 调整）、按键或点击时立即取消进行中的动作、释放已按下的键/鼠标并发出 `event.user_interrupt` 通知，Agent 暂停并提示接管。
- **急停开关**：`Ctrl+Alt+Pause` 全局热键 → 立即暂停并取消一切动作（`event.hotkey_kill`），需 `/gui off`→`on` 或恢复后继续。
- **Overlay**：置顶、点击穿透、不抢焦点的分层窗口，红色圆角框（ACTIVE）或琥珀色框（PAUSED）；鼠标/键盘/窗口动作时自动显示，约 1.5s 后自动隐藏，也可由 `overlay` 方法显式控制。
- **UIPI 提权检测**：目标窗口属于管理员进程而驱动未提权时返回 `{"ok":false,"elevated_blocked":true}`，不注入任何输入。
- **不卡键**：`SendInput` 全程记录按下的键/按钮，在暂停、停止、急停与退出时紧急释放。

### 构建与安装驱动

```powershell
npm run build:driver        # dotnet build drivers/win-gui-driver/WinGuiDriver.csproj -c Release
npm run install:driver      # 复制到 ~/.nekocoder/bin/（或 %NEKOCODER_HOME%\bin）
node scripts/install-driver.mjs --build   # 强制先构建再安装
```

驱动查找顺序：`config.gui.driverPath` → `<configDir>/bin/win-gui-driver.exe` → `~/.nekocoder/bin/win-gui-driver.exe` → 仓库 `drivers/win-gui-driver/bin/{Release,Debug}/net10.0-windows/`。

当前构建为 **framework-dependent**（需要 .NET 10 Desktop Runtime）。如需自包含 NativeAOT 二进制，安装 MSVC 生成工具后在 `drivers/win-gui-driver/` 运行 `.\publish-aot.ps1`。协议与行为细节见 [`drivers/win-gui-driver/README.md`](drivers/win-gui-driver/README.md)。

---

## 项目结构

```text
nekocoder/
├── packages/
│   ├── core/                       # 纯运行时内核（无 UI 依赖）
│   │   └── src/
│   │       ├── loop/agent-loop.ts  # Turn 状态机、并发只读/串行写入、Abort、事件流
│   │       ├── prompt/             # L1–L7 组装器、Cache 断点、规则/技能/环境信息
│   │       ├── context/            # Token 估算、入口截断、400k Auto-Compaction
│   │       ├── llm/                # Anthropic / OpenAI / Gemini 统一流式适配与重试
│   │       ├── tools/              # coding（8 工具）+ tasks（task_create 等）+ gui（5 工具）+ skills + registry
│   │       ├── tasks/              # TaskManager、TaskStore、worktree/影子 git、补丁与 hunk 过滤、brief 模板
│   │       ├── security/           # L0–L3 权限分级、命令白名单、敏感路径保护、任务隔离
│   │       ├── session/            # JSONL 持久化、resume、费用统计
│   │       ├── gui/driver-client.ts# win-gui-driver JSON-RPC 客户端
│   │       ├── mcp/client.ts       # stdio MCP Client
│   │       └── config.ts           # 配置加载、合并与环境变量覆盖
│   └── cli/                        # 终端交互层
│       └── src/
│           ├── tui/                # screen / line-editor / keys / blocks / approval / picker / app-tui
│           │                       # task-panel / task-view / review-view / board-view / task-views
│           ├── render/             # Markdown 与彩色 Diff 渲染
│           ├── commands/slash.ts   # 斜杠命令解析、补全与帮助
│           ├── task-cmd.ts         # nekocoder task 子命令
│           ├── headless.ts         # -p 非交互模式（--tasks / --merge / --swarm / --output-format）
│           ├── args.ts / app.ts / index.ts
├── drivers/win-gui-driver/         # C# .NET 10 Windows 原生驱动 Sidecar
├── scripts/install-driver.mjs      # 安装驱动到配置目录
└── packages/*/test/                # node:test 测试
```

## 测试与开发

```powershell
npm run typecheck     # tsc --noEmit
npm test              # 全部测试（core + cli）
npm run test:core
npm run test:cli
```

测试全部使用本地 mock HTTP 服务器 / 伪造 TTY 输入输出，不访问真实 API，也不注入真实桌面输入。

## 已知限制

- 驱动目前以 framework-dependent 方式构建（需要 .NET 10 Desktop Runtime）；NativeAOT 发布脚本已提供但本机缺少 MSVC 未验证。
- 真实输入注入路径（`SendInput` 鼠标/键盘、真实 `WH_MOUSE_LL` 真人打断检测、窗口聚焦）只经过代码审查与协议级冒烟验证（`ping`/`status`/`window list`/`screenshot`/`overlay`/`pause`/`resume`/`shutdown`），未在真实桌面上做全自动点击输入测试。
- 剪贴板粘贴方式输入中文仅恢复文本剪贴板，非文本格式在恢复时会被清空。
- 完全静止的桌面可能在新一帧 DXGI 呈现前超时，此时自动回退 GDI 并报告 `"engine":"gdi"`。
- 驱动仅支持 Windows。
- 任务系统暂未实现设计文档中的可选增强项：自定义 agent 定义（`.nekocoder/agents/*.md`）、hooks 执行器、主 agent checkpoint / rewind（`/rewind`）、`exit_plan` 计划审批工具、细粒度权限规则（allow/deny/ask）与 `dontAsk` 模式、AI 预审（`tasks.preReview`）、任务预算上限（`defaults.maxCostUsd` / `maxTokens` 配置会被解析但尚未强制执行）、skills frontmatter 与 `@` 导入、`--continue`、shell 沙箱（Job Object + 低完整性令牌）、常驻守护进程、插件与稳定 SDK 接口；`merge` / `squash` 策略目前要求主工作区干净且未拒绝任何 hunk（部分合并请用 `apply` / `apply-commit`）。

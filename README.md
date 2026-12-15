# nekocoder

Windows 上的 Agentic Coding Harness CLI：流式 Markdown 终端界面、折叠式工具卡片、彩色 Diff 预览、`Esc` 打断与排队纠偏、400k KV-Cache 友好上下文引擎（L1–L7 分层提示词 + 320k 软预警 + 400k 自动压缩归档）、8 个核心编码工具 + 渐进式 Skills + MCP Client，以及原生 Windows Computer Use 驱动 `win-gui-driver.exe`。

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
```

| 选项 | 说明 |
| :--- | :--- |
| `-p, --print [prompt]` | 非交互单次任务模式；省略 prompt 或传 `-` 时从 stdin 读取任务 |
| `--resume [id]` | 恢复最近一次会话，或指定 session id |
| `--gui` | 启用 Windows Computer Use 工具（5 个 `computer_*` 原语） |
| `--plan` | 以只读规划模式 (PLAN) 启动：屏蔽写入与危险命令 |
| `-m, --model <alias>` | 使用 `config.models` 中的模型别名（默认 `config.defaultModel`） |
| `-y, --yolo` | 自动批准所有非阻断操作（跳过审批，谨慎使用） |
| `--cwd <dir>` | 指定工作区目录（默认当前目录） |
| `--no-color` | 禁用 ANSI 颜色 |
| `-h, --help` / `-v, --version` | 帮助 / 版本号 |

**Headless 模式**：文本流直接输出到 stdout；工具卡片、压缩进度、提示与错误输出到 stderr。退出码：`0` 正常结束，`1` 出错或被拒，`2` 参数错误，`130` 被 `Ctrl+C` 中断。非交互模式下权限门默认拒绝需要审批的操作（`-y` 全部放行）。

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

- **快捷键**：`Enter` 发送 · `Esc` 中断当前生成（独立按键 40ms 超时判定）· 生成中可先输入纠偏指令并回车排队，当前生成结束后自动发送 · `Shift+Tab` 在 `NORMAL → AUTO-EDIT → PLAN` 间切换 · `↑/↓` 历史 · `Ctrl+C` 清空输入 / 中断生成 / 连按两次退出 · `Ctrl+D` 空输入退出 · `Ctrl+L` 重绘 · 滚动正文：`PageUp/PageDown` 翻页、鼠标滚轮 3 行、`Shift+↑/↓` 1 行、`Ctrl/Alt+↑/↓` 3 行（上滚时状态栏显示 `↕ 上滚 N 行`；选择和复制文本请按住 `Shift` 拖拽）· `/` 命令补全弹窗（`Tab` 补全，`↑/↓` 选择，`Esc` 关闭）。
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
| `/cost` | 展示本会话 Input / Output / Cache Hit Token 与估算费用 |
| `/clear` | 清空当前上下文开启新会话 |
| `/help` | 查看快捷键与命令说明 |

---

## 配置

配置目录默认为 `~/.nekocoder/`，可用环境变量 **`NEKOCODER_HOME`** 覆盖。

```text
~/.nekocoder/
├── config.json          # 默认模型、Provider/API Key、权限、上下文与 GUI 参数、MCP 服务器
├── NEKO.md              # 全局用户规则（注入 L3）
├── skills/              # 全局技能目录（仅索引元数据，按需 load_skill 读取 SKILL.md）
├── sessions/            # <session_id>.jsonl + screenshots/ + tmp/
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
│   │       ├── tools/              # coding（8 工具）+ gui（5 工具）+ skills + registry
│   │       ├── security/           # L0–L3 权限分级、命令白名单、敏感路径保护
│   │       ├── session/            # JSONL 持久化、resume、费用统计
│   │       ├── gui/driver-client.ts# win-gui-driver JSON-RPC 客户端
│   │       ├── mcp/client.ts       # stdio MCP Client
│   │       └── config.ts           # 配置加载、合并与环境变量覆盖
│   └── cli/                        # 终端交互层
│       └── src/
│           ├── tui/                # screen / line-editor / keys / blocks / approval / picker / app-tui
│           ├── render/             # Markdown 与彩色 Diff 渲染
│           ├── commands/slash.ts   # 斜杠命令解析、补全与帮助
│           ├── headless.ts         # -p 非交互模式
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

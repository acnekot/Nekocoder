# win-gui-driver

Windows native Computer Use sidecar for `nekocoder`. It speaks JSON-RPC 2.0 over stdio:
one UTF-8 JSON object per line on stdin/stdout (NDJSON, no BOM). Diagnostics go to stderr;
stdout carries only JSON-RPC responses and notifications.

## Build

```powershell
dotnet build -c Release
# output: bin\Release\net10.0-windows\win-gui-driver.exe (+ .dll, .runtimeconfig.json, .deps.json)
```

The normal build is framework-dependent and needs the .NET 10 Desktop Runtime. To produce a
self-contained NativeAOT binary (requires MSVC build tools, not installed on the current machine):

```powershell
.\publish-aot.ps1   # dotnet publish -c Release -r win-x64 -p:PublishAot=true
```

## Run

Start the exe with stdin/stdout pipes. Example requests:

```json
{"jsonrpc":"2.0","id":1,"method":"ping"}
{"jsonrpc":"2.0","id":2,"method":"status"}
{"jsonrpc":"2.0","id":3,"method":"screenshot","params":{"max_long_edge":1280,"with_uia":true}}
{"jsonrpc":"2.0","id":4,"method":"shutdown"}
```

Methods: `ping`, `status`, `screenshot`, `mouse`, `keyboard`, `window`, `wait`, `overlay`,
`pause`, `resume`, `stop`, `shutdown`. Operational failures are returned as `{"ok":false,...}`
results; JSON-RPC errors (`-32700`, `-32600`, `-32601`, `-32602`) are reserved for parse/invalid
request/unknown method/bad params.

Coordinate spaces: `physical` (virtual-desktop physical pixels), `logical` (display-local
logical pixels) and `norm_1000` (0..999 across the display). `screenshot` regions default to
`logical`; `mouse` defaults to `norm_1000`. Display index `0` is the primary monitor.

## Behaviour notes

- **Screenshot**: DXGI Desktop Duplication with automatic GDI fallback. Images are PNG, cropped
  from the full-resolution frame and downscaled only if the long edge exceeds `max_long_edge`
  (default 1280). `with_uia` adds the foreground window's UI Automation tree (raw UIA COM,
  child-window fallback).
- **Human guard**: global low-level mouse/keyboard hooks run on the STA UI thread. Injected
  events (`LLMHF_INJECTED` / `LLKHF_INJECTED`) are ignored. While armed (action running, within
  400 ms of injected input, or overlay shown active), human mouse movement >= the configured
  threshold (default 20 px; CLI arg `--human-move-px <n>` / `config.gui.humanMoveThresholdPx`,
  exposed as `human_move_threshold_px` in `status`), a mouse
  button or a key press pauses automation, cancels in-flight actions, releases held inputs and
  emits `event.user_interrupt`. `Ctrl+Alt+Pause` is a kill switch (`event.hotkey_kill`) that
  pauses and cancels everything.
- **Overlay**: topmost, click-through, no-activate layered window with a rounded red frame
  (`ACTIVE`) or amber frame (`PAUSED — human take over`). It auto-shows for mouse/keyboard/
  window-focus actions and auto-hides after ~1.5 s, or can be controlled with `overlay`.
- **Input**: `SendInput` only, with `KEYEVENTF_KEYUP` cleanup tracked per key/button and an
  emergency release on pause/stop/kill/exit. Pure-ASCII `keyboard type` uses `KEYEVENTF_UNICODE`;
  non-ASCII text uses the clipboard temporarily and restores the previous text clipboard content.
- **Elevation (UIPI)**: mouse/keyboard/window actions targeting an elevated (High integrity)
  window while this process is not elevated return `{"ok":false,"elevated_blocked":true,...}`
  instead of injecting.
- **DPI**: process is set to Per-Monitor Aware V2 before any window is created. Window list
  geometry uses DWM extended frame bounds.

## Layout

`Program.cs` (stdio protocol, dispatch, actions), `HumanGuard.cs` (hooks/kill switch/cancel
state), `InputSimulator.cs` (SendInput + key database), `ScreenCapture.cs` (DXGI/GDI capture,
crop/scale/PNG), `UiaTree.cs`, `OverlayForm.cs`, `WindowManager.cs`, `Displays.cs`,
`ClipboardHelper.cs`, `Integrity.cs`, `NativeMethods.cs`.

## Known limitations

- NativeAOT publish needs MSVC build tools; the build on this machine is framework-dependent.
- A completely static desktop may not produce a new DXGI present within the wait window; that
  capture transparently falls back to GDI and reports `"engine":"gdi"`.
- Clipboard typing only preserves text; non-text clipboard formats are cleared by the restore.
- Human-interrupt detection was verified by code review only (no real mouse/keyboard events were
  injected during testing); the kill-switch message path and hook installation were exercised.

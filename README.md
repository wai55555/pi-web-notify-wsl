# pi-web-notify-wsl

**Windows notifications for [pi-web](https://github.com/Gang-of-Beads/pi-web) running inside WSL** —
a popup that never steals focus, **approvals you can answer straight from the notification**,
one-click focus for the fullscreen pi-web window, and sounds.

```
notification ──▶ Pi (session name)
                承認待ち: git push --force-with-lease origin main を実行してよいですか？
                [ 承認 ] [ 却下 ] [ pi-web ]
```

Toasts disappear after a few seconds, which is exactly when an approval is easy to
miss. This package draws its own window instead: approvals stay on screen until you
answer them, and the answer goes straight back to pi-web's dialog.

## Features

| Feature | Runs in | Needs pi-web? |
|---|---|---|
| Non-activating popup (`WS_EX_NOACTIVATE`) — never takes focus, never shows in Alt+Tab | Windows / PowerShell | no |
| Title = **Pi session name** (falls back to the workspace directory) | Pi extension | no |
| Body = **short excerpt of the assistant reply** instead of "Task complete" | Pi extension | no |
| **Sticky approvals** with `承認` / `却下` buttons, answered via pi-web's dialog API | Windows + WSL shim | **yes** |
| Clicking the popup focuses the existing pi-web window (keeps fullscreen, no new tab) | Windows | yes |
| Sounds played from Windows WAVs, switchable presets | WSL shim | no |
| Auto-resend `続けて` when a provider keeps failing (`UND_ERR_SOCKET`, …) | Pi extension | no |

`bin/notify-send` and `bin/paplay` are drop-in replacements on `PATH`, so any Pi
notification package that shells out to them (for example
[`@ethantang1024/pi-notify`](https://www.npmjs.com/package/@ethantang1024/pi-notify))
is routed to Windows automatically.

## Requirements

- WSL2 with Windows interop enabled (`cmd.exe` / `powershell.exe` reachable)
- PowerShell 5.1 (ships with Windows 10/11)
- [Pi](https://pi.dev) 1.6+ (`@earendil-works/pi-coding-agent`), and pi-web for the approval buttons
- Optional: `@ethantang1024/pi-notify` if you also want its sounds (see below)

## Install

```bash
pi install git:github.com/wai55555/pi-web-notify-wsl
# or, from a checkout:
git clone https://github.com/wai55555/pi-web-notify-wsl && cd pi-web-notify-wsl && pi install .
```

Then `/reload` in Pi (or restart the session daemon).

**Self-install:** the extensions install the shell shims and the Windows helper
scripts on the first session inside WSL (idempotent, writes only into
`~/.local/bin` and `%LOCALAPPDATA%\pi-notify`). Set `PI_NOTIFY_AUTO_INSTALL=0` to
opt out and run `./install.sh` yourself. Progress is in
`~/.local/share/pi-notify/bootstrap.log`.

Verify:

```bash
pi-notify-visual test         # popup
pi-notify-sound test          # sound
pi-notify-visual set popup    # popup | toast | both | off
pi-notify-sound set chime     # chime | error | notify | calendar | ding | chimes | alarm | none
```

## Architecture

```
Pi (WSL) --extension--> pi-notify-show --> PowerShell --> popup.ps1  (WS_EX_NOACTIVATE window)
pi-notify --notify-send--> bin/notify-send --> popup.ps1 / toast.ps1
          --paplay-------> bin/paplay       --> SoundPlayer (Windows WAV)
popup buttons --> wsl.exe --> pi-notify-answer --> pi-web /api/sessions/<id>/dialogs/answer
```

Nothing is exposed to the model: the extensions register no tools, and the
approval command only answers a dialog that is already waiting.

## Configuration

State lives in `~/.local/share/pi-notify/` (`PI_NOTIFY_STATE_DIR` overrides it):

| File | Purpose |
|---|---|
| `config.env` | generated: Windows data dir, PowerShell path, pi-web URL |
| `visual.conf` | `popup` (default) / `toast` / `both` / `off` |
| `sound.conf` | Windows path of the WAV to play, or `none` |
| `filter.conf` | one substring per line; matching notifications are dropped (e.g. `An error occurred`) |
| `delivery.log` | what was dispatched (time, channel, title, body) |
| `answer.log` | results of the approval buttons |
| `bootstrap.log` | what the self-install did |

The popup's transparency lives next to `popup.ps1` in
`%LOCALAPPDATA%\pi-notify\pi-notify.json`:

```json
{ "answerCmd": "…/pi-notify-answer", "baseUrl": "http://127.0.0.1:8504", "opacity": 0.82 }
```

`opacity` accepts 0.35 – 1.0.

Pi-side settings (`settings.json` of your agent dir):

```json
{
  "notify": { "sound": true, "onError": false, "onComplete": true, "onQuestion": true, "minWorkMs": 2000 },
  "retry": { "maxRetries": 6, "baseDelayMs": 2000, "maxAgentDelayMs": 120000 }
}
```

`auto-continue` reads `<agent dir>/auto-continue.json`:

```json
{ "enabled": true, "maxAttempts": 3, "delaysMs": [5000, 15000, 30000], "message": "続けて" }
```

## Verifying the approval popup

Run `/notify-approval-test` in pi-web. It opens a plain `ctx.ui.confirm` dialog and
**executes nothing**. The notification appears with `承認` / `却下`; pressing either
answers that dialog (`~/.local/share/pi-notify/answer.log`), and the chat reports
"承認されました（テスト）" / "却下されました（テスト）".

## Security notes

- Writes only under `~/.local/bin`, `~/.local/share/pi-notify` and
  `%LOCALAPPDATA%\pi-notify`.
- Runs `powershell.exe` to draw the window and play the WAV; the scripts are in
  `windows/` and are plain PowerShell 5.1.
- The approval helper talks to pi-web on `127.0.0.1` only, using the URL from
  `config.env`.

## Limitations

- **Focus awareness**: pi-notify's "stay quiet while you are looking at the
  terminal" needs a TUI with DECSET 1004. Under pi-web there is no focus signal, so
  notifications always fire — hence short popups for completions and sticky ones
  only for approvals.
- **Toasts are best effort**: Windows shows a toast only when the sending AUMID is
  registered; with the default PowerShell AUMID that needs the "Windows PowerShell"
  Start Menu shortcut. The `popup` channel is the reliable one.
- **Approvals** answer the matching pending `confirm`/`select` dialog found through
  pi-web's status API; if nothing is pending the buttons do nothing.

## Troubleshooting

- **Two popups** — another package also calls `notify-send`. Run
  `pi-notify-visual set off` so only this package's extension draws the popup.
- **Nothing appears** — check `pi-notify-visual get` (not `off`),
  `~/.local/share/pi-notify/delivery.log`, and
  `%LOCALAPPDATA%\pi-notify\popup-error.log`.
- **Approval buttons do nothing** — read `~/.local/share/pi-notify/answer.log`.
  A 400 means the session's cwd could not be resolved.
- **Clicking opened a new tab** — the existing window was not found; the popup logs
  `activate fallback: launched …` plus the candidate window list and caches the
  handle it last matched in `browser.hwnd`.

## Third-party

Notification sounds are from `@mohak34/opencode-notifier` (MIT) — see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

MIT

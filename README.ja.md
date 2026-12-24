# pi-web-notify-wsl

**WSL 上の [pi-web](https://github.com/Gang-of-Beads/pi-web)** に Windows の通知を付ける詰め合わせ。
フォーカスを奪わないポップアップ、**通知から直接押せる承認ボタン**、フルスクリーンの pi-web を
ワンクリックで前面化、効果音。

> 対象は pi-web on WSL。通知の土台（shim）自体は pi-web 非依存で、WSL 上の Pi なら何でも使えますが、
> 目玉の「承認を通知から押す」「pi-web ウィンドウを前面化」は pi-web のローカル API とページに依存します。
>
> 個人環境で日常運用していたものを切り出したものです。Windows 11 + WSL2 (Ubuntu) / Pi 1.6.x / pi-web 16.x で動作確認。

## できること

| 機能 | 動作場所 | pi-web 必須? |
|---|---|---|
| フォーカスを奪わないポップアップ（Alt+Tab・タスクバーに出ない） | Windows (PowerShell) | いいえ |
| タイトルに **Pi のセッション名**（無ければワークスペース名） | Pi 拡張 | いいえ |
| 本文に **返答の抜粋**（"Task complete" の代わり） | Pi 拡張 | いいえ |
| **承認は消えない**（`承認` / `却下` ボタン付き、クリックまで残る） | Windows + WSL shim | **はい** |
| 通知クリックで pi-web ウィンドウを前面化（フルスクリーン維持） | Windows | はい |
| Windows の WAV で効果音（プリセット切替） | WSL shim | いいえ |
| 通信断で再試行を使い切ったら自動で「続けて」（**既定 OFF**） | Pi 拡張 | いいえ |

作った理由: WSL 上の Pi は Windows 通知を直接出せず、数秒で消えるトーストは
**承認ダイアログを見落とす**原因になります。このパッケージは Windows の通知基盤に
頼らず自前のウィンドウを描くので、AUMID 未登録や集中モードでも表示できます。

## 必要環境

- WSL2（Windows interop 有効、`powershell.exe` が起動できる）
- PowerShell 5.1（Windows 10/11 標準）
- Pi（`@earendil-works/pi-coding-agent`）、承認ボタンを使うなら pi-web
- 任意: [`@ethantang1024/pi-notify`](https://www.npmjs.com/package/@ethantang1024/pi-notify)（効果音の呼び出し元）

## インストール

```bash
pi install git:github.com/wai55555/pi-web-notify-wsl
# もしくはチェックアウトから
git clone https://github.com/wai55555/pi-web-notify-wsl && cd pi-web-notify-wsl && pi install .
```

**セルフインストール**: 初回のセッションで、拡張が shim と Windows 側ヘルパーを
自動配置します（冪等。書き込みは `~/.local/bin` と `%LOCALAPPDATA%\pi-notify` のみ）。
自動実行を止めたいときは `PI_NOTIFY_AUTO_INSTALL=0` を設定し、`./install.sh` を手動実行してください。
ログは `~/.local/share/pi-notify/bootstrap.log`。

Pi 側で `/reload`（またはセッションd再起動）。確認:

```bash
pi-notify-visual test
pi-notify-sound test
pi-notify-visual set popup   # popup | toast | both | off
pi-notify-sound set chime    # chime | error | notify | calendar | ding | chimes | alarm | none
```

## 仕組み

```
Pi (WSL) --拡張--> pi-notify-show --> PowerShell --> popup.ps1（非アクティブ化ウィンドウ）
pi-notify --notify-send--> bin/notify-send --> popup.ps1 / toast.ps1
          --paplay-------> bin/paplay       --> SoundPlayer（Windows の WAV）
ポップアップのボタン --> wsl.exe --> pi-notify-answer --> pi-web API
```

`bin/notify-send` / `bin/paplay` は PATH 上の差し替えなので、`notify-send` や
`paplay` を呼ぶ Pi の通知パッケージ（例: `@ethantang1024/pi-notify`）はそのまま
Windows に流れます。

## 設定

状態は `~/.local/share/pi-notify/`（`PI_NOTIFY_STATE_DIR` で変更可）:

| ファイル | 用途 |
|---|---|
| `config.env` | `install.sh` が生成（Windows パス・pi-web URL） |
| `visual.conf` | `popup`（既定）/ `toast` / `both` / `off` |
| `sound.conf` | 再生する WAV の Windows パス、または `none` |
| `filter.conf` | 1行1パターン。本文に一致する通知を捨てる（例 `An error occurred`） |
| `delivery.log` | 配信記録（時刻・経路・タイトル・本文） |

ポップアップの見た目は `windows/popup.ps1` が描画し、透過度などは同じ場所の
`%LOCALAPPDATA%\pi-notify\pi-notify.json` で調整できます:

```json
{ "answerCmd": "…/pi-notify-answer", "baseUrl": "http://127.0.0.1:8504", "opacity": 0.82 }
```

`opacity` は 0.35〜1.0（既定 `0.82`）。

Pi 側の設定例:

```json
{
  "notify": { "sound": true, "onError": false, "onComplete": true, "onQuestion": true, "minWorkMs": 2000 },
  "retry": { "maxRetries": 6, "baseDelayMs": 2000, "maxAgentDelayMs": 120000 }
}
```

`auto-continue` は**既定で無効**です（人の判断なしにプロンプトを送るとトークンを消費するため）。
使う場合は `<agent dir>/auto-continue.json` で有効化します:

```json
{ "enabled": true, "maxAttempts": 3, "delaysMs": [5000, 15000, 30000], "message": "続けて" }
```

現在のセッションだけなら `/auto-continue on`（保存はされません）。

## 制限

- **フォーカス判定**: pi-notify の「見ている間は黙る」は TUI の DECSET 1004 が前提。
  pi-web ではフォーカス情報が無いため常に通知します。そのため通常通知は6秒で消し、
  承認だけ固定表示にしています。
- **トーストは best effort**: Windows は送信元 AUMID が未登録だとトーストを表示せず、
  通知履歴に残すだけになります（既定の PowerShell AUMID はスタートメニューの
  「Windows PowerShell」ショートカットで登録されます）。確実に出したいなら `popup`。
- **承認ボタン**は pi-web の status API から保留中の `confirm`/`select` を探して答えます。
  該当が無ければ何もしません。
- **効果音**は `paplay` を呼ぶ側（pi-notify など）が鳴らします。本パッケージは shim のみ。

## 承認ボタンの動作確認

pi-web で `/notify-approval-test` を実行すると、`ctx.ui.confirm` のダイアログが出ます
（**何も実行されません**）。同時に通知が `承認` / `却下` ボタン付きで出るので、押すと
そのダイアログに回答します（`~/.local/share/pi-notify/answer.log` に記録、チャットには
「承認されました（テスト）」/「却下されました（テスト）」）。

## トラブルシューティング

- **承認/却下を押してもダイアログが閉じない**: `~/.local/share/pi-notify/answer.log` を見てください。
  400 が出る場合は cwd の解決に失敗しています（`session-board` から拾い直す実装になっています）。
- **通知が二重に出る**: 他のパッケージも `notify-send` を呼んでいます。
  `pi-notify-visual set off` にすると、このパッケージの拡張だけが表示します（音は元のパッケージのまま）。
- **何も出ない**: `pi-notify-visual get` が `off` になっていないか、
  `~/.local/share/pi-notify/delivery.log` と `%LOCALAPPDATA%\pi-notify\popup-error.log` を確認。
- **クリックで新規タブが開く**: 既存ウィンドウを見つけられていません。
  `activate fallback: launched ...` と候補一覧がログに残り、最後に一致した HWND は `browser.hwnd` にキャッシュされます。
- **ポップアップが前面に出ない**: ログの `stoleFocus` を確認（`WS_EX_NOACTIVATE` なので奪わない設計です）。

## アンインストール

```bash
# 1. PATH ブロックを削除（目印: # --- pi-web-notify-wsl PATH ---）
sed -i '/# --- pi-web-notify-wsl PATH ---/,/^export PATH$/d' ~/.profile ~/.bashrc

# 2. shim と状態を削除
rm -f ~/.local/bin/{notify-send,paplay,pi-notify-show,pi-notify-answer,pi-notify-sound,pi-notify-visual}
rm -rf ~/.local/share/pi-notify

# 3. Windows 側ヘルパーを削除
rm -rf "$(wslpath -u "$(cmd.exe /c 'echo %LOCALAPPDATA%' | tr -d '\r')")/pi-notify"

# 4. パッケージを外して reload
pi remove pi-web-notify-wsl
```

## 注意（影響範囲）

- `install.sh` は `~/.profile` と `~/.bashrc` に **PATH 追記ブロック**を入れます
  （`~/.local/bin`、`/mnt/c/Windows/System32`、PowerShell のディレクトリ）。
  冪等で、上記の目印ごと削除すれば元に戻ります。既に起動中のシェルには反映されないため、
  反映には Pi の再起動が必要です。
- `bin/notify-send` / `bin/paplay` は **ユーザーの全プロセス**で本物のバイナリを隠します
  （`~/.local/bin` が `/usr/bin` より前にある場合）。libnotify や PulseAudio を他の用途で
  使っているなら、shim を PATH から外すか順序を変えてください。
- 承認ボタンは**一致する保留ダイアログがちょうど1件のときだけ**回答します。
  セッションを特定できない通知では、タイトルによる横断照合をせず回答自体を拒否します
  （fail-closed、承認/却下ボタンは無効表示）。ダイアログ ID だけ未解決でも
  セッションがピン留めされていればボタンは有効のままで、そのセッション内の
  タイトル照合で回答します。曖昧・消滅時は何もせず `answer.log` に理由を残します（誤爆防止）。

## ライセンス

MIT（効果音は `@mohak34/opencode-notifier` MIT — [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）

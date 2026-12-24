param(
  [Parameter(Mandatory=$true)][string]$MsgFile,
  [int]$Seconds = 6,
  [string]$ActionHintB64 = "",
  [string]$DialogId = "",
  [string]$SessionId = "",
  [string]$BaseUrl = "http://127.0.0.1:8504/"
)
$ErrorActionPreference = 'Stop'
$dir = if ($PSScriptRoot) { $PSScriptRoot } else { Join-Path $env:LOCALAPPDATA 'pi-notify' }
$log = Join-Path $dir 'popup-error.log'
$pidFile = Join-Path $dir 'sticky.pid'
$hwndFile = Join-Path $dir 'browser.hwnd'
$sticky = ($Seconds -le 0)

$cfgPath = Join-Path $PSScriptRoot 'pi-notify.json'
$cfg = @{}
if (Test-Path $cfgPath) { try { $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json } catch { } }
if ($cfg.baseUrl) { $BaseUrl = [string]$cfg.baseUrl }
$answerCmd = if ($cfg.answerCmd) { [string]$cfg.answerCmd } else { "/home/$env:USERNAME/.local/bin/pi-notify-answer" }

$ActionHint = ''
if ($ActionHintB64 -ne '') {
  try { $ActionHint = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($ActionHintB64)) } catch { $ActionHint = '' }
}
$actionable = ($ActionHint -ne '')
# The answer buttons need a pinned session: without it the helper refuses to
# answer (fail-closed), so they are shown disabled instead of looking usable.
# A pinned session without a resolved dialog id still works: the helper then
# matches the dialog by title inside that session.
$pinned = ($actionable -and $SessionId -ne '')

function Log([string]$line) {
  try { [System.IO.File]::AppendAllText($log, ((Get-Date).ToString('HH:mm:ss') + " " + $line + "`r`n"), [System.Text.Encoding]::UTF8) } catch { }
}

try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing

  $src = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class PiToastForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
      cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW
      return cp;
    }
  }
  public static IntPtr Foreground() { return PiWin32.GetForegroundWindow(); }
}

public class PiWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();

  public static List<string> VisibleWindows() {
    var list = new List<string>();
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      int len = GetWindowTextLengthW(h);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 2);
      GetWindowTextW(h, sb, sb.Capacity);
      uint pid; GetWindowThreadProcessId(h, out pid);
      list.Add(h.ToInt64().ToString() + "\t" + pid + "\t" + sb.ToString());
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static bool IsWindowAlive(IntPtr h) { return IsWindow(h) && IsWindowVisible(h); }

  public static bool Bring(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);          // restore only when minimized
    keybd_event(0x12, 0, 0, UIntPtr.Zero);      // ALT down (foreground lock workaround)
    bool ok = SetForegroundWindow(h);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);      // ALT up
    return ok;
  }
}
'@
  Add-Type -TypeDefinition $src -ReferencedAssemblies 'System.Windows.Forms', 'System.Drawing'

  function ActivatePiWeb {
    $browserNames = @('chrome', 'msedge', 'brave', 'firefox', 'vivaldi', 'opera', 'chromium')

    # 1) remembered handle from a previous successful activation
    if (Test-Path $hwndFile) {
      $raw = (Get-Content $hwndFile -ErrorAction SilentlyContinue | Select-Object -First 1)
      if ($raw -match '^\d+$') {
        $h = [IntPtr][int64]$raw
        if ([PiWin32]::IsWindowAlive($h)) {
          $ok = [PiWin32]::Bring($h)
          Log("activate cached hwnd=$raw ok=$ok fg=" + [PiWin32]::GetForegroundWindow())
          return $true
        }
      }
    }

    $wins = [PiWin32]::VisibleWindows()
    $cands = @()
    foreach ($w in $wins) {
      $parts = $w -split "`t", 3
      if ($parts.Length -lt 3) { continue }
      $title = $parts[2]
      try { $pname = (Get-Process -Id ([int]$parts[1]) -ErrorAction Stop).ProcessName } catch { $pname = '' }
      $cands += [pscustomobject]@{ Hwnd = $parts[0]; Title = $title; Proc = $pname }
    }

    # 2) title says pi-web
    $hit = $cands | Where-Object { $_.Title -match 'PI WEB|pi-web|π' } | Select-Object -First 1
    # 3) any browser window
    if (-not $hit) {
      $hit = $cands | Where-Object { $browserNames -contains $_.Proc } | Select-Object -First 1
    }
    if (-not $hit) {
      Log("activate: no candidate. windows=" + (($cands | ForEach-Object { $_.Proc + ':' + $_.Title }) -join ' | ').Substring(0, [Math]::Min(600, (($cands | ForEach-Object { $_.Proc + ':' + $_.Title }) -join ' | ').Length)))
      Start-Process $BaseUrl
      Log("activate fallback: launched $BaseUrl")
      return $false
    }
    $ok = [PiWin32]::Bring([IntPtr][int64]$hit.Hwnd)
    try { Set-Content -Path $hwndFile -Value $hit.Hwnd -Encoding ASCII } catch { }
    Log("activate matched hwnd=" + $hit.Hwnd + " proc=" + $hit.Proc + " title='" + $hit.Title + "' ok=" + $ok + " fg=" + [PiWin32]::GetForegroundWindow())
    return $ok
  }

  function SendAnswer([string]$act) {
    try {
      Start-Process -WindowStyle Hidden -FilePath 'C:\Windows\System32\wsl.exe' `
        -ArgumentList '-e', $answerCmd, $act, $ActionHintB64, $DialogId, $SessionId
      Log("answer=$act dialog='" + $DialogId + "' session='" + $SessionId + "' hint='" + $ActionHint + "'")
    } catch {
      Log("answer failed: " + $_.Exception.Message)
    }
  }

  if ($sticky) {
    try {
      if (Test-Path $pidFile) {
        $old = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($old -and ($old -as [int])) { Stop-Process -Id ([int]$old) -Force -ErrorAction SilentlyContinue }
      }
    } catch { }
    try { Set-Content -Path $pidFile -Value $PID -Encoding ASCII } catch { }
  }

  $text = [System.IO.File]::ReadAllText($MsgFile, [System.Text.Encoding]::UTF8)
  $parts = $text -split "`n", 2
  $title = $parts[0]
  $body = ''
  if ($parts.Length -gt 1) { $body = $parts[1].TrimEnd("`r", "`n") }

  $fgBefore = [PiToastForm]::Foreground()

  $height = if ($actionable) { 152 } else { 116 }
  $form = New-Object PiToastForm
  $form.FormBorderStyle = 'None'
  $form.StartPosition = 'Manual'
  $form.TopMost = $true
  $form.ShowInTaskbar = $false
  $form.BackColor = [System.Drawing.Color]::FromArgb(28, 28, 30)
  # Transparency: opaque notifications were easy to miss against a bright
  # desktop, so default to a slightly translucent window (configurable).
  $opacity = 0.82
  if ($null -ne $cfg.opacity) {
    try { $opacity = [Math]::Min(1.0, [Math]::Max(0.35, [double]$cfg.opacity)) } catch { }
  }
  $form.Opacity = $opacity
  $form.Size = New-Object System.Drawing.Size(420, $height)
  $area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $form.Location = New-Object System.Drawing.Point(($area.Right - 436), ($area.Bottom - ($height + 44)))

  $lblT = New-Object System.Windows.Forms.Label
  $lblT.Text = $title
  $lblT.Font = New-Object System.Drawing.Font("Segoe UI", 11, [System.Drawing.FontStyle]::Bold)
  $lblT.ForeColor = [System.Drawing.Color]::White
  $lblT.BackColor = [System.Drawing.Color]::Transparent
  $lblT.AutoSize = $false
  $lblT.SetBounds(16, 12, 388, 24)

  $lblB = New-Object System.Windows.Forms.Label
  $lblB.Text = $body
  $lblB.Font = New-Object System.Drawing.Font("Yu Gothic UI", 9)
  $lblB.ForeColor = [System.Drawing.Color]::Gainsboro
  $lblB.BackColor = [System.Drawing.Color]::Transparent
  $lblB.AutoSize = $false
  $lblB.UseMnemonic = $false
  $lblB.SetBounds(16, 40, 388, 46)

  $form.Controls.Add($lblT)
  $form.Controls.Add($lblB)

  $click = { ActivatePiWeb | Out-Null; $form.Close() }
  $form.Add_Click($click); $lblT.Add_Click($click); $lblB.Add_Click($click)

  if ($actionable) {
    $mk = {
      param($text, $x, $w, $back, $fore)
      $b = New-Object System.Windows.Forms.Button
      $b.Text = $text
      $b.Font = New-Object System.Drawing.Font("Yu Gothic UI", 9, [System.Drawing.FontStyle]::Bold)
      $b.FlatStyle = 'Flat'
      $b.BackColor = $back
      $b.ForeColor = $fore
      $b.FlatAppearance.BorderSize = 0
      $b.SetBounds($x, 96, $w, 32)
      $b
    }
    $btnOk = & $mk "承認" 16 120 ([System.Drawing.Color]::FromArgb(0, 120, 80)) ([System.Drawing.Color]::White)
    $btnNg = & $mk "却下" 148 120 ([System.Drawing.Color]::FromArgb(70, 70, 76)) ([System.Drawing.Color]::Gainsboro)
    $btnPi = & $mk "pi-web" 280 124 ([System.Drawing.Color]::FromArgb(45, 45, 52)) ([System.Drawing.Color]::Gainsboro)

    $btnOk.Add_Click({ SendAnswer 'approve'; $form.Close() })
    $btnNg.Add_Click({ SendAnswer 'deny'; $form.Close() })
    $btnPi.Add_Click({ ActivatePiWeb | Out-Null; $form.Close() })
    if (-not $pinned) {
      $btnOk.Enabled = $false
      $btnNg.Enabled = $false
      Log("answer buttons disabled: session not pinned")
    }
    $form.Controls.Add($btnOk); $form.Controls.Add($btnNg); $form.Controls.Add($btnPi)
  }

  if (-not $sticky) {
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = [Math]::Max(1, $Seconds) * 1000
    $timer.Add_Tick({ $timer.Stop(); $form.Close() })
    $timer.Start()
  }

  [void]$form.Show()
  Log("shown sticky=$sticky actionable=$actionable stoleFocus=" + ([PiWin32]::GetForegroundWindow() -eq $form.Handle))
  [System.Windows.Forms.Application]::Run($form)

  if ($sticky) {
    try {
      $cur = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
      if ($cur -and (([int]$cur) -eq $PID)) { Remove-Item $pidFile -Force -ErrorAction SilentlyContinue }
    } catch { }
  }
  try { Remove-Item -LiteralPath $MsgFile -Force -ErrorAction SilentlyContinue } catch { }
  exit 0
} catch {
  Log("ERROR " + $_.Exception.Message)
  exit 1
}

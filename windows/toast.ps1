param([Parameter(Mandatory=$true)][string]$MsgFile)
# Show a Windows action-center toast via WinRT.
# Note: toasts are only displayed when the AUMID below is registered (the
# "Windows PowerShell" Start Menu shortcut). Otherwise they land in the
# notification history silently - use the popup channel in that case.
$ErrorActionPreference = 'Stop'
try {
  $text = [System.IO.File]::ReadAllText($MsgFile, [System.Text.Encoding]::UTF8)
  $parts = $text -split "`n", 2
  $title = $parts[0]
  $body = ''
  if ($parts.Length -gt 1) { $body = $parts[1].TrimEnd("`r", "`n") }
  if ([string]::IsNullOrWhiteSpace($body)) { $body = ' ' }
  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]
  $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
  $nodes = $xml.GetElementsByTagName('text')
  [void]$nodes.Item(0).AppendChild($xml.CreateTextNode($title))
  [void]$nodes.Item(1).AppendChild($xml.CreateTextNode($body))
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $aumid = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
  try { Remove-Item -LiteralPath $MsgFile -Force -ErrorAction SilentlyContinue } catch { }
  exit 0
} catch { exit 1 }

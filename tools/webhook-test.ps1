param([string]$Marker = 'WEBHOOK_WAKE_OK')
# Sends one test POST to the webhook party (the fallback way in for hosts that can't load a plugin).
# Reads the URL and key from user environment variables MSGBOX_WEBHOOK_URL / MSGBOX_WEBHOOK_KEY;
# never prints them.
$url = [Environment]::GetEnvironmentVariable('MSGBOX_WEBHOOK_URL', 'User')
$key = [Environment]::GetEnvironmentVariable('MSGBOX_WEBHOOK_KEY', 'User')
if (-not $url -or -not $key) { throw 'Set user env vars MSGBOX_WEBHOOK_URL and MSGBOX_WEBHOOK_KEY first.' }
if ($url -notmatch '^https://') { throw 'MSGBOX_WEBHOOK_URL must be https.' }
$sentAt = (Get-Date).ToString('o')
$body = @{ test = 'SELFTEST-WEBHOOK-WAKE'; marker = $Marker; sentAt = $sentAt; source = 'msgbox local test' } | ConvertTo-Json -Compress
try {
  $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri $url -Headers @{ Authorization = "Bearer $key" } `
    -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 30
  "sentAt=$sentAt status=$($r.StatusCode) body=$($r.Content.Substring(0, [Math]::Min(300, $r.Content.Length)))"
} catch {
  $code = $_.Exception.Response.StatusCode.value__
  "sentAt=$sentAt FAILED status=$code error=$($_.Exception.Message)"
}

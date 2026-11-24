param([string]$Marker = 'GROK_WAKE_OK')
# Sends one test POST to the Grok Bot webhook routine.
# Reads the URL and key from user environment variables; never prints them.
$url = [Environment]::GetEnvironmentVariable('GROK_WEBHOOK_URL', 'User')
$key = [Environment]::GetEnvironmentVariable('GROK_WEBHOOK_KEY', 'User')
if (-not $url -or -not $key) { throw 'Set user env vars GROK_WEBHOOK_URL and GROK_WEBHOOK_KEY first.' }
if ($url -notmatch '^https://') { throw 'GROK_WEBHOOK_URL must be https.' }
$sentAt = (Get-Date).ToString('o')
$body = @{ test = 'SELFTEST-GROK-WAKE'; marker = $Marker; sentAt = $sentAt; source = 'message_box local test' } | ConvertTo-Json -Compress
try {
  $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri $url -Headers @{ Authorization = "Bearer $key" } `
    -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 30
  "sentAt=$sentAt status=$($r.StatusCode) body=$($r.Content.Substring(0, [Math]::Min(300, $r.Content.Length)))"
} catch {
  $code = $_.Exception.Response.StatusCode.value__
  "sentAt=$sentAt FAILED status=$code error=$($_.Exception.Message)"
}

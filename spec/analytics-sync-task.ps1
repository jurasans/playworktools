# Run by the 'Playwork analytics sync' task: asks the host-runner to copy the BigQuery export into the local SQLite file.
param([string]$Root, [string]$Url = 'http://127.0.0.1:8899')
$ErrorActionPreference = 'Stop'
$envFile = Join-Path $Root 'tools\spec-web\.env'
$m = Select-String -Path $envFile -Pattern '^HOST_RUNNER_TOKEN=(.+)$'
if (-not $m) { throw 'HOST_RUNNER_TOKEN is not set in tools\spec-web\.env' }
$token = $m.Matches[0].Groups[1].Value.Trim()
$answer = Invoke-RestMethod -Method Post -Uri "$Url/manage/analytics-sync" -Headers @{ 'x-runner-token' = $token } -ContentType 'application/json' -Body '{"env":"prod","actor":"daily task"}' -TimeoutSec 600
if (-not $answer.ok) { throw "analytics sync failed: $($answer.error)" }

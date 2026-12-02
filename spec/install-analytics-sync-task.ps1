# Registers the daily Windows task that copies the Firebase analytics export (BigQuery sandbox) to the local SQLite file Ask reads.
# Usage: powershell -File tools\spec\install-analytics-sync-task.ps1 [-At 03:30] [-Remove]
# A task of its own, not a trigger of 'Playwork host-runner': the sync goes through that runner (it holds your AWS and Google logins).
param([string]$At = '03:30', [switch]$Remove)
$ErrorActionPreference = 'Stop'
$name = 'Playwork analytics sync'
if ($Remove) { Unregister-ScheduledTask -TaskName $name -Confirm:$false; Write-Host "removed $name"; return }

$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$script = Join-Path $PSScriptRoot 'analytics-sync-task.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`" -Root `"$root`""
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew -Hidden
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Description 'Copies the Firebase analytics export to tools/manage/state/analytics/events.sqlite through the host-runner.' -Force | Out-Null
Write-Host "installed '$name' (daily at $At; runs late after a missed start). Needs the host-runner task running and 'gcloud auth application-default login' done once."

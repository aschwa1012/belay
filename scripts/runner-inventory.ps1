# scripts/runner-inventory.ps1 -Dir <folder> -Label <start|end>: measurement for CI. Writes what the machine is running,
# so a busy process seen by scripts/runner-sampler.ps1 can be named afterwards:
#   services-<label>-tasklist.csv  every process with the services it hosts (tasklist /svc)
#   services-<label>.csv           every service: name, display name, state, start mode, process id
#   tasks-<label>.csv              every scheduled task, in any state, with its last and next run times (UTC) and last result
#   inventory.txt                  boot time, the scanner's and the storage service's state, the task count by state, and
#                                  how long each part took or why it failed
# Each part is bounded and its failure is only logged: the inventory never fails a step.
param(
  [Parameter(Mandatory = $true)][string]$Dir,
  [Parameter(Mandatory = $true)][string]$Label
)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$notes = Join-Path $Dir 'inventory.txt'
function Note([string]$text) { Write-Host $text; Add-Content -LiteralPath $notes -Value $text }
$utc = { param($d) if ($d -and $d -is [datetime] -and $d.Year -gt 1999) { $d.ToUniversalTime().ToString('o') } else { '' } }
function Part([string]$name, [scriptblock]$body) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try { & $body; Note "$Label ${name}: ok in $($sw.ElapsedMilliseconds) ms" }
  catch { Note "$Label ${name}: FAILED after $($sw.ElapsedMilliseconds) ms: $($_.Exception.Message)" }
}

Note "$Label at $((Get-Date).ToUniversalTime().ToString('o'))"
Part 'boot time' {
  $os = Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 30 -ErrorAction Stop
  Note "$Label boot $(& $utc $os.LastBootUpTime) (up $([Math]::Round(((Get-Date) - $os.LastBootUpTime).TotalMinutes, 2)) min)"
}
Part 'tasklist' {
  $file = Join-Path $Dir "services-$Label-tasklist.csv"
  $p = Start-Process -FilePath 'tasklist.exe' -ArgumentList '/svc', '/fo', 'csv' -NoNewWindow -PassThru -RedirectStandardOutput $file
  if (-not $p.WaitForExit(60000)) { Stop-Process -Id $p.Id -Force; throw 'tasklist did not finish in 60 s (stopped by its pid)' }
}
Part 'services' {
  Get-CimInstance Win32_Service -OperationTimeoutSec 60 -ErrorAction Stop |
    Select-Object Name, DisplayName, State, StartMode, ProcessId |
    Export-Csv -NoTypeInformation -Encoding utf8 -LiteralPath (Join-Path $Dir "services-$Label.csv")
}
Part 'scheduled tasks' {
  $rows = foreach ($task in @(Get-ScheduledTask -ErrorAction Stop)) {
    $info = $null
    try { $info = $task | Get-ScheduledTaskInfo -ErrorAction Stop } catch { }
    [pscustomobject]@{
      TaskPath = $task.TaskPath; TaskName = $task.TaskName; State = [string]$task.State
      LastRunTime = if ($info) { & $utc $info.LastRunTime } else { '' }
      NextRunTime = if ($info) { & $utc $info.NextRunTime } else { '' }
      LastTaskResult = if ($info) { $info.LastTaskResult } else { '' }
    }
  }
  $rows | Export-Csv -NoTypeInformation -Encoding utf8 -LiteralPath (Join-Path $Dir "tasks-$Label.csv")
  $states = @($rows | Group-Object State | ForEach-Object { "$($_.Name) $($_.Count)" }) -join ', '
  Note "$Label scheduled tasks: $(@($rows).Count) ($states)"
}
Part 'storage service' {
  $s = Get-Service -Name StorSvc -ErrorAction Stop
  $w = Get-CimInstance Win32_Service -Filter "Name='StorSvc'" -OperationTimeoutSec 30 -ErrorAction SilentlyContinue
  Note "$Label StorSvc: Status $($s.Status), StartType $($s.StartType), process id $($w.ProcessId)"
}
Part 'scanner' {
  $s = Get-MpComputerStatus -ErrorAction Stop
  Note "$Label scanner: RealTimeProtectionEnabled = $($s.RealTimeProtectionEnabled), OnAccessProtectionEnabled = $($s.OnAccessProtectionEnabled), AMRunningMode = $($s.AMRunningMode)"
}

# scripts/runner-sampler.ps1 -Out <csv> [-MaxMinutes 30]: measurement for CI. About once a second, appends one row of
# machine counters to <csv>: total CPU, the scanner's (MsMpEng) and the kernel's (System) CPU, the three busiest other
# processes, the processor queue, available memory, the process count, and the queue, throughput, latency and idle
# time of the C: and D: drives. Started in the background before the tests and stopped by its exact process id after
# them; it also stops itself after -MaxMinutes, so it can never outlive the job. Errors go to <csv>.log.
#
# Fixed counters: one Get-Counter query held open with -Continuous (one process, one performance-data query, no WMI).
# A wildcard in such a query is expanded once, at its start, so processes that start later are invisible to it; the
# three busiest processes therefore come from Get-Process CPU-time deltas between rows instead. Processes whose times
# cannot be read (protected ones, such as MsMpEng) are skipped there and covered by their own counters. Every figure
# covers the second before its row's timestamp. Process CPU is a percentage of the whole machine (per-core time divided
# by the logical processor count), on the same scale as cpu_total. Timestamps are UTC ISO.
param(
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$MaxMinutes = 30
)
$ErrorActionPreference = 'Continue'
$log = "$Out.log"
$cores = [Environment]::ProcessorCount
$drives = @('C:', 'D:') | Where-Object { Test-Path "$_\" }
$diskCounters = [ordered]@{
  queue = 'Current Disk Queue Length'; avg_queue = 'Avg. Disk Queue Length'; read_Bps = 'Disk Read Bytes/sec'
  write_Bps = 'Disk Write Bytes/sec'; sec_per_transfer = 'Avg. Disk sec/Transfer'; idle_pct = '% Idle Time'
}
$fixed = [ordered]@{
  cpu_total = '\Processor(_Total)\% Processor Time'
  msmpeng_cpu = '\Process(MsMpEng)\% Processor Time'
  system_cpu = '\Process(System)\% Processor Time'
  proc_queue = '\System\Processor Queue Length'
  avail_mb = '\Memory\Available MBytes'
  processes = '\System\Processes'
}
foreach ($d in $drives) {
  foreach ($k in $diskCounters.Keys) { $fixed["$($d.Substring(0, 1).ToLower())_$k"] = "\LogicalDisk($d)\$($diskCounters[$k])" }
}
$perCore = @('msmpeng_cpu', 'system_cpu') # process counters count one core as 100
# Map each counter's path, as Get-Counter returns it (lower case, after the machine name), to its column.
$byPath = @{}
foreach ($k in $fixed.Keys) { $byPath[$fixed[$k].ToLower()] = $k }
$columns = @('t') + @($fixed.Keys) + @('top1', 'top1_cpu', 'top2', 'top2_cpu', 'top3', 'top3_cpu')
$dir = Split-Path -Parent $Out
if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
[IO.File]::AppendAllText($Out, ($columns -join ',') + "`n")
[IO.File]::AppendAllText($log, "start $((Get-Date).ToUniversalTime().ToString('o')) pid $PID cores $cores drives $($drives -join ' ') powershell $($PSVersionTable.PSVersion)`n")

$inv = [Globalization.CultureInfo]::InvariantCulture
$fmt = { param($v) if ($null -eq $v) { '' } else { [Math]::Round([double]$v, 3).ToString($inv) } }
$clock = [Diagnostics.Stopwatch]::StartNew()
$lastCpu = @{}
$lastAt = $clock.Elapsed.TotalMilliseconds
# CPU time of every readable process, keyed by id and name (a reused id under another name starts afresh).
$readCpu = {
  $m = @{}
  foreach ($p in [Diagnostics.Process]::GetProcesses()) {
    try { $m["$($p.Id)|$($p.ProcessName)"] = $p.TotalProcessorTime.TotalMilliseconds } catch { }
    $p.Dispose()
  }
  $m
}
$lastCpu = & $readCpu
$deadline = (Get-Date).AddMinutes($MaxMinutes)
while ((Get-Date) -lt $deadline) {
  try {
    Get-Counter -Counter @($fixed.Values) -SampleInterval 1 -Continuous -ErrorAction SilentlyContinue | ForEach-Object {
      if ((Get-Date) -ge $deadline) { [IO.File]::AppendAllText($log, "deadline reached`n"); exit 0 }
      $row = @{}
      foreach ($s in $_.CounterSamples) {
        if ($s.Status -ne 0) { continue }
        $p = ($s.Path -replace '^\\\\[^\\]+', '').ToLower()
        if ($byPath.ContainsKey($p)) {
          $k = $byPath[$p]
          $row[$k] = if ($perCore -contains $k) { $s.CookedValue / $cores } else { $s.CookedValue }
        }
      }
      $now = $clock.Elapsed.TotalMilliseconds
      $cpu = & $readCpu
      $span = [Math]::Max(1, ($now - $lastAt) * $cores)
      # The three largest deltas in one pass (a plain loop: a pipeline with Sort-Object costs five times as much CPU).
      $k1 = $null; $k2 = $null; $k3 = $null; $v1 = -1.0; $v2 = -1.0; $v3 = -1.0
      foreach ($k in $cpu.Keys) {
        if (-not $lastCpu.ContainsKey($k) -or $k.StartsWith('0|')) { continue } # id 0 is the idle process
        $v = $cpu[$k] - $lastCpu[$k]
        if ($v -gt $v1) { $k3 = $k2; $v3 = $v2; $k2 = $k1; $v2 = $v1; $k1 = $k; $v1 = $v }
        elseif ($v -gt $v2) { $k3 = $k2; $v3 = $v2; $k2 = $k; $v2 = $v }
        elseif ($v -gt $v3) { $k3 = $k; $v3 = $v }
      }
      $lastCpu = $cpu
      $lastAt = $now
      $i = 0
      foreach ($pair in @(@($k1, $v1), @($k2, $v2), @($k3, $v3))) {
        $i++
        if ($null -ne $pair[0]) { $row["top$i"] = $pair[0].Split('|')[1]; $row["top${i}_cpu"] = 100 * $pair[1] / $span }
      }
      $t = $_.Timestamp.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
      $cells = foreach ($c in $columns) {
        if ($c -eq 't') { $t }
        elseif ($c -match '^top\d$') { [string]$row[$c] }
        else { & $fmt $row[$c] }
      }
      [IO.File]::AppendAllText($Out, ($cells -join ',') + "`n")
    }
  } catch {
    [IO.File]::AppendAllText($log, "$((Get-Date).ToUniversalTime().ToString('o')) $($_.Exception.Message)`n")
    Start-Sleep -Seconds 1
  }
}

[CmdletBinding()]
param(
    [string]$TaskName = 'DaemonDownloadsOrganizer'
)

$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidFile = Join-Path $ProjectRoot 'logs\daemon.pid'
$EntryScriptPattern = [Regex]::Escape((Join-Path $ProjectRoot 'src\index.js'))

$Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($Task) {
    Write-Host "Deteniendo tarea programada '$TaskName'..." -ForegroundColor Yellow
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
}

if (Test-Path -LiteralPath $PidFile) {
    $PidRaw = (Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($PidRaw -match '^\d+$') {
        $TargetPid = [int]$PidRaw
        $Proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
        if ($Proc -and $Proc.ProcessName -eq 'node') {
            Write-Host "Terminando proceso Node.js (PID $TargetPid)..." -ForegroundColor Yellow
            Stop-Process -Id $TargetPid -Force -ErrorAction SilentlyContinue
        }
    }
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
}

$MatchingProcs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'wscript.exe' OR Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
        $_.CommandLine -and (
            $_.CommandLine -match $EntryScriptPattern -or
            $_.CommandLine -match [Regex]::Escape((Join-Path $ProjectRoot 'scripts\launch-silent.vbs')) -or
            $_.CommandLine -match [Regex]::Escape((Join-Path $ProjectRoot 'scripts\tray-icon.ps1'))
        )
    }

foreach ($Proc in $MatchingProcs) {
    Write-Host "Terminando proceso residual $($Proc.Name) (PID $($Proc.ProcessId))..." -ForegroundColor Yellow
    Stop-Process -Id $Proc.ProcessId -Force -ErrorAction SilentlyContinue
}

if ($Task) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Tarea programada '$TaskName' eliminada correctamente." -ForegroundColor Green
} else {
    Write-Host "No se encontró ninguna tarea programada llamada '$TaskName'." -ForegroundColor Cyan
}

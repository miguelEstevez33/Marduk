[CmdletBinding()]
param(
    [string]$TaskName = 'DaemonDownloadsOrganizer'
)

$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$VbsLauncher = Join-Path $ProjectRoot 'scripts\launch-silent.vbs'
$NodeModulesPath = Join-Path $ProjectRoot 'node_modules'
$LogsDir = Join-Path $ProjectRoot 'logs'
$LogFile = Join-Path $LogsDir 'movimientos.log'

if (-not (Test-Path -LiteralPath $VbsLauncher)) {
    throw "No se encontró el lanzador silencioso en: $VbsLauncher"
}

$NodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCommand) {
    throw 'Node.js no está instalado o no se encuentra en el PATH.'
}
$NodeExe = $NodeCommand.Source

$WscriptCommand = Get-Command wscript.exe -ErrorAction SilentlyContinue
if (-not $WscriptCommand) {
    throw 'No se encontró wscript.exe en el sistema.'
}
$WscriptExe = $WscriptCommand.Source

if (-not (Test-Path -LiteralPath $NodeModulesPath)) {
    Write-Host 'Instalando dependencias de Node.js (npm install)...' -ForegroundColor Cyan
    Push-Location $ProjectRoot
    try {
        & npm install
        if ($LASTEXITCODE -ne 0) {
            throw "npm install falló con código de salida $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

$ExistingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($ExistingTask) {
    Write-Host "Deteniendo tarea existente '$TaskName'..." -ForegroundColor Yellow
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}

$VbsArgs = "//B //Nologo `"$VbsLauncher`" `"$NodeExe`""
$Action = New-ScheduledTaskAction -Execute $WscriptExe -Argument $VbsArgs -WorkingDirectory $ProjectRoot
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Principal $Principal `
    -Settings $Settings `
    -Description 'Organiza automáticamente la carpeta Descargas en segundo plano sin ventana de consola.' | Out-Null

Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 2

$TaskInfo = Get-ScheduledTask -TaskName $TaskName
Write-Host ''
Write-Host "Servicio '$TaskName' instalado e iniciado correctamente." -ForegroundColor Green
Write-Host "Estado actual : $($TaskInfo.State)"
Write-Host "Node.js       : $NodeExe"
Write-Host "Logs          : $LogFile"
Write-Host ''
Write-Host 'Para ver los logs en tiempo real:' -ForegroundColor Cyan
Write-Host "  Get-Content `"$LogFile`" -Wait -Tail 30"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Collections.Concurrent;
using System.Threading;

public sealed class TrayStdinReader {
    private readonly ConcurrentQueue<string> _queue = new ConcurrentQueue<string>();
    private volatile bool _closed = false;

    public bool IsClosed {
        get { return _closed; }
    }

    public void Start() {
        Thread thread = new Thread(ReadLoop);
        thread.IsBackground = true;
        thread.Start();
    }

    public bool TryDequeue(out string line) {
        return _queue.TryDequeue(out line);
    }

    private void ReadLoop() {
        try {
            string line;
            while ((line = Console.In.ReadLine()) != null) {
                _queue.Enqueue(line);
            }
        } catch {
            // Treat read errors as closed stdin
        } finally {
            _closed = true;
        }
    }
}
"@

[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

[System.Windows.Forms.Application]::EnableVisualStyles()

function Send-TrayAction {
    param(
        [string]$Action,
        [string]$TargetPath = $null
    )
    $payload = if ($TargetPath) {
        @{ action = $Action; path = $TargetPath }
    } else {
        @{ action = $Action }
    }
    $json = $payload | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$projectDir = Split-Path -Parent $scriptDir
$activeIconPath = Join-Path $projectDir 'assets\tray-active.ico'
$pausedIconPath = Join-Path $projectDir 'assets\tray-paused.ico'

$script:customIcons = @()
if (Test-Path -LiteralPath $activeIconPath) {
    $script:activeIcon = New-Object System.Drawing.Icon($activeIconPath)
    $script:customIcons += $script:activeIcon
} else {
    $script:activeIcon = [System.Drawing.SystemIcons]::Application
}

if (Test-Path -LiteralPath $pausedIconPath) {
    $script:pausedIcon = New-Object System.Drawing.Icon($pausedIconPath)
    $script:customIcons += $script:pausedIcon
} else {
    $script:pausedIcon = $script:activeIcon
}

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Icon = $script:activeIcon
$notifyIcon.Text = 'Organizador de Descargas - Activo'
$notifyIcon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenu

$statusItem = New-Object System.Windows.Forms.MenuItem('Estado: Activo')
$statusItem.Enabled = $false

$pauseItem = New-Object System.Windows.Forms.MenuItem('Pausar vigilancia')
$pauseItem.Add_Click({ Send-TrayAction -Action 'toggle_pause' })

$organizeItem = New-Object System.Windows.Forms.MenuItem('Organizar ahora')
$organizeItem.Add_Click({ Send-TrayAction -Action 'organize_now' })

$undoItem = New-Object System.Windows.Forms.MenuItem('Deshacer último movimiento')
$undoItem.Add_Click({ Send-TrayAction -Action 'undo_last' })

$recentMenu = New-Object System.Windows.Forms.MenuItem('Últimos movimientos')
$emptyRecent = New-Object System.Windows.Forms.MenuItem('(Sin movimientos recientes)')
$emptyRecent.Enabled = $false
[void]$recentMenu.MenuItems.Add($emptyRecent)

$reloadItem = New-Object System.Windows.Forms.MenuItem('Recargar reglas (rules.json)')
$reloadItem.Add_Click({ Send-TrayAction -Action 'reload_rules' })

$openLastFolderItem = New-Object System.Windows.Forms.MenuItem('Abrir última carpeta')
$openLastFolderItem.Add_Click({ Send-TrayAction -Action 'open_last_folder' })

$openLogItem = New-Object System.Windows.Forms.MenuItem('Abrir log de movimientos')
$openLogItem.Add_Click({ Send-TrayAction -Action 'open_log' })

$exitItem = New-Object System.Windows.Forms.MenuItem('Salir')

[void]$menu.MenuItems.Add($statusItem)
[void]$menu.MenuItems.Add($pauseItem)
[void]$menu.MenuItems.Add($organizeItem)
[void]$menu.MenuItems.Add($undoItem)
[void]$menu.MenuItems.Add($recentMenu)
[void]$menu.MenuItems.Add((New-Object System.Windows.Forms.MenuItem('-')))
[void]$menu.MenuItems.Add($reloadItem)
[void]$menu.MenuItems.Add($openLastFolderItem)
[void]$menu.MenuItems.Add($openLogItem)
[void]$menu.MenuItems.Add((New-Object System.Windows.Forms.MenuItem('-')))
[void]$menu.MenuItems.Add($exitItem)

$notifyIcon.ContextMenu = $menu

$showMenuMethod = [System.Windows.Forms.NotifyIcon].GetMethod(
    'ShowContextMenu',
    [System.Reflection.BindingFlags]'Instance,NonPublic'
)
if ($null -ne $showMenuMethod) {
    $notifyIcon.Add_MouseUp({
        param($sender, $e)
        if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            $showMenuMethod.Invoke($notifyIcon, $null)
        }
    })
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 150

function Close-TrayHost {
    $timer.Stop()
    $timer.Dispose()
    $notifyIcon.Visible = $false
    $notifyIcon.Dispose()
    foreach ($ico in $script:customIcons) {
        $ico.Dispose()
    }
    [System.Windows.Forms.Application]::Exit()
}

$exitItem.Add_Click({
    Send-TrayAction -Action 'exit'
    Close-TrayHost
})

function Update-TrayState {
    param([psobject]$State)

    if ($null -ne $State.paused) {
        $isPaused = [bool]$State.paused
        if ($isPaused) {
            $statusItem.Text = 'Estado: Pausado'
            $pauseItem.Text = 'Reanudar vigilancia'
            $notifyIcon.Text = 'Organizador de Descargas - Pausado'
            $notifyIcon.Icon = $script:pausedIcon
        } else {
            $statusItem.Text = 'Estado: Activo'
            $pauseItem.Text = 'Pausar vigilancia'
            $notifyIcon.Text = 'Organizador de Descargas - Activo'
            $notifyIcon.Icon = $script:activeIcon
        }
    }

    if ($null -ne $State.recent) {
        $recentMenu.MenuItems.Clear()
        $items = @($State.recent)
        if ($items.Count -eq 0) {
            $placeholder = New-Object System.Windows.Forms.MenuItem('(Sin movimientos recientes)')
            $placeholder.Enabled = $false
            [void]$recentMenu.MenuItems.Add($placeholder)
            return
        }

        foreach ($entry in $items) {
            $label = [string]$entry.label
            if ($label.Length -gt 65) {
                $label = $label.Substring(0, 62) + '...'
            }
            $subItem = New-Object System.Windows.Forms.MenuItem($label)
            $destFolder = [string]$entry.folder
            $subItem.Tag = $destFolder
            $subItem.Add_Click({
                param($sender, $e)
                if ($sender.Tag) {
                    Send-TrayAction -Action 'open_folder' -TargetPath ([string]$sender.Tag)
                }
            })
            [void]$recentMenu.MenuItems.Add($subItem)
        }
    }
}

$stdinReader = New-Object TrayStdinReader
$stdinReader.Start()

$timer.Add_Tick({
    $line = $null
    while ($stdinReader.TryDequeue([ref]$line)) {
        $trimmed = $line.Trim()
        if ($trimmed.Length -gt 0) {
            try {
                $msg = $trimmed | ConvertFrom-Json
                if ($msg.type -eq 'shutdown') {
                    Close-TrayHost
                    return
                }
                if ($msg.type -eq 'state') {
                    Update-TrayState -State $msg
                }
            } catch {
                # Ignore malformed lines from stdin
            }
        }
    }

    if ($stdinReader.IsClosed) {
        Close-TrayHost
    }
})

$timer.Start()
[System.Windows.Forms.Application]::Run()

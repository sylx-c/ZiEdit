<#
.SYNOPSIS
    ZiEdit 60Hz 显示环境与远程桌面 60fps 合成帧率幂等诊断与配置脚本。
.DESCRIPTION
    ZiEdit 60Hz 显示环境与远程桌面 60fps 合成帧率诊断与配置脚本：
    1. 优先通过设置 HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\DWMFRAMEINTERVAL = 15
       解锁远程桌面 60Hz 合成帧率，在不中断活跃远程连接的前提下运行原生性能门禁。
    2. 绝不静默踢断当前活跃远程桌面连接；仅当显式传入 -SwitchConsole -ConfirmSwitch 时，
       才将当前 RDP 会话安全切换至物理显卡欺骗器承载的本地 60Hz console 会话。
#>
[CmdletBinding()]
param(
    [switch]$ApplyRdp60Hz,
    [switch]$SwitchConsole,
    [switch]$ConfirmSwitch,
    [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-InputDesktopLocked {
    # 返回 $true（锁屏）/ $false（未锁屏）/ $null（探测不可用，调用方退回进程判据）。
    # 锁屏时输入桌面切到 Winlogon，普通用户进程打不开（返回 NULL）；LogonUI 进程在登录后可能常驻当前会话，
    # 按进程判定会把已解锁的桌面误判为锁屏。
    try {
        if (-not ('ZiEditInputDesktopProbe' -as [type])) {
            Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ZiEditInputDesktopProbe {
    [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
}
'@
        }
        $handle = [ZiEditInputDesktopProbe]::OpenInputDesktop(0, $false, 0x0001)
        if ($handle -eq [IntPtr]::Zero) { return $true }
        try {
            $name = New-Object System.Text.StringBuilder 256
            $needed = 0
            if (-not [ZiEditInputDesktopProbe]::GetUserObjectInformation($handle, 2, $name, 512, [ref]$needed)) { return $true }
            return $name.ToString() -ne 'Default'
        } finally {
            [void][ZiEditInputDesktopProbe]::CloseDesktop($handle)
        }
    } catch {
        return $null
    }
}

function Get-CurrentSessionInfo {
    $sessions = @()
    try {
        $raw = & query session 2>&1 | Out-String
        foreach ($line in ($raw -split "`r?`n")) {
            # 会话名允许为空：已断开的会话没有挂到任何窗口站，query session 对它不打印会话名
            if ($line -match '^\s*(>?)(\S*)\s+(\S*)\s+(\d+)\s+(\S+)') {
                $sessions += [PSCustomObject]@{
                    Current = ($Matches[1] -eq '>')
                    Name    = $Matches[2]
                    User    = $Matches[3]
                    Id      = [int]$Matches[4]
                    State   = $Matches[5]
                }
            }
        }
    } catch {
        # query session 在部分精简环境不可用时保留基础字段
    }
    $current = $sessions | Where-Object { $_.Current } | Select-Object -First 1
    # 当前会话行存在但没有会话名即已断开：此时不能回退 $env:SESSIONNAME（进程启动时的旧值，会把断开的 RDP 会话当成 console）
    $sessionName = if ($current) {
        [string]$current.Name
    } elseif ($env:SESSIONNAME) {
        $env:SESSIONNAME
    } else {
        'Unknown'
    }
    $isRdp = $sessionName -like 'RDP-*'
    $isConsole = $sessionName -ieq 'Console'
    # 已断开的会话没有活跃显示输出，帧率判据无从谈起
    $isActive = -not ($current -and [string]::IsNullOrEmpty($sessionName))
    $locked = Test-InputDesktopLocked
    if ($null -eq $locked) {
        # 探测不可用时退回进程判据，且只看当前会话：经远程桌面办公时物理控制台（另一个会话）常驻锁屏，
        # 与当前 RDP 会话的桌面是否活跃无关；按全机判定会把已解锁的 RDP 会话误判为锁屏。
        $logonUi = Get-Process -Name 'LogonUI' -ErrorAction SilentlyContinue
        if ($current -and $null -ne $current.Id) {
            $locked = @($logonUi | Where-Object { $_.SessionId -eq $current.Id }).Count -gt 0
        } else {
            $locked = [bool]$logonUi
        }
    }
    return [PSCustomObject]@{
        SessionName = $sessionName
        SessionId   = if ($current) { $current.Id } else { $null }
        State       = if ($current) { $current.State } else { 'Unknown' }
        IsRdp       = $isRdp
        IsConsole   = $isConsole
        IsLocked    = $locked
        IsActive    = $isActive
    }
}

function Get-DisplayInfo {
    $controllers = @()
    try {
        $items = Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue
        foreach ($item in $items) {
            $controllers += [PSCustomObject]@{
                Name        = [string]$item.Name
                Width       = if ($null -ne $item.CurrentHorizontalResolution) { [int]$item.CurrentHorizontalResolution } else { 0 }
                Height      = if ($null -ne $item.CurrentVerticalResolution) { [int]$item.CurrentVerticalResolution } else { 0 }
                RefreshRate = if ($null -ne $item.CurrentRefreshRate) { [int]$item.CurrentRefreshRate } else { 0 }
            }
        }
    } catch {}
    return $controllers
}

$regPaths = @(
    'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations',
    'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp'
)
$regName = 'DWMFRAMEINTERVAL'

function Get-DwmFrameInterval {
    foreach ($candidate in $regPaths) {
        try {
            $prop = Get-ItemProperty -Path $candidate -Name $regName -ErrorAction SilentlyContinue
            if ($null -ne $prop -and $null -ne $prop.$regName) {
                return [int]$prop.$regName
            }
        } catch {}
    }
    return $null
}

$applied = $false
$switched = $false
$notes = New-Object System.Collections.Generic.List[string]

$dwmInterval = Get-DwmFrameInterval
if ($ApplyRdp60Hz) {
    if ($dwmInterval -eq 15) {
        $notes.Add('DWMFRAMEINTERVAL 已为 15（幂等跳过写入）。')
    } else {
        if (-not (Test-IsAdministrator)) {
            throw '配置 HKLM DWMFRAMEINTERVAL=15 需要管理员权限；请以管理员身份运行 pwsh -File scripts/ensure-60hz-display.ps1 -ApplyRdp60Hz。'
        }
        foreach ($candidate in $regPaths) {
            if (-not (Test-Path $candidate)) {
                New-Item -Path $candidate -Force | Out-Null
            }
            New-ItemProperty -Path $candidate -Name $regName -PropertyType DWord -Value 15 -Force | Out-Null
        }
        $dwmInterval = 15
        $applied = $true
        $notes.Add('已写入 DWMFRAMEINTERVAL = 15（DWORD）；重新连接远程桌面后生效，当前连接未被中断。')
    }
}

$session = Get-CurrentSessionInfo
$displays = Get-DisplayInfo
$maxRefresh = 0
foreach ($d in $displays) {
    if ($d.RefreshRate -gt $maxRefresh) { $maxRefresh = $d.RefreshRate }
}

if ($SwitchConsole) {
    if (-not $ConfirmSwitch) {
        throw '安全守卫：切换至本地 console 会话会中断当前远程桌面连接。若确认切换，请显式同时传入 -SwitchConsole -ConfirmSwitch。'
    }
    if (-not (Test-IsAdministrator)) {
        throw '执行 tscon 切换本地 console 会话需要管理员权限。'
    }
    if (-not $session.IsRdp -or $null -eq $session.SessionId) {
        $notes.Add("当前会话为 $($session.SessionName)，无需执行 tscon 切换。")
    } else {
        & tscon $session.SessionId /dest:console
        if ($LASTEXITCODE -ne 0) {
            throw "tscon 切换失败，退出码：$LASTEXITCODE"
        }
        $switched = $true
        $notes.Add("已将 RDP 会话 $($session.SessionId) 切换至本地 60Hz console。")
    }
}

if ($switched) {
    # 切换后会话与显示器都变了，必须重新探测：否则仍按 RDP 分支带着旧值判定，切换后必然继续判失败
    Start-Sleep -Milliseconds 800
    $session = Get-CurrentSessionInfo
    $displays = Get-DisplayInfo
    $maxRefresh = 0
    foreach ($d in $displays) {
        if ($d.RefreshRate -gt $maxRefresh) { $maxRefresh = $d.RefreshRate }
    }
}

$displayOk = if ($session.IsRdp) {
    $dwmInterval -eq 15
} else {
    $maxRefresh -ge 55
}
$readyFor60Hz = $session.IsActive -and (-not $session.IsLocked) -and $displayOk

if (-not $session.IsActive) {
    $notes.Add('当前桌面会话已断开（没有活跃显示输出），无法执行 60Hz 活跃显示门禁；请重新连接远程桌面或在本地控制台登录。')
} elseif ($session.IsLocked) {
    $notes.Add('检测到会话处于锁屏状态（输入桌面非 Default），无法执行 60Hz 活跃显示门禁。')
} elseif ($session.IsRdp -and $dwmInterval -ne 15) {
    $notes.Add('当前处于远程桌面会话且 DWMFRAMEINTERVAL 未设为 15；建议以管理员身份运行 scripts/ensure-60hz-display.ps1 -ApplyRdp60Hz 并重连，避免 32Hz 合成降频。')
}

$result = [PSCustomObject]@{
    timestamp        = (Get-Date).ToString('o')
    isAdmin          = (Test-IsAdministrator)
    session          = $session
    dwmFrameInterval = $dwmInterval
    maxRefreshHz     = $maxRefresh
    displays         = $displays
    applied          = $applied
    switchedConsole  = $switched
    readyFor60Hz     = $readyFor60Hz
    notes            = $notes.ToArray()
}

if ($Json) {
    $result | ConvertTo-Json -Depth 6
} else {
    Write-Output "=== ZiEdit 60Hz Display Diagnostic ==="
    Write-Output "Session         : $($session.SessionName) (Id=$($session.SessionId), State=$($session.State), Active=$($session.IsActive), Locked=$($session.IsLocked))"
    Write-Output "DWMFRAMEINTERVAL: $(if ($null -eq $dwmInterval) { '<unset>' } else { $dwmInterval })"
    Write-Output "MaxRefreshHz    : $maxRefresh Hz"
    Write-Output "ReadyFor60Hz    : $readyFor60Hz"
    foreach ($n in $notes) {
        Write-Output "Note            : $n"
    }
}

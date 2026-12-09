# UI Automation walk probe for gate-md-window.mjs (assistive-technology checks).
# Acts as a real Windows accessibility client: pre-order depth-first walk of the gate app's accessibility tree
# (raw view), counting nodes and elapsed time; optionally finds a text by name and invokes a button by name
# (what a screen-reader user does to "activate"). Read-only apart from that one explicit invocation; only the
# window of -AppPid is touched, never other processes.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tests/gates/uia-walk.ps1 -AppPid <pid>
#        [-Needle <text>] [-Invoke "<button name part>|<part in the other language>"] [-MaxNodes 200000] [-TextLimit 600]
# Prints one JSON line (UTF-8): { nodes, walkMs, found, invoked, invokeError, texts }
# ASCII only on purpose: Windows PowerShell 5.1 decodes BOM-less files with the ANSI code page, and mis-decoded
# multi-byte comment text can swallow the line that follows it.
param(
  [Parameter(Mandatory = $true)][int]$AppPid,
  [string]$Needle = '',
  [string]$Invoke = '',
  [int]$MaxNodes = 200000,
  [int]$TextLimit = 600
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$automation = [System.Windows.Automation.AutomationElement]
# Start from the app's real main window. Neither Process.MainWindowHandle nor a UIA root search by process id is
# usable here: the single-instance plugin owns a visible message-only top-level window (class "<identifier>-sic")
# that can sit above the main window in Z-order after an external open is handed over, and MainWindowHandle then
# resolves to that empty window (0 nodes). Enumerate the process's own top-level windows and take the visible
# window of tao's app window class instead.
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class GateWindowLookup {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  public static IntPtr Find(uint pid, string cls) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) { var c = new StringBuilder(128); GetClassName(h, c, 128); if (c.ToString() == cls) { found = h; return false; } }
      return true; }, IntPtr.Zero);
    return found; }
}
"@
$handle = [GateWindowLookup]::Find([uint32]$AppPid, 'Tauri Window')
if ($handle -eq [IntPtr]::Zero) { @{ error = "no main window for pid $AppPid" } | ConvertTo-Json -Compress; exit 0 }
$window = $automation::FromHandle([int64]$handle)
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
$buttonType = [System.Windows.Automation.ControlType]::Button
$invokeNames = @($Invoke.Split('|') | Where-Object { $_ })
$clock = [System.Diagnostics.Stopwatch]::StartNew()
$stack = New-Object System.Collections.Stack
$count = 0
$found = $false
$target = $null
$texts = New-Object System.Collections.Generic.List[string]
$first = $walker.GetFirstChild($window)
if ($first) { $stack.Push($first) }
while ($stack.Count -gt 0 -and $count -lt $MaxNodes) {
  $element = $stack.Pop()
  $count++
  $name = $element.Current.Name
  if ($name) {
    if ($texts.Count -lt $TextLimit) { $texts.Add($name) }
    if ($Needle -and -not $found -and $name.Contains($Needle)) { $found = $true }
    if ($invokeNames.Count -gt 0 -and -not $target) {
      $matched = $false
      foreach ($part in $invokeNames) { if ($name.Contains($part)) { $matched = $true; break } }
      if ($matched -and $element.Current.ControlType -eq $buttonType) { $target = $element }
    }
  }
  # Push the sibling before the first child so that the child pops first: document order (pre-order).
  $sibling = $walker.GetNextSibling($element)
  if ($sibling) { $stack.Push($sibling) }
  $child = $walker.GetFirstChild($element)
  if ($child) { $stack.Push($child) }
}
$walkMs = [Math]::Round($clock.Elapsed.TotalMilliseconds)
$invoked = $false
$invokeError = $null
if ($target) {
  try {
    $pattern = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $pattern.Invoke()
    $invoked = $true
  } catch { $invokeError = $_.Exception.Message }
}
@{
  nodes = $count
  walkMs = $walkMs
  found = $found
  invoked = $invoked
  invokeError = $invokeError
  texts = $texts
  windowHandle = $handle.ToString()
  windowName = $window.Current.Name
  windowControlType = $window.Current.ControlType.ProgrammaticName
} | ConvertTo-Json -Compress -Depth 3

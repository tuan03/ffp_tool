#Requires -Version 5.1
# One interactive export. Never change Chrome settings or retry an export.
param(
    [ValidatePattern('^[A-Z0-9]{10}$')][string]$Asin,
    [Parameter(Mandatory)][string]$ProfileName,
    [Parameter(Mandatory)][string]$Downloads,
    [switch]$AgentMode, [switch]$CheckOnly, [switch]$RequireVariations,
    [ValidatePattern('^[a-f0-9]{32}$')][string]$ExportToken
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName WindowsBase
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PilotDialog {
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point pos);
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    public static void Click() {
        mouse_event(2, 0, 0, 0, UIntPtr.Zero);
        mouse_event(4, 0, 0, 0, UIntPtr.Zero);
    }
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wparam, string value,
        uint flags, uint timeout, out IntPtr result);
    public static bool SetName(IntPtr edit, string path) {
        IntPtr result;
        return SendMessageTimeout(edit, 0x000C, IntPtr.Zero, path, 2, 2000, out result) != IntPtr.Zero && result != IntPtr.Zero;
    }
    public static bool Save(IntPtr button) {
        IntPtr result;
        return SendMessageTimeout(button, 0x00F5, IntPtr.Zero, null, 2, 3000, out result) != IntPtr.Zero;
    }
}
'@
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$condition = [System.Windows.Automation.PropertyCondition]
$type = [System.Windows.Automation.ControlType]
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

function Stop-Export([string]$Reason) {
    [Console]::WriteLine($Reason)
    exit 1
}

function Get-Controls($Root, $Property, $Value) {
    $Root.FindAll($scope::Descendants, $condition::new($Property, $Value))
}

function Find-Visible($Root, $Kind, [string]$Label) {
    Get-Controls $Root $element::ControlTypeProperty $Kind |
        Where-Object { -not $_.Current.IsOffscreen -and $_.Current.Name -match $Label }
}

function Invoke-UniqueControl($Control) {
    if (@($Control).Count -ne 1 -or !$Control -or !$Control.Current.IsEnabled -or $Control.Current.IsOffscreen) {
        Stop-Export 'CONTROL_UNAVAILABLE'
    }
    $Control.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}

function Get-PilotWindow {
    $matching = @()
    $marked = @()
    $frames = $element::RootElement.FindAll($scope::Children, $condition::new($element::ClassNameProperty, 'Chrome_WidgetWin_1'))
    foreach ($frame in $frames) {
        if ((Get-Process -Id $frame.Current.ProcessId -ErrorAction SilentlyContinue).Name -ne 'chrome') { continue }
        $avatar = Get-Controls $frame $element::ClassNameProperty 'AvatarToolbarButton'
        if ($avatar.Current.Name -cne $ProfileName) { continue }
        $tab = Get-Controls $frame $element::ClassNameProperty 'Tab' |
            Where-Object { $_.Current.Name -eq 'FFP · Kiểm tra số bán Amazon US' }
        $matching += $frame
        if ($tab) { $marked += $frame }
    }
    if ($marked.Count -or !$AgentMode) { return $marked }
    return $matching
}

function Close-OwnedTab {
    if (!$AgentMode -or !$script:ownedTabId -or !$script:finished) { return }
    $tab = Get-Controls $window $element::ClassNameProperty 'Tab' |
        Where-Object { ($_.GetRuntimeId() -join ',') -eq $script:ownedTabId }
    if (@($tab).Count -ne 1 -or !$tab.GetCurrentPattern(
        [System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected) { return }
    $address = Get-Controls $window $element::ClassNameProperty 'OmniboxViewViews'
    $url = $address.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
    if ($url -cnotmatch "^(?:https://)?(?:www\.)?amazon\.com/(?:[^/]+/)?dp/$Asin(?:[/?]|$)") { return }
    $close = Find-Visible $tab $type::Button '^(Đóng|Close)( tab| thẻ)?$'
    if (@($close).Count -eq 1 -and $close.Current.IsEnabled) {
        $close.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    }
}

function Test-OwnedTab {
    $tab = Get-Controls $window $element::ClassNameProperty 'Tab' |
        Where-Object { ($_.GetRuntimeId() -join ',') -eq $script:ownedTabId }
    return (@($tab).Count -eq 1 -and $tab.GetCurrentPattern(
        [System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected)
}

function Test-ManualCheck($Document, $Url) {
    if ($Url -notmatch '^https://www\.amazon\.com/') { return $false }
    if ($Url -match '^https://www\.amazon\.com/ap/signin') { Stop-Export 'AUTH_REQUIRED' }
    if ($Url -match '^https://www\.amazon\.com/(?:checkpoint\b|[^?]*captcha)' -or
        $Document.Current.Name -match '^(Robot Check|Amazon CAPTCHA|Amazon\.com Security Check)') { return $true }
    return [bool](Find-Visible $Document $type::Button '^(Continue shopping|Verify you are human|Continue to shopping)$')
}

function Wait-ForManualCheck {
    if (!$AgentMode) { Stop-Export 'USER_CHECK' }
    [Console]::WriteLine('WAITING_CAPTCHA')
    [Console]::Out.Flush()
    $until = [datetime]::UtcNow.AddSeconds(180)
    # Never interact with the challenge. Re-read the selected document after navigation.
    while ([datetime]::UtcNow -lt $until) {
        Start-Sleep -Seconds 1
        try {
            if (!(Test-OwnedTab)) { continue }
            $doc = $window.FindFirst($scope::Descendants, $condition::new($element::ControlTypeProperty, $type::Document))
            $value = $null
            if (!$doc -or $doc.Current.IsOffscreen -or !$doc.TryGetCurrentPattern(
                [System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) { continue }
            $url = $value.Current.Value
            if (Test-ManualCheck $doc $url) { continue }
            if ($url -cnotmatch "^https://www\.amazon\.com/(?:[^/]+/)?dp/$Asin(?:[/?]|$)") { continue }
            if (!(Test-OwnedTab)) { continue }
            [Console]::WriteLine('CAPTCHA_CLEARED')
            [Console]::Out.Flush()
            return $doc
        } catch [System.Windows.Automation.ElementNotAvailableException] { continue }
    }
    Stop-Export 'USER_CHECK'
}

function Assert-XrayAccess($Root) {
    if (Find-Visible $Root $type::Text '(daily|monthly|usage|search) limit (reached|exceeded)|no (more )?searches left|out of (Xray )?searches') {
        Stop-Export 'XRAY_LIMIT'
    }
    if (Find-Visible $Root $type::Button '^(Sign in|Log in|Login)( to Helium 10)?$') { Stop-Export 'AUTH_REQUIRED' }
}

function Assert-NoPermissionPrompt {
    $prompt = Find-Visible $window $type::Window 'Tải xuống nhiều tệp|Download multiple files'
    if ($prompt) { Stop-Export 'DOWNLOAD_PERMISSION' }
}

function Open-ProductTab {
    Assert-NoPermissionPrompt
    if (!$window.Current.IsEnabled) { Stop-Export 'WINDOW_BLOCKED' }
    $newTab = Get-Controls $window $element::ClassNameProperty 'TabStripControlButton' |
        Where-Object { $_.Current.Name -in @('Thẻ mới', 'New tab') }
    $count = @(Get-Controls $window $element::ClassNameProperty 'Tab').Count
    Invoke-UniqueControl $newTab
    Start-Sleep -Milliseconds 800
    $tabs = @(Get-Controls $window $element::ClassNameProperty 'Tab')
    $selected = $tabs | Where-Object {
        $_.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected
    }
    $address = Get-Controls $window $element::ClassNameProperty 'OmniboxViewViews'
    if ($tabs.Count -ne $count + 1 -or @($selected).Count -ne 1 -or
        $selected.Current.Name -notin @('Thẻ mới', 'New tab') -or @($address).Count -ne 1) {
        Stop-Export 'NEW_TAB_UNAVAILABLE'
    }
    $field = $address.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($field.Current.Value) { Stop-Export 'ADDRESS_IN_USE' }
    $script:ownedTabId = $selected.GetRuntimeId() -join ','
    $target = "https://www.amazon.com/dp/" + $Asin + "?th=1&psc=1"
    $field.SetValue($target)
    $deadline = [datetime]::UtcNow.AddSeconds(5)
    do {
        Start-Sleep -Milliseconds 350
        $suggestion = Find-Visible $window $type::ListItem ('^' + [regex]::Escape($target) + '(,|$)')
    } while (!$suggestion -and [datetime]::UtcNow -lt $deadline)
    if ($field.Current.Value -cne $target -or !$selected.GetCurrentPattern(
        [System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected) { Stop-Export 'ADDRESS_CHANGED' }
    Invoke-UniqueControl $suggestion
    $deadline = [datetime]::UtcNow.AddSeconds(20)
    do {
        Start-Sleep -Milliseconds 600
        $doc = $window.FindFirst($scope::Descendants, $condition::new($element::ControlTypeProperty, $type::Document))
        $value = $null
        if ($doc -and $doc.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) {
            if (!(Test-OwnedTab)) { Stop-Export 'WINDOW_NOT_ACTIVE' }
            if (Test-ManualCheck $doc $value.Current.Value) {
                $null = Wait-ForManualCheck
                return
            }
            if ($value.Current.Value -cmatch "^https://www\.amazon\.com/(?:[^/]+/)?dp/$Asin(?:[/?]|$)") { return }
            if ($value.Current.Value -match '^https://www\.amazon\.com/(?:[^/]+/)?dp/[A-Z0-9]{10}') {
                Stop-Export 'OTHER_ASIN'
            }
        }
    } while ([datetime]::UtcNow -lt $deadline)
    Stop-Export 'TARGET_NOT_ACTIVE'
}

function Get-ProductDocument {
    Assert-NoPermissionPrompt
    $document = $window.FindFirst($scope::Descendants, $condition::new($element::ControlTypeProperty, $type::Document))
    if (!$document -or $document.Current.IsOffscreen) { Stop-Export 'TARGET_NOT_ACTIVE' }
    $url = $document.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
    if (!(Test-OwnedTab)) { Stop-Export 'WINDOW_NOT_ACTIVE' }
    if (Test-ManualCheck $document $url) { return Wait-ForManualCheck }
    if ($url -cnotmatch "^https://www\.amazon\.com/(?:[^/]+/)?dp/$Asin(?:[/?]|$)") { Stop-Export 'TARGET_NOT_ACTIVE' }
    return $document
}

function Get-XrayExport {
    $document = Get-ProductDocument
    $label = Find-Visible $document $type::Text '^Xray$'
    if (!$label) { return }
    if (@($label).Count -ne 1) { Stop-Export 'AMBIGUOUS_XRAY' }
    $header = $walker.GetParent($label)
    Assert-XrayAccess ($walker.GetParent($header))
    if (!(Find-Visible $header $type::Text "^$Asin$")) { Stop-Export 'OTHER_ASIN' }
    Find-Visible ($walker.GetParent($header)) $type::Button '^Export$'
}

function Get-Reports {
    Get-ChildItem -LiteralPath $Downloads -File -Filter 'Helium_10_Xray_*.csv' |
        Where-Object { !$_.LinkType -and $_.Extension -eq '.csv' }
}

function Save-XrayDialog {
    # Chrome can host the standard file chooser in a separate process owned by this frame.
    $dialogs = Get-Controls $window $element::ClassNameProperty '#32770' |
        Where-Object { $_.Current.Name -match '^(Save As|Lưu (dưới dạng|thành))$' -and
            [PilotDialog]::GetWindow($_.Current.NativeWindowHandle, 4) -eq $window.Current.NativeWindowHandle }
    if (!$dialogs) { return $false }
    if (@($dialogs).Count -ne 1) { Stop-Export 'AMBIGUOUS_DIALOG' }
    $filename = Get-Controls $dialogs $element::AutomationIdProperty '1001' |
        Where-Object { $_.Current.ClassName -eq 'Edit' -and !$_.Current.IsOffscreen }
    if (!$filename -or @($filename).Count -ne 1) { Stop-Export 'CHECK_SAVE_DIALOG' }
    $field = $null
    $hasValue = $filename.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$field)
    $value = if ($hasValue) { $field.Current.Value } else { $filename.Current.Name }
    if ($value -notmatch '^Helium_10_Xray_\d{4}-\d{2}-\d{2}( \(\d+\))?(\.csv)?$') {
        Stop-Export 'CHECK_SAVE_DIALOG'
    }
    $token = if ($AgentMode) { $ExportToken } else { [guid]::NewGuid().ToString('N') }
    $path = Join-Path $Downloads ("Helium_10_Xray_" + $Asin + "_" + $token + ".csv")
    if (Test-Path -LiteralPath $path) { Stop-Export 'FILE_EXISTS' }
    $save = Get-Controls $dialogs $element::AutomationIdProperty '1' |
        Where-Object { $_.Current.ClassName -eq 'Button' -and $_.Current.Name -match '^(Save|Lưu)$' -and
            $_.Current.IsEnabled -and !$_.Current.IsOffscreen }
    if (!$save -or @($save).Count -ne 1) { Stop-Export 'CHECK_SAVE_DIALOG' }
    if ($hasValue) { $field.SetValue($path) }
    elseif (![PilotDialog]::SetName($filename.Current.NativeWindowHandle, $path)) { Stop-Export 'CHECK_SAVE_DIALOG' }
    $updated = if ($hasValue) { $field.Current.Value } else { $filename.Current.Name }
    if ($updated -cne $path -or (Test-Path -LiteralPath $path)) { Stop-Export 'CHECK_SAVE_DIALOG' }
    if (![PilotDialog]::Save($save.Current.NativeWindowHandle)) { Stop-Export 'CHECK_SAVE_DIALOG' }
    return $true
}

function Start-Xray {
    $null = Get-ProductDocument
    $handle = $window.Current.NativeWindowHandle
    $null = [PilotDialog]::SetForegroundWindow($handle)
    Start-Sleep -Milliseconds 500
    $action = Get-Controls $window $element::ClassNameProperty 'ToolbarActionView' |
        Where-Object { $_.Current.Name -match '^Helium 10(\r?\n|$)' -and !$_.Current.IsOffscreen }
    if (!$action -or @($action).Count -ne 1 -or !$action.Current.IsEnabled) { Stop-Export 'PIN_HELIUM' }
    # Chrome advertises ExpandCollapse on the pinned toolbar icon but rejects Expand().
    # Use its current rectangle only after checking the window, cursor and exact UIA hit.
    $rect = $action.Current.BoundingRectangle
    $point = [System.Windows.Point]::new([int]($rect.X + $rect.Width/2), [int]($rect.Y + $rect.Height/2))
    $previous = [PilotDialog+Point]::new()
    $cursor = [PilotDialog+Point]::new()
    if ([PilotDialog]::GetForegroundWindow() -ne $handle -or ![PilotDialog]::GetCursorPos([ref]$previous) -or
        ![PilotDialog]::SetCursorPos($point.X, $point.Y)) { Stop-Export 'WINDOW_NOT_ACTIVE' }
    Start-Sleep -Milliseconds 180
    if (!$action.Equals($element::FromPoint($point)) -or [PilotDialog]::GetForegroundWindow() -ne $handle -or
        ![PilotDialog]::GetCursorPos([ref]$cursor) -or $cursor.X -ne $point.X -or $cursor.Y -ne $point.Y) {
        Stop-Export 'WINDOW_NOT_ACTIVE'
    }
    [PilotDialog]::Click()
    if ([PilotDialog]::GetCursorPos([ref]$cursor) -and $cursor.X -eq $point.X -and $cursor.Y -eq $point.Y) {
        $null = [PilotDialog]::SetCursorPos($previous.X, $previous.Y)
    }
    $deadline = [datetime]::UtcNow.AddSeconds(8)
    do {
        Start-Sleep -Milliseconds 350
        $null = Get-ProductDocument
        foreach ($view in (Get-Controls $window $element::ControlTypeProperty $type::Document)) {
            $location = $null
            if ($view.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$location) -and
                $location.Current.Value -cmatch '^chrome-extension://njmehopjdpcckochcggncklnlmikcbnb/') {
                Assert-XrayAccess $view
            }
        }
        $entry = Find-Visible $window $type::Button '^Xray\s*[-–—:]\s*(Amazon )?Product Research\b'
        if ($entry) {
            if (@($entry).Count -ne 1) { Stop-Export 'AMBIGUOUS_XRAY' }
            $popup = $walker.GetParent($entry)
            while ($popup -and $popup.Current.ControlType -ne $type::Document) { $popup = $walker.GetParent($popup) }
            if (!$popup -or $popup.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value -cnotmatch
                '^chrome-extension://njmehopjdpcckochcggncklnlmikcbnb/') { Stop-Export 'WRONG_EXTENSION' }
            Invoke-UniqueControl $entry
            return
        }
    } while ([datetime]::UtcNow -lt $deadline)
    Stop-Export 'XRAY_ENTRY_MISSING'
}

$mutex = [Threading.Mutex]::new($false, 'Local\FFP_XrayExport')
$original = [PilotDialog]::GetForegroundWindow()
try {
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { Stop-Export 'AGENT_BUSY' }
    $windows = @(Get-PilotWindow)
    if ($windows.Count -ne 1) { Stop-Export 'CHROME_PROFILE' }
    $window = $windows[0]
    if ($CheckOnly) {
        # Chrome can mark a pinned extension as disabled on the current page.
        # Only the real export requires an enabled action on the verified Amazon tab.
        $actions = Get-Controls $window $element::ClassNameProperty 'ToolbarActionView' |
            Where-Object { $_.Current.Name -match '^Helium 10(?: disabled)?(\r?\n|$)' -and !$_.Current.IsOffscreen }
        if (@($actions).Count -ne 1) { Stop-Export 'PIN_HELIUM' }
        if (!$actions.Current.IsEnabled -or $actions.Current.Name -match '^Helium 10 disabled') {
            [Console]::WriteLine('INACTIVE_TAB')
        }
        exit 0
    }
    if (!$Asin -or ($AgentMode -and !$ExportToken)) { Stop-Export 'WORKER_ERROR' }
    Open-ProductTab
    Start-Sleep -Seconds 3
    $button = Get-XrayExport
    if (!$button) {
        Start-Xray
        $deadline = [datetime]::UtcNow.AddSeconds(35)
        do {
            Start-Sleep -Milliseconds 650
            $button = Get-XrayExport
        } while (!$button -and [datetime]::UtcNow -lt $deadline)
    }
    if (!$button) { Stop-Export 'XRAY_NOT_READY' }
    # Wait for the variation table, not just the early toolbar skeleton.
    $deadline = [datetime]::UtcNow.AddSeconds($(if ($AgentMode -and !$RequireVariations) { 4 } else { 12 }))
    do {
        Start-Sleep -Milliseconds 500
        $ready = Find-Visible (Get-ProductDocument) $type::Text '^Variations$'
    } while (!$ready -and [datetime]::UtcNow -lt $deadline)
    if (!$ready -and !$AgentMode) { Stop-Export 'VARIATIONS_NOT_READY' }
    if (!$ready -and $RequireVariations) { $script:finished = $true; Stop-Export 'NO_DATA' }
    $button = Get-XrayExport
    $before = @(Get-Reports | ForEach-Object { $_.Name })
    Invoke-UniqueControl $button
    $deadline = [datetime]::UtcNow.AddSeconds(6)
    do {
        Start-Sleep -Milliseconds 250
        $option = Find-Visible (Get-ProductDocument) $type::Text '^\.{3}as a CSV file$'
    } while (!$option -and [datetime]::UtcNow -lt $deadline)
    if (@($option).Count -ne 1 -or !$option) { Stop-Export 'CSV_OPTION_MISSING' }
    Invoke-UniqueControl ($walker.GetParent($option))
    $deadline = [datetime]::UtcNow.AddSeconds(25)
    $saved = $false
    $lastLength = 0
    do {
        Start-Sleep -Milliseconds 500
        Assert-NoPermissionPrompt
        if (!$saved) { $saved = Save-XrayDialog }
        $fresh = @(Get-Reports | Where-Object { $_.Name -notin $before })
        if ($fresh.Count -gt 1) { Stop-Export 'AMBIGUOUS_EXPORT' }
        if ($fresh.Count -eq 1 -and $fresh[0].Length -gt 0) {
            if ($fresh[0].Length -eq $lastLength) { $script:finished = $true; exit 0 }
            $lastLength = $fresh[0].Length
        }
    } while ([datetime]::UtcNow -lt $deadline)
    Stop-Export 'NO_NEW_EXPORT'
} catch {
    Stop-Export 'WINDOWS_UI_FAILED'
} finally {
    try {
        Close-OwnedTab
        if ($AgentMode -and $script:finished -and [PilotDialog]::GetForegroundWindow() -eq $window.Current.NativeWindowHandle) {
            $null = [PilotDialog]::SetForegroundWindow($original)
        }
    } finally {
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

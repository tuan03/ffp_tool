#Requires -Version 5.1
# Only read public listing data on the selected profile. Never read shop-wide sales.
param(
    [Parameter(Mandatory)][string]$ProfileName,
    [ValidatePattern('^[0-9]{6,20}$')][string]$ListingId,
    [switch]$CheckOnly, [switch]$ReadCurrent
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$el = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
$condition = [System.Windows.Automation.PropertyCondition]
$type = [System.Windows.Automation.ControlType]
$valuePattern = [System.Windows.Automation.ValuePattern]::Pattern
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$mutex = [Threading.Mutex]::new($false, 'Local\FFP_XrayExport')
$owned = $null
$locked = $false

function Find-Elements($Root, $Property, $Value) {
    $Root.FindAll($scope::Descendants, $condition::new($Property, $Value))
}
function Find-Class($Root, $Name) {
    Find-Elements $Root $el::ClassNameProperty $Name
}
function Get-ActiveTab {
    Find-Class $window 'Tab' | Where-Object {
        $_.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected
    }
}
function Invoke-One($Control) {
    if (!$Control -or @($Control).Count -ne 1 -or !$Control.Current.IsEnabled -or $Control.Current.IsOffscreen) {
        throw 'WINDOW_NOT_ACTIVE'
    }
    $Control.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Test-Owned {
    $tab = Get-ActiveTab
    return ($tab -and ($tab.GetRuntimeId() -join ',') -eq $script:owned)
}
function Open-Listing {
    $before = @(Find-Class $window 'Tab' | ForEach-Object { $_.GetRuntimeId() -join ',' })
    Invoke-One (Find-Class $window 'TabStripControlButton' | Where-Object { $_.Current.Name -in @('Thẻ mới','New tab') })
    Start-Sleep -Milliseconds 800
    $tab = Get-ActiveTab
    if (!$tab -or $tab.Current.Name -notin @('Thẻ mới','New tab')) { throw 'WINDOW_NOT_ACTIVE' }
    $script:owned = $tab.GetRuntimeId() -join ','
    if ($before -contains $script:owned) { throw 'WINDOW_NOT_ACTIVE' }
    $address = (Find-Class $window 'OmniboxViewViews').GetCurrentPattern($valuePattern)
    if ($address.Current.Value) { throw 'WINDOW_NOT_ACTIVE' }
    $url = "https://www.etsy.com/listing/$ListingId"
    $address.SetValue($url)
    $end = [datetime]::UtcNow.AddSeconds(5)
    do {
        Start-Sleep -Milliseconds 350
        $choice = Find-Elements $window $el::ControlTypeProperty $type::ListItem | Where-Object {
            !$_.Current.IsOffscreen -and $_.Current.Name -match ('^' + [regex]::Escape($url) + '(,|$)')
        }
    } until ($choice -or [datetime]::UtcNow -gt $end)
    if ($address.Current.Value -cne $url -or !(Test-Owned)) { throw 'WINDOW_NOT_ACTIVE' }
    Invoke-One $choice
}
function Get-ListingStats($Doc, $Id) {
    # Related cards also have Sold 24H. Only the main strip is a direct child of #content.
    $label = Find-Elements $Doc $el::NameProperty 'Sold 24H' | Where-Object {
        $walker.GetParent($_).Current.AutomationId -eq 'content'
    }
    if (@($label).Count -ne 1 -or !$label) { return }
    $content = $walker.GetParent($label)
    $texts = @($content.FindAll($scope::Children, $condition::new($el::ControlTypeProperty, $type::Text)) |
        ForEach-Object { $_.Current.Name })
    $end = [Array]::IndexOf($texts, 'HeyEtsy.com')
    $sold = [Array]::IndexOf($texts, 'Sold 24H')
    $total = [Array]::IndexOf($texts, 'Total Sold')
    if ($total -lt 0 -or $sold -lt 0 -or $end -le $sold+1 -or $end -le $total+1) { return }
    $dates = @(Find-Elements $content $el::NameProperty 'Created' | Where-Object {
        $_.Current.ControlType -eq $type::Text -and
        $walker.GetParent($walker.GetParent($walker.GetParent($_))).Current.AutomationId -eq 'content'
    })
    $created = ''
    if ($dates.Count -eq 1) {
        $dateText = $walker.GetNextSibling($walker.GetParent($dates[0])).Current.Name
        if ($dateText -match '^(\d{2}/\d{2}/\d{4})\b') { $created = $Matches[1] }
    }
    $stats = @{ id=$Id; sold=$texts[$sold+1]; total=$texts[$total+1]; created=$created }
    $daily = [Array]::IndexOf($texts, 'Avg/day')
    if ($daily -ge 0 -and $daily+1 -lt $end) { $stats.daily = $texts[$daily+1] }
    return $stats
}

try {
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'AGENT_BUSY' }
    $frames = $el::RootElement.FindAll($scope::Children, $condition::new($el::ClassNameProperty, 'Chrome_WidgetWin_1'))
    $window = $frames | Where-Object {
        (Get-Process -Id $_.Current.ProcessId -ErrorAction SilentlyContinue).Name -eq 'chrome' -and
        (Find-Class $_ 'AvatarToolbarButton').Current.Name -ceq $ProfileName
    } | Select-Object -First 1
    if (!$window) { throw 'CHROME_PROFILE' }
    if (!$CheckOnly -and !$ReadCurrent) {
        if (!$ListingId) { throw 'NO_DATA' }
        Open-Listing
    }
    $deadline = [datetime]::UtcNow.AddSeconds(100)
    $waiting = $false
    $first = $true
    $expanded = $false
    while ([datetime]::UtcNow -lt $deadline) {
        if (!$first) { Start-Sleep -Milliseconds 1700 }
        $first = $false
        if ($owned -and !(Test-Owned)) { throw 'WINDOW_NOT_ACTIVE' }
        $doc = $window.FindFirst($scope::Descendants, $condition::new($el::ControlTypeProperty, $type::Document))
        $value = $null
        if (!$doc -or !$doc.TryGetCurrentPattern($valuePattern,[ref]$value)) { continue }
        $url = $value.Current.Value
        if ($url -notmatch '^https://(?:www\.)?etsy\.com/') {
            if (!$owned) { throw 'OPEN_LISTING' }
            continue
        }
        $labels = @(Find-Elements $doc $el::ControlTypeProperty $type::Text | Select-Object -First 35 |
            ForEach-Object { $_.Current.Name })
        if (($labels -join ' ') -match 'verify you are human|are you a human|confirm you are human|press and hold|access is temporarily restricted|captcha|xác minh bạn là người') {
            if (!$owned) { throw 'USER_CHECK' }
            if (!$waiting) {
                [Console]::WriteLine('WAITING_CAPTCHA')
                $waiting = $true
                $deadline = [datetime]::UtcNow.AddSeconds(180)
            }
            continue
        }
        if ($waiting) {
            [Console]::WriteLine('CAPTCHA_CLEARED')
            $waiting = $false
            $deadline = [datetime]::UtcNow.AddSeconds(100)
        }
        if ($labels -match '(?:login|sign in|log in).{0,16}heyetsy|heyetsy.{0,16}(?:login|sign in|log in)') { throw 'AUTH_REQUIRED' }
        if ($labels -match 'daily limit reached|quota exceeded') { throw 'HEYETSY_LIMIT' }
        if ($url -notmatch '^https://(?:www\.)?etsy\.com/(?:[a-z-]{2,8}/)?listing/([0-9]{6,20})(?:[/?#]|$)') {
            if (!$owned) { throw 'OPEN_LISTING' }
            continue
        }
        $id = $Matches[1]
        if ($ListingId -and $ListingId -ne $id) { throw 'NO_DATA' }
        $stats = Get-ListingStats $doc $id
        if ($stats -and $stats.sold -notmatch 'loading' -and $value.Current.Value -eq $url) {
            if ($CheckOnly) { [Console]::WriteLine('READY') }
            else { [Console]::WriteLine(($stats | ConvertTo-Json -Compress)) }
            break
        }
        if ($labels -match 'this (item|listing) is (currently )?(unavailable|no longer available)|listing has been removed') { throw 'NO_DATA' }
        if (!$owned) { throw 'OPEN_LISTING' }
        if (!$expanded) {
            $button = Find-Class $doc 'li2-btn is-primary' | Where-Object { $_.Current.Name -in @('Xem biểu đồ','View chart','Show chart') }
            if ($button) {
                $expanded = $true
                $button.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()
            }
        }
    }
    if (!$stats) {
        if ($waiting) { throw 'USER_CHECK' }
        if (!(Find-Class $doc 'heyetsy-li2 li2-mount')) { throw 'HEYETSY_MISSING' }
        throw 'TIMEOUT'
    }
} catch {
    $reason = $_.Exception.Message
    if ($reason -notmatch '^(OPEN_LISTING|AGENT_BUSY|CHROME_PROFILE|WINDOW_NOT_ACTIVE|NO_DATA|USER_CHECK|AUTH_REQUIRED|HEYETSY_LIMIT|HEYETSY_MISSING|TIMEOUT)$') {
        $reason = 'CHROME_ACCESS'
    }
    [Console]::WriteLine($reason)
    exit 1
} finally {
    try {
        if ($owned -and !$waiting -and (Test-Owned)) {
            $target = (Find-Class $window 'OmniboxViewViews').GetCurrentPattern($valuePattern).Current.Value
            if ($target -match "^(?:https://)?(?:www\.)?etsy\.com/(?:[a-z-]{2,8}/)?listing/$ListingId(?:[/?#]|$)") {
                Invoke-One (Find-Elements (Get-ActiveTab) $el::ControlTypeProperty $type::Button |
                    Where-Object { $_.Current.Name -match '^(Đóng|Close)( tab| thẻ)?$' })
            }
        }
    } finally {
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

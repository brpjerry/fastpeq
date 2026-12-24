<#
.SYNOPSIS
Installs, upgrades and removes fastpeq with the MSI and the setup program of a
build, and fails when one of them leaves something other than it should.

.DESCRIPTION
The Release workflow runs this before it publishes. The upgrades start from the
latest published release, which is downloaded from GitHub.

It is for a machine that is thrown away afterward, and refuses to start where
fastpeq is or was installed. It needs an elevated PowerShell 7.

.EXAMPLE
scripts/check-installers.ps1 -Installers release-windows -Version 0.12.0
#>
param(
  # Folder with the .msi and the -setup.exe to check.
  [Parameter(Mandatory)][string]$Installers,
  # The version they install.
  [Parameter(Mandatory)][string]$Version,
  [string]$Repository = 'brpjerry/fastpeq'
)
$ErrorActionPreference = 'Stop'

$startMenu = 'Microsoft\Windows\Start Menu\Programs'
$shell = New-Object -ComObject WScript.Shell
$script:failed = 0

function Check([string]$what, [bool]$ok, [string]$detail = '') {
  if (-not $ok) { $script:failed++ }
  Write-Host "$($ok ? 'PASS' : 'FAIL')  $what$($detail ? "  [$detail]" : '')"
}

function Find-One([string]$folder, [string]$filter) {
  $found = @(Get-ChildItem -LiteralPath $folder -Filter $filter -File)
  if ($found.Count -ne 1) { throw "Expected one $filter in ${folder}, found $($found.Count)" }
  $found[0].FullName
}

# Download the installers of the latest published release into `$folder`, and
# return its version.
function Get-LatestRelease([string]$folder) {
  $retry = @{ MaximumRetryCount = 4; RetryIntervalSec = 5 }
  $releases = "https://github.com/$Repository/releases"
  # The page of the latest release redirects to its tag.
  $page = Invoke-WebRequest "$releases/latest" @retry
  $tag = $page.BaseResponse.RequestMessage.RequestUri.Segments[-1]
  if ($tag -notmatch '^v\d') { throw "No published release found, got '$tag'" }

  New-Item -ItemType Directory -Force $folder | Out-Null
  Invoke-WebRequest "$releases/download/$tag/SHA256SUMS" -OutFile "$folder\SHA256SUMS" @retry
  foreach ($line in Get-Content "$folder\SHA256SUMS") {
    if ($line -notmatch '^([0-9a-f]{64})\s+(\S+\.(?:msi|exe))$') { continue }
    $hash, $name = $Matches[1], $Matches[2]
    Invoke-WebRequest "$releases/download/$tag/$name" -OutFile "$folder\$name" @retry
    if ((Get-FileHash "$folder\$name").Hash -ne $hash) { throw "$name does not match its checksum" }
  }
  $tag.Substring(1)
}

# What Windows lists under "Installed apps".
function Get-Entries {
  $uninstall = 'Microsoft\Windows\CurrentVersion\Uninstall\*'
  Get-ItemProperty "HKLM:\SOFTWARE\$uninstall", "HKCU:\SOFTWARE\$uninstall", "HKLM:\SOFTWARE\WOW6432Node\$uninstall" -ErrorAction SilentlyContinue |
    Where-Object DisplayName -EQ 'fastpeq'
}

function Invoke-Msi([string]$what, [string[]]$arguments) {
  $log = Join-Path $work "msi-$([guid]::NewGuid()).log"
  $process = Start-Process msiexec -ArgumentList ($arguments + '/qn', '/norestart', '/l*v', "`"$log`"") -Wait -PassThru
  Check $what ($process.ExitCode -eq 0) "exit code $($process.ExitCode)"
  if ($process.ExitCode -ne 0 -and (Test-Path $log)) {
    Get-Content $log | Select-String 'error|return value 3' | Select-Object -First 30 | Out-Host
  }
}

function Invoke-Setup([string]$what, [string]$file, [string[]]$arguments = @()) {
  $process = Start-Process $file -ArgumentList (@('/S') + $arguments) -Wait -PassThru
  Check $what ($process.ExitCode -eq 0) "exit code $($process.ExitCode)"
}

function Test-Shortcut([string]$what, [string]$path, [string]$app) {
  $target = (Test-Path $path) ? $shell.CreateShortcut($path).TargetPath : 'no shortcut'
  Check "$what points at the app" ($target -eq $app) $target
}

# The app is in `$folder`, once, and the Start Menu has it.
function Test-Installed([string]$folder, [string]$expected, [string]$shortcut) {
  $app = Join-Path $folder 'fastpeq.exe'
  $found = (Test-Path $app) ? (Get-Item $app).VersionInfo.ProductVersion : 'no app'
  Check "$expected is in $folder" ($found -eq $expected) $found
  Test-Shortcut 'Start Menu shortcut' $shortcut $app
  $listed = @(Get-Entries).DisplayVersion -join ', '
  # The MSI writes 1.2.3-4 as 1.2.3.4.
  Check "Windows lists $expected, once" ($listed -in $expected, ($expected -replace '-', '.')) $listed
}

function Test-Removed([string]$folder, [string[]]$shortcuts) {
  Check "$folder is gone" (-not (Test-Path $folder))
  foreach ($shortcut in $shortcuts) { Check "$shortcut is gone" (-not (Test-Path $shortcut)) }
  $entries = @(Get-Entries)
  Check 'Windows does not list the app' ($entries.Count -eq 0) ($entries.DisplayVersion -join ', ')
}

# The setup program leaves its folder in this key, and the MSI would install there.
if ((Get-Entries) -or (Test-Path 'HKCU:\Software\fastpeq\fastpeq')) {
  throw 'fastpeq is or was installed on this machine. Run this on a clean one.'
}
$work = Join-Path ([IO.Path]::GetTempPath()) "fastpeq-installers-$([guid]::NewGuid())"
New-Item -ItemType Directory $work | Out-Null

$msi = Find-One $Installers '*.msi'
$setup = Find-One $Installers '*-setup.exe'
$previous = Get-LatestRelease "$work\previous"
$previousMsi = Find-One "$work\previous" '*.msi'
$previousSetup = Find-One "$work\previous" '*-setup.exe'
if ([semver]$previous -ge [semver]$Version) { throw "$previous is published already, so $Version is no upgrade" }

# --- MSI: installs for the whole machine ---------------------------------------

$default = "$env:ProgramFiles\fastpeq"
$custom = 'C:\Audio Tools\fastpeq msi'
$start = "$env:ProgramData\$startMenu\fastpeq\fastpeq.lnk"
$desktop = "$env:PUBLIC\Desktop\fastpeq.lnk"

function Remove-Msi([string]$folder) {
  # All of them, so that a failed upgrade doesn't spoil the checks after it.
  foreach ($entry in @(Get-Entries)) { Invoke-Msi 'MSI removes the app' '/x', $entry.PSChildName }
  Test-Removed $folder (Split-Path $start), $desktop
  # Settings left here would move the next install.
  foreach ($hive in 'HKLM', 'HKCU') {
    $values = (Get-Item "${hive}:\Software\fastpeq\fastpeq" -ErrorAction SilentlyContinue)?.GetValueNames()
    Check "$hive has no values of the MSI left" ($values.Count -eq 0) ($values -join ', ')
  }
}

Write-Host "`n== MSI: install $Version, then remove it"
Invoke-Msi 'MSI installs' '/i', "`"$msi`""
Test-Installed $default $Version $start
Test-Shortcut 'Desktop shortcut' $desktop "$default\fastpeq.exe"
Remove-Msi $default

Write-Host "`n== MSI: upgrade $previous to $Version, then remove it"
Invoke-Msi "MSI of $previous installs" '/i', "`"$previousMsi`""
Test-Installed $default $previous $start
Invoke-Msi 'MSI upgrades' '/i', "`"$msi`""
Test-Installed $default $Version $start
Test-Shortcut 'Desktop shortcut' $desktop "$default\fastpeq.exe"
Remove-Msi $default

Write-Host "`n== MSI: the same in a folder of the user's choice, without the desktop shortcut"
Invoke-Msi "MSI of $previous installs" '/i', "`"$previousMsi`"", "INSTALLDIR=`"$custom`""
Test-Installed $custom $previous $start
Remove-Item $desktop -ErrorAction SilentlyContinue
# Pinning the app to the taskbar makes a copy of its Start Menu shortcut.
$pin = Join-Path $work 'pin.lnk'
Copy-Item $start $pin -ErrorAction SilentlyContinue
Invoke-Msi 'MSI upgrades' '/i', "`"$msi`""
Test-Installed $custom $Version $start
Check 'nothing is in the default folder' (-not (Test-Path $default))
Check 'the desktop shortcut stays deleted' (-not (Test-Path $desktop))
$remembered = "$((Get-ItemProperty 'HKLM:\Software\fastpeq\fastpeq' -ErrorAction SilentlyContinue).InstallDir)"
Check 'the next upgrade will find the folder' ($remembered.TrimEnd('\') -eq $custom) $remembered
Test-Shortcut 'A taskbar pin' $pin "$custom\fastpeq.exe"
# See "Vendored WiX template" in the README. The new shortcut is the next pin.
foreach ($link in $pin, $start) {
  $icon = (Test-Path $link) ? $shell.CreateShortcut($link).IconLocation : 'no shortcut'
  Check "$(Split-Path $link -Leaf) takes its icon from the app" ($icon -match '^,') $icon
}
Remove-Msi $custom

# --- Setup program: installs for the current user ------------------------------
# After the MSI, because it leaves its folder in the registry for a next install,
# and the MSI would use that too.

$default = "$env:LOCALAPPDATA\fastpeq"
$custom = 'C:\Audio Tools\fastpeq setup'
$start = "$env:APPDATA\$startMenu\fastpeq.lnk"
$desktop = Join-Path ([Environment]::GetFolderPath('Desktop')) 'fastpeq.lnk'

function Remove-Setup([string]$folder) {
  $uninstaller = Join-Path $folder 'uninstall.exe'
  if (Test-Path $uninstaller) { Invoke-Setup 'Setup removes the app' $uninstaller }
  # The uninstaller goes on from a copy of itself after it has returned, and takes
  # the app off the list last.
  $deadline = (Get-Date).AddSeconds(60)
  while (((Test-Path $folder) -or (Get-Entries)) -and (Get-Date) -lt $deadline) { Start-Sleep 1 }
  Test-Removed $folder $start, $desktop
}

Write-Host "`n== Setup: install $Version, then remove it"
Invoke-Setup 'Setup installs' $setup
Test-Installed $default $Version $start
Remove-Setup $default

Write-Host "`n== Setup: upgrade $previous to $Version in a folder of the user's choice, then remove it"
# /D has to be the last argument and takes no quotes.
Invoke-Setup "Setup of $previous installs" $previousSetup "/D=$custom"
Test-Installed $custom $previous $start
Invoke-Setup 'Setup upgrades' $setup
Test-Installed $custom $Version $start
Check 'nothing is in the default folder' (-not (Test-Path $default))
Remove-Setup $custom

Write-Host "`n$script:failed checks failed"
if ($script:failed) { exit 1 }

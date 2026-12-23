<#
.SYNOPSIS
Builds Synapse from source and installs it for the current Windows user.

.DESCRIPTION
Needs Node.js 24 or later, Rust 1.92 or later with the MSVC build tools, Git and 64-bit
Python 3.12.
Installs to %LOCALAPPDATA%\Programs\Synapse. To use other folders, copy
docs\profiles\machine.example.json to synapse.local.json and edit it first.
The version it replaces stays in the previous folder and can still be opened there.

.PARAMETER Config
Machine file to use instead of synapse.local.json.

.PARAMETER GetRuntime
Download the tested llama.cpp Vulkan build if it is missing.

.PARAMETER SkipBuild
Install the last build without rebuilding or testing it.

.PARAMETER NoShortcut
Do not add a desktop shortcut.
#>
param([string]$Config, [switch]$GetRuntime, [switch]$SkipBuild, [switch]$NoShortcut)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = Split-Path -Parent $PSScriptRoot
$appData = Join-Path $env:LOCALAPPDATA 'app.synapse.workspace'

function Invoke-Step([string]$Fault, [scriptblock]$Command) {
    & $Command
    if ($LASTEXITCODE) { throw $Fault }
}
function Test-Inside([string]$Path, [string]$Folder) {
    ([IO.Path]::GetFullPath($Path) + '\').StartsWith([IO.Path]::GetFullPath($Folder).TrimEnd('\') + '\', 'OrdinalIgnoreCase')
}
function Save-Settings($Settings, [string]$Path) {
    $Settings | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $Path -Encoding UTF8
}

# With no other machine file, an upgrade keeps the one it installed before.
$installed = Join-Path $env:LOCALAPPDATA 'Programs\Synapse\synapse.json'
if (!$Config) {
    $Config = (Join-Path $repo 'synapse.local.json'), $installed |
        Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
$machine = [pscustomobject]@{}
if ($Config) { $machine = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json }
$destination = [IO.Path]::GetFullPath($(if ($machine.install) { $machine.install } else { Split-Path $installed }))
$target, $settings, $engine, $previous, $venv, $new =
    'Synapse.exe', 'synapse.json', 'engine', 'previous', '.venv', ('synapse.new-' + [guid]::NewGuid()) | ForEach-Object { Join-Path $destination $_ }

# An update replaces these folders, so they must come from this script.
$others = @($engine, $previous, $target, $settings, $venv | Where-Object { Test-Path -LiteralPath $_ })
$ours = (Test-Path -LiteralPath $settings) -and !(Test-Path -LiteralPath "$destination\uninstall.exe")
if ($ours) {
    $ours = ((Test-Path -LiteralPath "$engine\worker.py") -and (Test-Path -LiteralPath $target)) -or
        ((Test-Path -LiteralPath "$previous\engine\worker.py") -and (Test-Path -LiteralPath "$previous\Synapse.exe"))
}
if ($others -and !$ours) {
    throw "Choose another folder to install to. This one has something else in it: $($others -join ', ')"
}
if (Test-Inside $destination $repo) { throw 'Choose a folder to install to outside this repository.' }
$used = $repo, $Config, $machine.data, $machine.python, $machine.runtimes.vulkan, $machine.runtimes.cuda
foreach ($path in $used | Where-Object { $_ }) {
    if ($engine, $previous, $new | Where-Object { Test-Inside $path $_ }) {
        throw "Every update replaces the folder that $path is in. Move it, or choose another folder to install to."
    }
}
foreach ($item in $machine.env.PSObject.Properties) {
    $value = if ($item.Name -eq 'PATH') { "$($item.Value);$env:PATH" } else { $item.Value }
    Set-Item -LiteralPath "env:$($item.Name)" -Value $value
}

$tools = if ($SkipBuild) { @{} } else { @{ 'npm.cmd' = 'Node.js 24 or later'; cargo = 'Rust 1.92 or later (MSVC)'; git = 'Git' } }
if (!$machine.python) { $tools.py = 'Python 3.12 with its launcher' }
$missing = $tools.Keys | Where-Object { !(Get-Command $_ -ErrorAction SilentlyContinue) } | ForEach-Object { $tools[$_] }
if ($missing) { throw "Install these first: $($missing -join ', ')" }
if (!$SkipBuild) {
    # An old version would only fail minutes later, with an unclear message.
    foreach ($need in ('node', 'Node.js', '24.0'), ('cargo', 'Rust', '1.92')) {
        $found = "$(& $need[0] --version)" -replace '^\D*(\d+\.\d+).*', '$1'
        if (($found -as [version]) -lt [version]$need[2]) {
            $now = if ($found) { " $((Get-Command $need[0]).Source) is version $found." }
            throw "Install $($need[1]) $($need[2]) or later.$now"
        }
    }
}
if (Get-Process | Where-Object { $_.Path -and (Test-Inside $_.Path $destination) }) {
    throw 'Close Synapse and its running tests before updating.'
}

$python = $machine.python
if (!$python) {
    $lock = Join-Path $repo 'engine\requirements.txt'
    $ready = $venv | Where-Object {
        (Test-Path -LiteralPath "$_\requirements.txt") -and
        (Get-FileHash -LiteralPath "$_\requirements.txt").Hash -eq (Get-FileHash -LiteralPath $lock).Hash
    } | Select-Object -First 1
    $python = Join-Path $(if ($ready) { $ready } else { "$new\.venv" }) 'Scripts\python.exe'
    if (!$ready) {
        # The installed version keeps the environment it was tested with.
        Invoke-Step 'Install 64-bit Python 3.12 first.' { py -3.12 -m venv "$new\.venv" }
        Invoke-Step 'Python packages could not be installed.' {
            & $python -m pip install --quiet --disable-pip-version-check --require-hashes --only-binary :all: -r $lock
        }
        Copy-Item -LiteralPath $lock -Destination "$new\.venv"
    }
}

$build = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $repo 'apps\desktop\src-tauri\target' }
Push-Location (Join-Path $repo 'apps\desktop')
try {
    if (!$SkipBuild) {
        # Leaves the builder's own folder names out of the program.
        $env:CARGO_ENCODED_RUSTFLAGS = "--remap-path-prefix=$env:USERPROFILE=~", "--remap-path-prefix=$repo=synapse" -join [char]0x1f
        Invoke-Step 'Desktop packages could not be installed.' { npm.cmd ci }
        Invoke-Step 'Frontend checks failed.' { npm.cmd run check }
        Invoke-Step 'Frontend build failed.' { npm.cmd run build }
        Invoke-Step 'Frontend tests failed.' { npm.cmd test }
        Invoke-Step 'Engine tests failed.' { & $python -m unittest discover -s "$repo\engine" }
        Invoke-Step 'Windows build failed.' { cargo build --release --locked --manifest-path src-tauri/Cargo.toml }
    }
} finally { Pop-Location }

# Everything is prepared in a folder of its own, so a fault up to here changes nothing.
New-Item -ItemType Directory -Force -Path $new | Out-Null
New-Item -ItemType Directory -Path "$new\engine" | Out-Null
Copy-Item -LiteralPath "$build\release\synapse.exe" -Destination "$new\Synapse.exe"
Get-ChildItem "$repo\engine\*.py" -Exclude 'test_*' | Copy-Item -Destination "$new\engine"
$app = [ordered]@{}
foreach ($key in 'python', 'data', 'runtimes', 'cli') { if ($machine.$key) { $app[$key] = $machine.$key } }
Save-Settings $app "$new\synapse.json"

# The old version is kept once it is complete. After an interrupted update it is kept already.
if ((Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath "$engine\worker.py")) {
    New-Item -ItemType Directory -Path "$new\previous" | Out-Null
    Copy-Item -LiteralPath $target, $engine -Destination "$new\previous" -Recurse
    $old = Get-Content -LiteralPath $settings -Raw -Encoding UTF8 | ConvertFrom-Json
    if (!$old.python -and !(Test-Path -LiteralPath "$new\.venv")) {
        $old | Add-Member -NotePropertyName python -NotePropertyValue "$venv\Scripts\python.exe"
    }
    Save-Settings $old "$new\previous\synapse.json"
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
    Move-Item -LiteralPath "$new\previous" -Destination $previous
}
if (Test-Path -LiteralPath $engine) {
    try { Move-Item -LiteralPath $engine -Destination "$new\engine.old" }
    catch { throw "Nothing was installed. Another program is using $engine." }
}
Move-Item -LiteralPath "$new\synapse.json" -Destination $settings -Force
if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination "$new\old.exe" }
if (Test-Path -LiteralPath "$new\.venv") {
    if (Test-Path -LiteralPath $venv) {
        $wanted = (Test-Path -LiteralPath $previous) -and !(Test-Path -LiteralPath "$previous\.venv")
        Move-Item -LiteralPath $venv -Destination $(if ($wanted) { $previous } else { "$new\venv.old" })
    }
    Move-Item -LiteralPath "$new\.venv" -Destination $venv
}
Move-Item -LiteralPath "$new\engine" -Destination $engine
Move-Item -LiteralPath "$new\Synapse.exe" -Destination $target
Remove-Item -LiteralPath $new -Recurse -Force -ErrorAction SilentlyContinue

$runtime = if ($machine.runtimes.vulkan) { $machine.runtimes.vulkan } else { Join-Path $appData 'runtime\vulkan' }
if (!(Test-Path -LiteralPath "$runtime\llama-server.exe")) {
    if ($GetRuntime) {
        $source = (Get-Content -LiteralPath "$PSScriptRoot\downloads.json" -Raw | ConvertFrom-Json).llama
        $zip = Join-Path $env:TEMP 'synapse-llama.zip'
        Invoke-WebRequest -UseBasicParsing -OutFile $zip -Uri $source.url
        if ((Get-FileHash $zip).Hash -ne $source.sha256) {
            throw 'The llama.cpp download does not match its published checksum.'
        }
        Expand-Archive -LiteralPath $zip -DestinationPath $runtime
        Remove-Item -LiteralPath $zip
    } else {
        Write-Output "llama.cpp is not in $runtime. Run this again with -SkipBuild -GetRuntime, or unpack a build there."
    }
}

if (!$NoShortcut) {
    $shortcut = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Synapse.lnk'
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
    if (!(Test-Path -LiteralPath $shortcut) -or $link.TargetPath -eq $target) {
        $link.TargetPath = $target
        $link.WorkingDirectory = $destination
        $link.IconLocation = "$target,0"
        $link.Description = 'Synapse local workspaces and agents'
        $link.Save()
    }
}
Write-Output "Installed $target"

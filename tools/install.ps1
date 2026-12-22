<#
.SYNOPSIS
Builds Synapse from source and installs it for the current Windows user.

.DESCRIPTION
Needs Node.js 24 or later, Rust 1.92 or later with the MSVC build tools, Git and 64-bit
Python 3.12.
Installs to %LOCALAPPDATA%\Programs\Synapse. To use other folders, copy
docs\profiles\machine.example.json to synapse.local.json and edit it first.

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

# With no other machine file, an upgrade keeps the one it installed before.
$installed = Join-Path $env:LOCALAPPDATA 'Programs\Synapse\synapse.json'
if (!$Config) {
    $Config = (Join-Path $repo 'synapse.local.json'), $installed |
        Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
$machine = [pscustomobject]@{}
if ($Config) { $machine = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json }
$destination = if ($machine.install) { $machine.install } else { Split-Path $installed }
$data = if ($machine.data) { $machine.data } else { Join-Path $appData 'data' }
$target = Join-Path $destination 'Synapse.exe'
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
if (Get-Process -Name Synapse -ErrorAction SilentlyContinue | Where-Object Path -eq $target) {
    throw 'Close Synapse before updating.'
}

$python = $machine.python
if (!$python) {
    $venv = Join-Path $destination '.venv'
    $python = Join-Path $venv 'Scripts\python.exe'
    $lock = Join-Path $repo 'engine\requirements.txt'
    $done = Join-Path $venv 'requirements.txt'
    if (!(Test-Path -LiteralPath $python)) {
        Invoke-Step 'Install 64-bit Python 3.12 first.' { py -3.12 -m venv $venv }
    }
    if (!(Test-Path -LiteralPath $done) -or (Get-FileHash $lock).Hash -ne (Get-FileHash $done).Hash) {
        Invoke-Step 'Python packages could not be installed.' {
            & $python -m pip install --quiet --disable-pip-version-check --require-hashes --only-binary :all: -r $lock
        }
        Copy-Item -LiteralPath $lock -Destination $done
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

New-Item -ItemType Directory -Force -Path $destination | Out-Null
$engine = Join-Path $destination 'engine'
if (Test-Path -LiteralPath $target) {
    # An older version cannot read settings saved by a newer one, so its database is
    # kept beside it for a rollback.
    $previous = Join-Path $destination 'previous'
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
    New-Item -ItemType Directory -Path $previous | Out-Null
    Copy-Item -LiteralPath $target, $engine -Destination $previous -Recurse
    if (Test-Path -LiteralPath "$data\synapse.sqlite") {
        Copy-Item -LiteralPath "$data\synapse.sqlite" -Destination "$data\synapse.previous.sqlite"
    }
}
Copy-Item -LiteralPath "$build\release\synapse.exe" -Destination $target
if (Test-Path -LiteralPath $engine) { Remove-Item -LiteralPath $engine -Recurse -Force }
New-Item -ItemType Directory -Path $engine | Out-Null
Get-ChildItem "$repo\engine\*.py" -Exclude 'test_*' | Copy-Item -Destination $engine
$app = [ordered]@{}
foreach ($key in 'python', 'data', 'runtimes', 'cli') { if ($machine.$key) { $app[$key] = $machine.$key } }
$app | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath "$destination\synapse.json" -Encoding UTF8

$runtime = if ($machine.runtimes.vulkan) { $machine.runtimes.vulkan } else { Join-Path $appData 'runtime\vulkan' }
if (!(Test-Path -LiteralPath "$runtime\llama-server.exe")) {
    if ($GetRuntime) {
        $zip = Join-Path $env:TEMP 'synapse-llama-b13529.zip'
        Invoke-WebRequest -UseBasicParsing -OutFile $zip -Uri 'https://github.com/ggml-org/llama.cpp/releases/download/b13529/llama-b13529-bin-win-vulkan-x64.zip'
        if ((Get-FileHash $zip).Hash -ne '74178d48d1178938448d2645e90a6becfa1af6cb9c2091a4a5296234f0ec308c') {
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

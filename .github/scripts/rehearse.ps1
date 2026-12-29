# The user of a GitHub-hosted runner is an administrator, but the rehearsal needs a standard
# user. The account, its files and anything it still runs are discarded with the runner.
$ErrorActionPreference = "Stop"
if ($env:RUNNER_ENVIRONMENT -ne "github-hosted") {
    throw "This creates a Windows account, so it only runs on a GitHub-hosted runner."
}

$name = "rehearsal"
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$password = ConvertTo-SecureString ([Convert]::ToBase64String($bytes) + "aA1!") -AsPlainText -Force
New-LocalUser $name -Password $password | Out-Null
Add-LocalGroupMember -SID "S-1-5-32-545" -Member $name

$root = "$env:SystemDrive\synapse-rehearsal"
$source = "$root\source"
$log = "$root\rehearsal.log"
New-Item -ItemType Directory $source | Out-Null
icacls $root /grant "${name}:(OI)(CI)M" | Out-Null
if ($LASTEXITCODE) { throw "The rehearsal folder could not be shared with its account." }
Get-ChildItem -LiteralPath $env:GITHUB_WORKSPACE -Force |
    Where-Object Name -ne ".git" |
    Copy-Item -Destination $source -Recurse -Force

$tools = foreach ($tool in "python", "node") {
    Split-Path (Get-Command $tool -CommandType Application | Select-Object -First 1).Source
}
$start = New-Object Diagnostics.ProcessStartInfo
$start.FileName = $env:ComSpec
$start.Arguments = "/d /s /c `"set `"PATH=$($tools -join ';');%PATH%`"&& " +
    "python tools/rehearse.py <nul >`"$log`" 2>&1`""
$start.WorkingDirectory = $source
$start.UserName = $name
$start.Password = $password
$start.LoadUserProfile = $true
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
# Reading or changing the variables of $start would hand over those of the runner. Untouched,
# Windows makes new ones from the account's profile, which also has its own copy of Rust.
$process = [Diagnostics.Process]::Start($start)
$ended = $process.WaitForExit(50 * 60 * 1000)
Get-Content $log -Encoding UTF8
if (-not $ended) { throw "The rehearsal did not end within 50 minutes." }
$code = $process.ExitCode
if ($code -ne 0) { throw "The rehearsal failed with exit code $code." }

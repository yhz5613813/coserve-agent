param(
    [Parameter(Mandatory=$true)][ValidateSet('edit','reopen','control','write')][string] $Phase,
    [Parameter(Mandatory=$true)][string] $Cases,
    [switch] $StepSolid
)
$ErrorActionPreference = 'Stop'
if ([Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0) { throw 'Requires Windows session 0' }
if (Get-Process CNEXT,CATSTART -ErrorAction SilentlyContinue | Where-Object SessionId -eq 0) { throw 'Session 0 occupied' }
if ($Cases -notmatch '^[a-z0-9_]+(,[a-z0-9_]+)*$') { throw 'Expected comma-separated research cases' }
$env:CS_OFFLINE_DIR = (Get-Location).Path
$env:CS_OFFLINE_PHASE = $Phase
$env:CS_OFFLINE_CASES = $Cases
$env:TEMP = $env:CS_OFFLINE_DIR
$env:TMP = $env:CS_OFFLINE_DIR
if ($StepSolid) {
    if ($Phase -eq 'edit') { throw 'STEP solids do not have editable dimensions' }
    $macro = Join-Path $PSScriptRoot 'step_solid_v5.CATScript'
} else {
    if ($Phase -notin 'edit','reopen') { throw 'Use -StepSolid for STEP tests' }
    $macro = Join-Path $PSScriptRoot 'independent_v5.CATScript'
}
$log = Join-Path $env:CS_OFFLINE_DIR "$Phase.txt"
if (Test-Path $log) { throw "Already attempted $Phase in this directory" }
if (!$env:CATIA_CATSTART -or !$env:CATIA_ENV -or !$env:CATIA_DIRENV -or
    $env:CATIA_ENV -match '["\r\n]' -or $env:CATIA_DIRENV -match '["\r\n]') {
    throw 'Provide CATIA_CATSTART, CATIA_ENV and CATIA_DIRENV for the installation under test'
}
$launcher = Get-Item -LiteralPath $env:CATIA_CATSTART
if ($launcher.Name -ine 'CATSTART.exe') { throw 'Expected CATSTART.exe' }
$bin = $launcher.DirectoryName
$app = Get-Item -LiteralPath (Join-Path $bin 'CNEXT.exe')
$env:CS_OFFLINE_EXE = $app.FullName
if ($macro -match '\s') { throw 'Stage the test macro in a path without spaces' }
$arg = '-run "CNEXT.exe -batch -macro ' + $macro + '" -env "' + $env:CATIA_ENV + '" -direnv "' + $env:CATIA_DIRENV + '" -nowindow'
$process = Start-Process $launcher.FullName -ArgumentList $arg -WorkingDirectory $bin -PassThru
"CATSTART pid=$($process.Id) session=$($process.SessionId) version=$($app.VersionInfo.ProductVersion)" | Tee-Object "$Phase.launch.txt"
$timeoutMs = if ($StepSolid) { 120000 } else { 49000 }
if (-not $process.WaitForExit($timeoutMs)) { throw "Timed out waiting for CATSTART $($process.Id)" }
"exit=$($process.ExitCode)" | Tee-Object "$Phase.launch.txt" -Append
$lines = @(Get-Content $log)
$lines
if ($process.ExitCode -ne 0 -or $lines.Count -eq 0 -or $lines[-1] -ne 'DONE') { throw 'Incomplete batch' }

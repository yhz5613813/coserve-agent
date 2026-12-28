# Maintainer build: compile the single-file offline installer after build-app.ps1 and build-payload.ps1.
# Needs Inno Setup 7 at F:\code\CADFlow\tools\inno and the files of apps/desktop/installer/offline copied to F:\code\CADFlow\build\installer.
# Output: F:\code\CADFlow\build\dist\CoServe-AI-<version>-win-x64-offline-unsigned.exe and its .sha256.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
function Must($what) { if ($LASTEXITCODE -ne 0) { Write-Host "FAILED: $what"; exit 1 } }
$Build = 'F:\code\CADFlow\build'
$Payload = "$Build\payload"
$unpacked = "$Build\src\apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\win-unpacked"
foreach ($f in 'CoServe AI.exe', 'coserve-portable', 'resources\castudio') { if (-not (Test-Path (Join-Path $unpacked $f))) { Write-Host "FAILED: win-unpacked lacks $f"; exit 1 } }
foreach ($f in 'runtime\python\python.exe', 'runtime\calculix\ccx.exe', 'runtime\thermal\python\python.exe') { if (-not (Test-Path (Join-Path $Payload $f))) { Write-Host "FAILED: payload lacks $f"; exit 1 } }
robocopy $unpacked "$Payload\app" /MIR /NFL /NDL /NJH /NJS /NP | Out-Null; if ($LASTEXITCODE -ge 8) { Write-Host 'FAILED: stage app'; exit 1 }
# Cache the upstream binary beside the other pinned downloads, outside the disposable source tree.
$gitZip = 'MinGit-2.56.1.2-64-bit.zip'
$gitHash = 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28'
$downloads = New-Item -ItemType Directory -Force "$Build\cache\downloads" -ErrorAction Stop
$archive = Join-Path $downloads.FullName $gitZip
if (-not (Test-Path $archive)) {
  & curl.exe -fLsS --retry 2 -o "$archive.download" "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/$gitZip"; Must 'download MinGit'
  if ((Get-FileHash "$archive.download" -Algorithm SHA256 -ErrorAction Stop).Hash -ne $gitHash) { throw 'MinGit download checksum mismatch' }
  Move-Item "$archive.download" $archive -ErrorAction Stop
} elseif ((Get-FileHash $archive -Algorithm SHA256 -ErrorAction Stop).Hash -ne $gitHash) { throw 'Cached MinGit checksum mismatch' }
$gitDir = "$Payload\runtime\mingit"
if (Test-Path $gitDir) { Remove-Item $gitDir -Recurse -Force -ErrorAction Stop }
New-Item -ItemType Directory $gitDir -ErrorAction Stop | Out-Null
& tar.exe -xf $archive -C $gitDir; Must 'extract MinGit'
if (-not (Test-Path "$gitDir\cmd\git.exe")) { throw 'MinGit lacks cmd\git.exe' }
Copy-Item "$Build\src\castudio\THIRD_PARTY_NOTICES.md" "$Payload\app\resources\castudio\THIRD_PARTY_NOTICES.md" -Force -ErrorAction Stop
# CadFlow upstream has shipped different native builds with the same version.
# Refresh the staged interpreter before computing stamps, even on a same-version upgrade.
$wheels = @(Get-ChildItem "$Payload\app\resources\castudio\resources\cadflow-wheel" -File -Filter 'cadflow-*.whl' -ErrorAction Stop)
if ($wheels.Count -ne 1) { throw 'Expected exactly one bundled CadFlow wheel' }
$py = "$Payload\runtime\python\python.exe"
& $py -I -B -m pip --isolated install --no-index --no-deps --no-compile --force-reinstall $wheels[0].FullName
Must 'stage bundled CadFlow'
@'
import json, sys, zipfile
from pathlib import Path
import cadflow
with zipfile.ZipFile(sys.argv[1]) as wheel:
    files = [n for n in wheel.namelist() if n.startswith('cadflow/') and n.lower().endswith(('.py', '.dll'))]
    if 'cadflow/cadflow_core.dll' not in files:
        sys.exit('Missing native CadFlow core')
    if 'cadflow/design.py' not in files:
        sys.exit('Bundled CadFlow lacks design.py. Repack the wheel from the current Python frontend.')
    for name in files:
        if (Path(cadflow.__file__).parent.parent / name).read_bytes() != wheel.read(name):
            sys.exit('CadFlow payload mismatch: ' + name)

def check_record(shape, engine, op):
    record = json.loads(json.dumps(cadflow.design_record(shape), allow_nan=False))
    node, = record['nodes']
    if not (record['version'] == 2 and record['engine'] == engine and node['id'] == record['root']
            and node['op'] == op and node['params']['width'] == 2
            and node['direct_parameters']['width'] == 'W' and node['parameter_refs']['width'] == ['W']
            and any(p['name'] == 'W' and p['value'] == 2 for p in record['parameters'])):
        sys.exit('CadFlow design_record v2 check failed for ' + engine)

with cadflow.Model() as model:
    box = model.box(cadflow.var('W', 2), 3, 4)
    if not abs(box.volume - 24) <= 1e-6:
        sys.exit('CadFlow volume check failed')
    check_record(box, 'Model', 'box')
with cadflow.GraphSession():
    box = cadflow.make_box_rsolid(cadflow.var('W', 2), 3, 4)
check_record(box, 'GraphSession', 'make_box_rsolid')
print('CADFLOW_PAYLOAD_OK', len(files), 'design_record v2 Model GraphSession', Path(sys.argv[1]).name)
'@ | & $py -I -B - $wheels[0].FullName
Must 'verify bundled CadFlow'
# The payload Python was staged once; refresh castudio_runtime from this app build so editor fixes ship.
robocopy "$Payload\app\resources\castudio\resources\castudio-runtime\castudio_runtime" "$Payload\runtime\python\Lib\site-packages\castudio_runtime" /MIR /NFL /NDL /NJH /NJS /NP /XD '__pycache__' | Out-Null; if ($LASTEXITCODE -ge 8) { Write-Host 'FAILED: refresh castudio_runtime'; exit 1 }
Copy-Item "$Build\tools\vc_redist.x64.exe" "$Payload\vc_redist.x64.exe" -Force
# A per-user install cannot run vc_redist (it needs an administrator), so the thermal Python carries the two runtime DLLs its
# packages import from the system (cudss and rtree load msvcp140.dll, cudss_mtlayer loads vcomp140.dll), taken from the CalculiX runtime.
foreach ($dll in 'msvcp140.dll', 'vcomp140.dll') { Copy-Item "$Payload\runtime\calculix\$dll" "$Payload\runtime\thermal\python\$dll" -Force -ErrorAction Stop }
$version = (Get-Content "$Build\src\apps\desktop\package.json" -Raw | ConvertFrom-Json).version
# The installer compares one stamp per runtime. Relative paths and file contents
# identify the staged component independently of build timestamps and app versions.
$ErrorActionPreference = 'Stop'
$sha = [Security.Cryptography.SHA256]::Create()
$stampDefines = foreach ($name in 'python','calculix','mingit','thermal') {
  $dir = "$Payload\runtime\$name"
  $files = [IO.Directory]::GetFiles($dir, '*', [IO.SearchOption]::AllDirectories)
  [Array]::Sort($files, [StringComparer]::Ordinal)
  $manifest = New-Object Text.StringBuilder
  foreach ($file in $files) {
    $stream = [IO.File]::OpenRead($file)
    try { $digest = [BitConverter]::ToString($sha.ComputeHash($stream)) } finally { $stream.Dispose() }
    [void]$manifest.AppendLine($digest + ' ' + $file.Substring($dir.Length + 1))
  }
  $stamp = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($manifest.ToString()))).Replace('-','').ToLowerInvariant()
  "/D$($name)Stamp=$stamp"
}
$sha.Dispose()
New-Item -ItemType Directory -Force "$Build\dist" | Out-Null
& 'F:\code\CADFlow\tools\inno\ISCC.exe' /Q "/DAppVersion=$version" "/DPayload=$Payload" @stampDefines "/O$Build\dist" "$Build\installer\coserve-ai.iss"; Must 'ISCC'
$setup = Get-Item "$Build\dist\CoServe-AI-$version-win-x64-offline-unsigned.exe"
'{0}  {1}' -f (Get-FileHash $setup.FullName -Algorithm SHA256).Hash.ToLower(), $setup.Name | Set-Content "$($setup.FullName).sha256" -Encoding ASCII
'{0} {1:N0} MB' -f $setup.Name, ($setup.Length / 1MB)
Write-Host "BUILD_INSTALLER_OK $version"

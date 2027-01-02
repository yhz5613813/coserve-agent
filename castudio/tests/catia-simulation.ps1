# Exercise the production export function without touching the running object table or CATIA.
$ErrorActionPreference = 'Stop'
$resources = Join-Path $PSScriptRoot '..\..\plugins\coserve-catia\resources'
. (Join-Path $resources 'catia-session.ps1')
$scriptFile = Join-Path $resources 'catia.ps1'
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $scriptFile), [ref]$null, [ref]$null)
$fn = $ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Export-Plate'}, $false)
# The extracted function has no script file. Resolve its sibling modules in the plugin directory.
. ([scriptblock]::Create($fn.Extent.Text.Replace('$PSScriptRoot', '$resources')))
function Method($obj,$name,$code) { Add-Member -InputObject $obj -MemberType ScriptMethod -Name $name -Value $code }
function Assert-True($ok,$message) { if (!$ok) { throw $message } }
function Test-CatiaForeground([int]$processId) { return [bool]$log.helperForeground }
function Get-CatiaInputTick { return 12345 }
$registration = Get-CatiaCommand '"D:\DassaultSystemes\B33\win_b64\code\bin\CNEXT.exe" -env CATIA_P3.V5-6R2023.B33 -direnv "C:\ProgramData\DassaultSystemes\CATEnv_R33x64" -private secret'
Assert-True ($registration.environment -eq 'CATIA_P3.V5-6R2023.B33' -and $registration.directory -eq 'C:\ProgramData\DassaultSystemes\CATEnv_R33x64') 'Lost environment'
Assert-True ($registration.Count -eq 3 -and $registration.path -like '*\CNEXT.exe') 'Unexpected command-line disclosure'
foreach ($sample in @(
    @{exe='C:\Program Files\Dassault Systemes\B21\intel_a\code\bin\CNEXT.exe'; environment='Prototype'; directory='E:\V5 Environments'},
    @{exe='E:\Engineering Tools\production\CNEXT.exe'; environment='Project V5'; directory='C:\User Settings\CATEnv'},
    @{exe='Z:\CATIA\CNEXT.exe'; environment=''; directory=''}
)) {
    $commandLine = '"' + $sample.exe + '"'
    if ($sample.environment) { $commandLine += ' -direnv "' + $sample.directory + '" -env "' + $sample.environment + '"' }
    $found = Get-CatiaCommand $commandLine
    Assert-True ($found.path -eq $sample.exe -and $found.environment -eq $sample.environment -and $found.directory -eq $sample.directory) 'Unexpected dependence on an installation directory or release'
}
# Substitute the static COM lookup only inside this scope. Never query a real CATIA session.
& {
    $source = Get-Content -LiteralPath (Join-Path $resources 'catia-session.ps1') -Raw
    $lookup = "[Runtime.InteropServices.Marshal]::GetActiveObject('CATIA.Application')"
    Assert-True ($source.Contains($lookup)) 'Update the simulated COM lookup before running this test'
    . ([scriptblock]::Create($source.Replace($lookup, '(Get-TestApplication)')))
    $rot = @{calls=0}
    function Get-TestApplication { $rot.calls++; return $fakeApplication }
    function Test-CatiaForeground([int]$processId) { if ($processId -eq 102) { throw 'Checked another desktop session' }; return $foreground }
    function Get-Process { @{SessionId=4} }
    function Get-CimInstance { $rows }
    function Test-Path { $true }
    function Get-Item($LiteralPath) { @{FullName=$LiteralPath} }
    function Get-AuthenticodeSignature { @{Status='Valid'; SignerCertificate=@{Subject='Dassault Systemes'}} }
    $file = 'E:\CNEXT.exe'
    $fakeApplication = @{FullName=$file; Documents=@()}
    $manual = @{path=$file}
    $local = @{SessionId=4; ProcessId=101; ExecutablePath=$file; CommandLine='"E:\CNEXT.exe" -env "Team V5"'}
    $remote = @{SessionId=6; ProcessId=102; ExecutablePath=$file}
    $rows = @($remote, $local)
    foreach ($foreground in $true,$null) {
        foreach ($operation in 'Probe','Export','Assembly','InspectReference','Skeleton','MeasureBoundaries','Locate') {
            $result = Get-CatiaConnection $manual $false $operation
            Assert-True ($result.state -eq 'user-busy' -and !$rot.calls) 'Accessed COM before ruling out foreground or modal CATIA'
        }
    }
    $foreground=$false
    $rows = @($remote, @{SessionId=4; ProcessId=103; ExecutablePath='F:\Other\CNEXT.exe'})
    $result = Get-CatiaConnection $manual $false
    Assert-True ($result.state -eq 'session-mismatch' -and !$result.application) 'Accepted an instance outside the current session'
    $rows = @($remote, $local)
    $result = Get-CatiaConnection $manual $false
    Assert-True ($result.state -eq 'connected' -and $result.active.pid -eq 101 -and $result.application) 'Rejected a unique local instance without a selected environment'
    $result = Get-CatiaConnection @{path=$file; environment='Other'} $false
    Assert-True ($result.state -eq 'wrong-instance' -and !$result.application) 'Ignored an explicit environment'
    $rows += @{SessionId=4; ProcessId=104; ExecutablePath=$file}
    $result = Get-CatiaConnection $manual $false
    Assert-True ($result.state -eq 'wrong-instance' -and !$result.application) 'Accepted ambiguous local instances'
}
$log = @{}
$generic = [pscustomobject]@{Name='solid.stp'}
$imported = [pscustomobject]@{Name='solid.CATPart';Part=[pscustomobject]@{}}
Method $imported ExportData { param($file,$kind) $log.saved = $file }
Method $imported Close { $log.closed = $true }
$documents = [pscustomobject]@{Count=0}
Method $documents Open { param($file) $this.Count=1; return $generic }
Method $documents Item { param($index) return $imported }
$app = [pscustomobject]@{Documents=$documents; DisplayFileAlerts=$true}
$typed = Open-OwnedDocument $app 'solid.stp'
Assert-True ([object]::ReferenceEquals($typed,$imported)) 'Expected the newly added PartDocument'
Close-OwnedDocument $app $typed
Assert-True ($log.closed -and $app.DisplayFileAlerts) 'Use the new typed PartDocument, never the STEP proxy'
$log.closed = $false
try { $null = Open-OwnedDocument $app 'solid.stp'; throw 'Accepted existing document' }
catch { if ($_.Exception.Message -notmatch 'already open') { throw } }
Assert-True (!$log.closed) 'Closed an existing document'

# A failed STEP import can leave a CATProduct. Do not close a different part opened concurrently.
$other = [pscustomobject]@{Name='model.CATPart'}
$assembly = [pscustomobject]@{Name='source-test.CATProduct'}
Method $assembly Close { $log.assemblyClosed = $true }
$failedDocs = [pscustomobject]@{Count=1}
Method $failedDocs Item { param($index) return @($imported,$other,$assembly)[$index-1] }
Method $failedDocs Open { $this.Count=3; return $assembly }
$failedApp = [pscustomobject]@{Documents=$failedDocs;DisplayFileAlerts=$true}
Add-Member -InputObject $failedApp -MemberType ScriptProperty -Name ActiveDocument -Value { throw 'No active window' }
Assert-True ($null -eq (Get-PreviousDocument $failedApp)) 'Expected no active window'
Method $other Activate { $log.restored=$true }
Restore-Document $other
Assert-True (!$log.restored) 'Reactivated another document'
try { $null = Open-OwnedDocument $failedApp 'source-test.stp'; throw 'Accepted product' }
catch { if ($_.Exception.Message -notmatch 'Cannot identify') { throw } }
Assert-True ($log.assemblyClosed -and !$log.closed -and $failedApp.DisplayFileAlerts) 'Incorrect import cleanup'
# A generic proxy plus an unrelated same-name part cannot prove ownership.
& {
    $foreign = [pscustomobject]@{Name='solid.CATPart';Path='C:\user';Saved=$true}
    Method $foreign Close { $log.foreignClosed=$true }
    $docs = [pscustomobject]@{Count=0}
    Method $docs Open { $this.Count=1; $app.ActiveDocument=$foreign; return $generic }
    Method $docs Item { return $foreign }
    $app = [pscustomobject]@{Documents=$docs;ActiveDocument=$null;Windows=@{Count=0};DisplayFileAlerts=$true}
    $catiaGuard = New-CatiaGuard $app $PID Export ''
    try { $null = Open-OwnedDocument $app 'C:\stage\solid.stp'; throw 'Accepted unverified owner' }
    catch { if ($_.Exception.Message -ne 'CATIA_USER_BUSY') { throw } }
    Assert-True (!$log.foreignClosed -and !$catiaGuard.owned.Count -and $app.DisplayFileAlerts) 'Claimed an unrelated STEP result'
}
function New-Collection {
    $items = [pscustomobject]@{Entries=@();Count=0}
    Method $items Track { param($value) $this.Entries += $value; $this.Count++ }
    Method $items Item {
        param($key)
        if ($key -is [int]) { return $this.Entries[$key-1] }
        foreach ($entry in $this.Entries) { if ($entry.Name -eq $key) { return $entry } }
        throw "Missing saved item: $key"
    }
    return $items
}

function Test-Plate([double]$unit,[int]$direction,$points,$spec=$null,[switch]$Traditional,[switch]$SwitchAfterOperand) {
    $mockDirection = $direction
    $p = @{ kind='plate'; LENGTH=200; WIDTH=100; THICKNESS=8; HOLE_DIAMETER=10; points=$points }
    if ($spec) { $p=$spec; $points=$spec.points }
    if ($p.kind -eq 'history') { $p = $p | ConvertTo-Json -Depth 8 | ConvertFrom-Json }
    $log = @{ saved=$false; closed=$false; activated=$false; viewerRead=$false; lines=@(); holes=@(); lengths=@(); parallel=0 }
    $tools = [pscustomobject]@{}
    Method $tools CreatePoint { param($x,$y) $log.pin=[pscustomobject]@{X=$x;Y=$y}; return $log.pin }
    Method $tools CreateClosedCircle { param($x,$y,$r) [pscustomobject]@{CenterPoint=$null} }
    Method $tools CreateLine {
        param($x1,$y1,$x2,$y2)
        $line = [pscustomobject]@{StartPoint=$null;EndPoint=$null}
        $log.lines += $line
        return $line
    }
    Method $tools Item {
        param($index)
        Assert-True ($index -eq 1) 'Expected language-independent axis index'
        return [pscustomobject]@{HorizontalReference='HDirection';VerticalReference='VDirection'}
    }
    $sketches = New-Collection
    $features = New-Collection
    Method $sketches Add {
        param($plane)
        $constraints = New-Collection
        Method $constraints AddBiEltCst {
            param($kind,$a,$b)
            if ($kind -eq 8) { $log.parallel++ }
            else {
                $value = if ($b -eq 'VDirection') { $a.X } else { $a.Y }
                Assert-True (($kind -eq 2 -and $value -eq 0) -or ($kind -eq 1 -and $value -ne 0)) 'bad position constraint'
            }
            $constraint = [pscustomobject]@{Name=''; Type=$kind; Dimension=@{Value=0}}
            $this.Track($constraint)
            return $constraint
        }
        Method $constraints AddMonoEltCst {
            param($kind,$a)
            $constraint = [pscustomobject]@{Name=''; Type=$kind; Dimension=@{Value=0}}
            if ($kind -in 5,14) { $log.lengths += $constraint }
            $this.Track($constraint)
            return $constraint
        }
        $profile = [pscustomobject]@{Name='';GeometricElements=$tools;Constraints=$constraints}
        Method $profile OpenEdition { return $tools }
        Method $profile CloseEdition {}
        $this.Track($profile)
        return $profile
    }
    Method $tools AddNewPad {
        param($sk,$height)
        $log.height=$height
        $result = [pscustomobject]@{Name='';Sketch=$sk;FirstLimit=@{Dimension=@{Value=$height}}}
        $features.Track($result)
        return $result
    }
    Method $tools AddNewHoleFromSketch {
        param($sk,$depth)
        Assert-True ($depth -gt $log.height -and $sk.Name -like '* - position') 'bad hole'
        $a=$log.pin.X; $b=$log.pin.Y
        $h = [pscustomobject]@{Name='';Diameter=@{Value=0};BottomLimit=@{LimitMode=0};X=$a;Y=$b;Direction=$mockDirection}
        Method $h Reverse { $this.Direction = -$this.Direction }
        $log.holes += $h
        $features.Track($h)
        return $h
    }
    $log.ops = @()
    $bodyFactory = [pscustomobject]@{}
    Method $bodyFactory Add {
        $result = [pscustomobject]@{Name='';Sketches=$sketches;Shapes=$features;HybridShapes=(New-Collection)}
        Method $result InsertHybridShape {
            param($item)
            if ($Traditional) { throw 'Surface inserted into a traditional Body' }
            $this.HybridShapes.Track($item)
        }
        return $result
    }
    function New-Boolean($op,$tool) {
        $log.ops += $op
        if ($SwitchAfterOperand) { $app.ActiveDocument = [pscustomobject]@{Name='user.CATPart'} }
        $result = [pscustomobject]@{Name='';Body=$tool}
        $features.Track($result)
        return $result
    }
    Method $tools AddNewAdd { param($other) return New-Boolean 'union' $other }
    Method $tools AddNewRemove { param($other) return New-Boolean 'cut' $other }
    Method $tools AddNewPlaneOffset {
        param($plane,$offset,$flip)
        $log.offset=$offset
        $log.plane=$plane
        return [pscustomobject]@{Name='';Offset=@{Value=$offset}}
    }
    $groups = New-Collection
    Method $groups Add {
        $result = [pscustomobject]@{Name='';HybridShapes=(New-Collection);Bodies=@();HybridBodies=@();HybridSketches=@()}
        Method $result AppendHybridShape { param($item) $this.HybridShapes.Track($item) }
        $this.Track($result)
        return $result
    }
    Method $tools AddNewPointCoord { param($x,$y,$z) return [pscustomobject]@{Name='';X=@{Value=$x};Y=@{Value=$y};Z=@{Value=$z}} }
    Method $tools AddNewLinePtPt { param($a,$b) return [pscustomobject]@{Name='';PtOrigine=$a;PtExtremity=$b} }
    Method $tools AddNewPlane3Points { param($a,$b,$c) return [pscustomobject]@{Name='';First=$a;Second=$b;Third=$c} }
    $analysis = @{Volume=0}
    $model = [pscustomobject]@{MainBody=$bodyFactory.Add();InWorkObject=$null;HybridBodies=$groups;Bodies=$bodyFactory;HybridShapeFactory=$tools;OriginElements=@{PlaneXY='XY';PlaneYZ='YZ';PlaneZX='ZX'};ShapeFactory=$tools}
    # Exercise formula ownership and the persisted datum values. Evaluation needs live CATIA.
    $parameters = [pscustomobject]@{}
    $formulaInputs = [Collections.Generic.List[object]]::new()
    Method $parameters GetNameToUseInRelation {
        param($dimension)
        Assert-True ($null -ne $dimension.Value) 'Missing dimension'
        if (!$formulaInputs.Contains($dimension)) { $formulaInputs.Add($dimension) }
        return 'Dimension'+$formulaInputs.IndexOf($dimension)
    }
    $relations = [pscustomobject]@{}
    Method $relations CreateFormula {
        param($label,$comment,$target,$expression)
        Assert-True ($expression -and !$target.OptionalRelation) 'Missing or duplicate datum formula'
        $inputs = @([regex]::Matches($expression,'Dimension(\d+)') | ForEach-Object { [int]$_.Groups[1].Value } | Sort-Object -Unique)
        $target.OptionalRelation = [pscustomobject]@{Name=$label;Activated=$true;Value=$expression;Indexes=$inputs;NbInParameters=$inputs.Count}
        Method $target.OptionalRelation GetInParameter { param($i) $formulaInputs[$this.Indexes[$i-1]] }
    }
    Add-Member -InputObject $model -NotePropertyMembers @{Parameters=$parameters;Relations=$relations}
    Method $model UpdateObject { param($item) Assert-True ($item.Name.Length -gt 0) 'Unnamed datum' }
    Method $model IsUpToDate { param($item) return $null -ne $item }
    Method $model IsInactive { return $false }
    Method $model CreateReferenceFromObject {
        param($item)
        if ($item.Z -and $item.Name) { return [pscustomobject]@{DisplayName=$item.Name} }
        return $item
    }
    Method $model Update {
        if ($p.kind -eq 'history') { return }
        if (!$log.height) { return }
        $area = if ($spec) { [Math]::PI*[Math]::Pow($log.lengths[0].Dimension.Value,2) }
                else { $log.lengths[0].Dimension.Value * $log.lengths[1].Dimension.Value }
        foreach ($h in $log.holes) {
            if ($h.Direction -eq -2) { throw 'Cut away from material' }
            if ($h.Direction -gt 0) { $area -= [math]::PI * [math]::Pow($h.Diameter.Value/2,2) }
        }
        $analysis.Volume = $area*$log.height/$unit
    }
    $selection = [pscustomobject]@{VisProperties=[pscustomobject]@{}}
    $selection | Add-Member ScriptProperty Count2 { $log.selected.Count }
    Method $selection Clear { $log.selected=@() }
    Method $selection Add { param($item) $log.selected+= $item }
    Method $selection.VisProperties SetShow {
        param($mode)
        Assert-True ($mode -eq 1 -and $log.selected.Count -and $log.selected -notcontains $model.MainBody) 'Unexpected visibility change'
        if ($p.kind -ne 'history') { Assert-True ($log.selected.Count -eq 1 -and $log.selected[0] -eq $groups.Entries[0]) 'Only hide the datum group' }
        foreach ($item in $log.selected) { $item | Add-Member -Force NoteProperty Show $mode }
    }
    Method $selection.VisProperties GetShow { param([ref]$show) $show.Value=$log.selected[0].Show; return 0 }
    $newDoc = [pscustomobject]@{Selection=$selection;Part=$model;Product=@{Analyze=$analysis};Name='Part1.CATPart';FullName='Part1.CATPart';Path='';Saved=$false}
    Method $newDoc SaveAs {
        param($target)
        $log.saved = $target -eq 'mock.CATPart'
        $log.scratch = $target -like '*\failed-*.CATPart'
        $this.FullName=$target
        $this.Name=$target
        $this.Saved=$true
    }
    Method $newDoc Close {
        Assert-True ($this.Saved -and $app.DisplayFileAlerts) 'Discarded edits or suppressed alerts'
        $log.closed=$true
        $documents.Count=0
        $app.Windows.Count=0
        $app.ActiveDocument=$null
    }
    $documents = [pscustomobject]@{Count=0}
    Method $documents Add {
        param($kind)
        Assert-True ($kind -eq 'Part') 'wrong document'
        $this.Count=1
        $app.Windows.Count=1
        $app.ActiveDocument=$newDoc
        $log.helperForeground=$true
        return $newDoc
    }
    Method $documents Open {
        param($file)
        Assert-True ($file -eq 'mock.CATPart') 'wrong saved part'
        $this.Count=1
        $app.Windows.Count=1
        $app.ActiveDocument=$newDoc
        $log.reopened=$true
        return $newDoc
    }
    Method $documents Item { param($index) Assert-True ($index -eq 1 -and $this.Count -eq 1) 'invalid document index'; return $newDoc }
    $app = [pscustomobject]@{Documents=$documents; ActiveDocument=$null;Windows=@{Count=0}}
    $app | Add-Member ScriptProperty DisplayFileAlerts { $true } { $log.alertWrite=$true; throw 'Changed file alerts' }
    $catiaGuard = New-CatiaGuard $app $PID Export ''
    if ($Traditional) {
        $app | Add-Member NoteProperty SettingControllers ([pscustomobject]@{})
        Method $app.SettingControllers Item { [pscustomobject]@{HybridDesignMode=$false} }
    }
    $newDoc | Add-Member NoteProperty Application $app
    Method $newDoc Activate { $log.activated=$true }
    $app | Add-Member ScriptProperty ActiveWindow { $log.viewerRead=$true; throw 'Unexpected camera access' }
    try { Export-Plate $app $p 'mock.CATPart' }
    catch {
        if ($SwitchAfterOperand -and $_.Exception.Message -eq 'CATIA_USER_BUSY') {
            Assert-True ($log.ops.Count -eq 1 -and !$log.saved -and !$log.scratch -and !$log.closed -and
                !$log.alertWrite -and $catiaGuard.cleanupPending) 'Continued a multi-input Boolean after a document switch'
            Write-Output 'PASS interrupted multi-input Boolean'
            return
        }
        if ($direction -ne 0 -or $_.Exception.Message -notmatch 'could not be verified') { throw }
    }
    Assert-True (!$SwitchAfterOperand) 'Missed a document switch between operands'
    Assert-True (!$log.alertWrite -and $app.DisplayFileAlerts -and $log.helperForeground) 'Unexpected alert or foreground behavior'
    if ($direction -eq 0) {
        Assert-True (!$log.saved -and $log.scratch -and $log.closed -and !$documents.Count -and
            !$catiaGuard.owned.Count -and !$catiaGuard.cleanupPending) 'Failed construction was not isolated and closed'
    } else {
        Assert-True ($log.saved -and $log.closed -and !$documents.Count -and !$app.Windows.Count -and
            !$catiaGuard.owned.Count) 'invalid document lifecycle'
    }
    Assert-True (!$log.activated -and !$log.viewerRead) 'Export changed focus or accessed the active camera'
    if ($direction -ne 0) {
        Assert-True ($log.reopened -and $groups.Entries[0].HybridShapes.Count -ge 10) 'Missing saved datum frame'
    }
    if ($p.kind -eq 'history') {
        $datums = $groups.Entries[0].HybridShapes
        Assert-True ($datums.Count -eq 28) 'Missing primitive reference geometry'
        Assert-True ($datums.Item('01 round - end').X.Value -eq 40) 'Wrong YZ normal'
        Assert-True ($datums.Item('02 plate - base').Z.Value -eq -4) 'Wrong support elevation'
        Assert-True ($datums.Item('03 plate - U').X.Value -eq 19) 'Wrong translated profile'
        Assert-True (($log.ops -join ',') -eq 'union,cut') 'invalid boolean history'
        Assert-True ($log.offset -eq -4 -and $log.plane -eq 'XY') 'offset plane'
        if ($Traditional) {
            Assert-True ($groups.Count -eq 2 -and $groups.Entries[1].Show -eq 1 -and
                $groups.Entries[1].HybridShapes.Item(1).Offset.Value -eq -4) 'Missing hidden offset plane'
        }
        Assert-True ($log.lengths.Count -eq 5) 'lost profile dimensions'
        Write-Output 'PASS editable Boolean history'
        return
    }
    if ($spec) {
        Assert-True ($log.lengths[0].Name -eq 'Outer radius' -and $log.lengths[0].Dimension.Value -eq 82.5) 'radius'
        Assert-True ($log.holes.Count -eq 9 -and $log.holes[0].Diameter.Value -eq 80) 'center bore'
        Assert-True ($log.holes[1].Name -like 'Bolt hole 0.00 deg*' -and $log.holes[1].X -eq 62.5) 'first bolt'
        Assert-True (@($log.holes | Where-Object {$_.Diameter.Value -eq 18}).Count -eq 8) 'bolt count'
        Write-Output 'PASS flange history'
        return
    }
    Assert-True ($log.lines.Count -eq 4 -and $log.parallel -eq 4 -and $log.lengths.Count -eq 2) 'invalid sketch'
    if ($direction -ne 0) {
        Assert-True ($log.holes.Count -eq $points.Count) 'wrong hole count'
        foreach ($hole in $log.holes) { Assert-True ($hole.Direction -gt 0 -and $hole.BottomLimit.LimitMode -eq 2) 'wrong cut direction or limit' }
        if ($points.Count) {
            Assert-True ($log.holes[1].Name -match 'R01 C02' -and $log.holes[0].X -eq -80 -and $log.holes[0].Y -eq -30) 'wrong identity'
        }
    }
    Write-Output "PASS scale=$unit direction=$direction holes=$($points.Count)"
}
$grid = @(foreach ($row in 1,2) { foreach ($column in 1,2,3) { @{row=$row; column=$column; x=80*($column-2); y=60*$row-90} } })
Test-Plate 1 1 $grid
Test-Plate 1000000000 (-1) $grid
Test-Plate 1000 (-2) $grid
Test-Plate 1 0 $grid
Test-Plate 1 1 @()
$bolts = @(foreach ($i in 0..7) {
    $theta = $i*[Math]::PI/4
    @{x=[Math]::Round(62.5*[Math]::Cos($theta),8);y=[Math]::Round(62.5*[Math]::Sin($theta),8);diameter=18;label=('Bolt hole {0:0.00} deg' -f ($i*45))}
})
Test-Plate 1 (-1) @() @{kind='round'; LENGTH=165;WIDTH=165;THICKNESS=20;points=@(@{x=0;y=0;diameter=80;label='Center bore'})+$bolts}

$historySpec = @{kind='history';features=@(
    @{kind='round';normal=0;offset=0;cx=0;cy=0;LENGTH=4;WIDTH=4;THICKNESS=40},
    @{kind='plate';normal=2;offset=-4;cx=0;cy=0;LENGTH=30;WIDTH=18;THICKNESS=12},
    @{kind='plate';normal=2;offset=0;cx=15;cy=0;LENGTH=8;WIDTH=18;THICKNESS=8},
    @{op='union';inputs=@(1,2);label='combined'},
    @{op='cut';inputs=@(3,0);label='finished'}
)}
Test-Plate 1 1 @() $historySpec
Test-Plate 1 1 @() $historySpec -Traditional
$multi = @{kind='history';features=@($historySpec.features[0..2]) + @(@{op='union';inputs=@(0,1,2);label='multi'})}
Test-Plate 1 1 @() $multi -SwitchAfterOperand

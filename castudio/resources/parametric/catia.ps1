param([switch]$ExportPlate)
$ErrorActionPreference = 'Stop'
# Attach only. Never launch CATIA, run customer macros or modify the active document.
$cat = [Runtime.InteropServices.Marshal]::GetActiveObject('CATIA.Application')
$exe = $cat.FullName
if ((Split-Path $exe -Leaf) -ine 'CNEXT.exe') { exit 1 }
$sig = Get-AuthenticodeSignature -LiteralPath $exe
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Dassault Syst') { exit 1 }
if (-not $cat.Documents) { exit 1 }
if (-not $ExportPlate) { Write-Output 'ready'; exit 0 }
$p = Get-Content -Raw -Encoding UTF8 -LiteralPath '.\plate.json' | ConvertFrom-Json
function Export-Plate($cat, $p, $outputPath) {
$previous = $null
if ($cat.Documents.Count -gt 0) {
    try { $previous = $cat.ActiveDocument }
    catch { Write-Warning 'No active document to restore' }
}
$import = $p.kind -eq 'geometry'
$doc = if ($import) { $cat.Documents.Open((Join-Path $PWD.Path 'solid.stp')) } else { $cat.Documents.Add('Part') }
try {
    $part = $doc.Part
    if ($p.partName) { $doc.Product.PartNumber = $p.partName }
    if ($import) {
        $part.Update()
        # Round-trip in a private directory so the caller can verify all bodies and surfaces.
        $doc.ExportData((Join-Path $PWD.Path 'check.stp'),'stp')
        $doc.SaveAs($outputPath)
        return
    }
    if ($p.kind -eq 'surface') {
        $group = $part.HybridBodies.Add()
        $group.Name = 'CADFlow - ' + $p.op
        $factory = $part.HybridShapeFactory
        function Publish-Shape($shape,$name) {
            $shape.Name = $name
            $group.AppendHybridShape($shape)
            $part.InWorkObject = $shape
            $part.Update()
            return $part.CreateReferenceFromObject($shape)
        }
        function New-PointRef($xyz,$name) {
            $pt = $factory.AddNewPointCoord([double]$xyz[0],[double]$xyz[1],[double]$xyz[2])
            return Publish-Shape $pt $name
        }
        $refs = @()
        foreach ($profile in $p.profiles) {
            $name = 'Section {0:00}' -f ($refs.Count+1)
            if ($p.op -eq 'sweep' -and $refs.Count) { $name = 'Guide' }
            if ($profile.kind -eq 'circle') {
                $center = New-PointRef $profile.center ($name + ' center')
                $plane = $part.CreateReferenceFromObject($part.OriginElements.PlaneXY)
                $curve = $factory.AddNewCircleCtrRad($center,$plane,$false,[double]$profile.radius)
                $curve.SetLimitation(1)
            } else {
                $points = @()
                foreach ($xyz in $profile.points) {
                    $points += New-PointRef $xyz ($name + ' P' + ($points.Count+1))
                }
                if ($profile.kind -eq 'line') {
                    $curve = $factory.AddNewLinePtPt($points[0],$points[1])
                } else {
                    $curve = $factory.AddNewSpline()
                    foreach ($point in $points) { $curve.AddPoint($point) }
                }
            }
            $refs += Publish-Shape $curve $name
        }
        if ($p.op -eq 'loft') {
            $skin = $factory.AddNewLoft()
            foreach ($ref in $refs) { $skin.AddSectionToLoft($ref,1,$null) }
        } else {
            $skin = $factory.AddNewSweepExplicit($refs[0],$refs[1])
        }
        $null = Publish-Shape $skin ('Surface - ' + $p.op)
        $doc.ExportData((Join-Path $PWD.Path 'check.stp'),'stp')
        $doc.SaveAs($outputPath)
        return
    }
    function Set-SketchPosition($sketch,$point,$x,$y) {
        $ref = $part.CreateReferenceFromObject($point)
        $axis = $sketch.GeometricElements.Item('AbsoluteAxis')
        foreach ($coord in 'X','Y') {
            $dir = if ($coord -eq 'X') { 'VDirection' } else { 'HDirection' }
            $value = if ($coord -eq 'X') { $x } else { $y }
            $axisRef = $part.CreateReferenceFromObject($axis.GetItem($dir))
            if ([Math]::Abs($value) -lt 1e-8) {
                $null = $sketch.Constraints.AddBiEltCst(2,$ref,$axisRef)
            } else {
                $offset = $sketch.Constraints.AddBiEltCst(1,$ref,$axisRef)
                $offset.Name = 'Position ' + $coord
                $offset.Dimension.Value = [Math]::Abs($value)
            }
        }
    }
    function Add-ProfilePad($body, $p, $plane) {
        $round = $p.kind -eq 'round'
        $part.InWorkObject = $body
        $sketch = $body.Sketches.Add($plane)
        $factory = $sketch.OpenEdition()
        $x = $p.LENGTH / 2
        $y = $p.WIDTH / 2
        $cx = [double]$p.cx
        $cy = [double]$p.cy
        if ($round) {
            $circle = $factory.CreateClosedCircle($cx,$cy,$x)
            $center = $factory.CreatePoint($cx,$cy)
            $circle.CenterPoint = $center
            Set-SketchPosition $sketch $center $cx $cy
            $radius = $sketch.Constraints.AddMonoEltCst(14,$part.CreateReferenceFromObject($circle))
            $radius.Name = 'Outer radius'
            $radius.Dimension.Value = $x
        } else {
            $left = $cx-$x
            $right = $cx+$x
            $bottom = $cy-$y
            $top = $cy+$y
            $corners = @($factory.CreatePoint($left,$bottom), $factory.CreatePoint($right,$bottom),
                         $factory.CreatePoint($right,$top), $factory.CreatePoint($left,$top))
            $lines = @($factory.CreateLine($left,$bottom,$right,$bottom), $factory.CreateLine($right,$bottom,$right,$top),
                       $factory.CreateLine($right,$top,$left,$top), $factory.CreateLine($left,$top,$left,$bottom))
            $axis = $sketch.GeometricElements.Item('AbsoluteAxis')
            Set-SketchPosition $sketch $corners[0] $left $bottom
            for ($i = 0; $i -lt 4; $i++) {
                $line = $lines[$i]
                $line.StartPoint = $corners[$i]
                $line.EndPoint = $corners[($i+1)%4]
                $ref = $part.CreateReferenceFromObject($line)
                $direction = if ($i%2) { $axis.GetItem('VDirection') } else { $axis.GetItem('HDirection') }
                # CatConstraintType: 8 = parallelism, 5 = length.
                $null = $sketch.Constraints.AddBiEltCst(8, $ref, $part.CreateReferenceFromObject($direction))
                if ($i -lt 2) {
                    $dimension = $sketch.Constraints.AddMonoEltCst(5, $ref)
                    $dimension.Name = @('Plate length','Plate width')[$i]
                    $dimension.Dimension.Value = @($p.LENGTH,$p.WIDTH)[$i]
                }
            }
        }
        $sketch.CloseEdition()
        $part.Update()
        $pad = $part.ShapeFactory.AddNewPad($sketch,$p.THICKNESS)
        $sketch.Name = if ($round) { '01 Profile - outer radius' } else { '01 Profile - length and width' }
        $pad.Name = '02 Pad - thickness'
        if ($p.normal -ne $null) {
            $sketch.Name = $body.Name + ' - profile'
            $pad.Name = $body.Name + ' - depth'
        }
        $part.InWorkObject = $pad
        $part.Update()
    }
    if ($p.kind -eq 'history') {
        $bodies = @()
        $stock = $p.features.Count - 1
        while ($p.features[$stock].inputs) { $stock = $p.features[$stock].inputs[0] }
        $planes = @($part.OriginElements.PlaneYZ,$part.OriginElements.PlaneZX,$part.OriginElements.PlaneXY)
        foreach ($item in $p.features) {
            if ($item.inputs) {
                $target = $bodies[$item.inputs[0]]
                foreach ($index in ($item.inputs | Select-Object -Skip 1)) {
                    $part.InWorkObject = $target
                    $feature = if ($item.op -eq 'union') {
                        $part.ShapeFactory.AddNewAdd($bodies[$index])
                    } else {
                        $part.ShapeFactory.AddNewRemove($bodies[$index])
                    }
                    $feature.Name = $item.op + ' ' + $item.label + ' - ' + $bodies[$index].Name
                    $part.InWorkObject = $feature
                    $part.Update()
                }
            } else {
                $target = if ($bodies.Count -eq $stock) { $part.MainBody } else { $part.Bodies.Add() }
                $target.Name = ('{0:00} {1} {2}' -f ($bodies.Count+1),$item.kind,$item.label)
                $target.Name += ' U' + $item.cx + ' V' + $item.cy + ' size ' + $item.LENGTH
                $plane = $part.CreateReferenceFromObject($planes[$item.normal])
                if ($item.offset -ne 0) {
                    $part.InWorkObject = $target
                    $support = $part.HybridShapeFactory.AddNewPlaneOffset($plane,[double]$item.offset,$false)
                    $target.InsertHybridShape($support)
                    $part.Update()
                    $plane = $part.CreateReferenceFromObject($support)
                }
                Add-ProfilePad $target $item $plane
            }
            $bodies += $target
        }
        $doc.ExportData((Join-Path $PWD.Path 'check.stp'),'stp')
        $doc.SaveAs($outputPath)
        return
    }
    $round = $p.kind -eq 'round'
    $body = $part.MainBody
    $body.Name = if ($round) { 'Round stock - XY from origin (mm)' } else { 'Plate - XY from origin (mm)' }
    $plane = $part.CreateReferenceFromObject($part.OriginElements.PlaneXY)
    Add-ProfilePad $body $p $plane
    $x = $p.LENGTH / 2
    # Determine the volume scale on the uncut pad, before measuring cuts.
    $blank = $p.LENGTH*$p.WIDTH*$p.THICKNESS
    if ($round) { $blank = [Math]::PI*$x*$x*$p.THICKNESS }
    $raw = [double]$doc.Product.Analyze.Volume
    $scale = @(1.0, 1000.0, 1.0e9) | Where-Object { [Math]::Abs($raw*$_-$blank) -le 1e-5*$blank }
    if (!$scale) { throw 'Unexpected CATIA pad volume' }
    $expected = $blank
    foreach ($point in $p.points) {
        $diameter = if ($point.diameter) { $point.diameter } else { $p.HOLE_DIAMETER }
        $label = if ($point.label) { $point.label } else { 'Through hole R{0:00} C{1:00}' -f $point.row,$point.column }
        $position = $body.Sketches.Add($plane)
        $position.Name = $label + ' - position'
        $editor = $position.OpenEdition()
        $pin = $editor.CreatePoint($point.x,$point.y)
        $pinRef = $part.CreateReferenceFromObject($pin)
        $axes = $position.GeometricElements.Item('AbsoluteAxis')
        foreach ($coord in 'X','Y') {
            $dir = if ($coord -eq 'X') { 'VDirection' } else { 'HDirection' }
            $axisRef = $part.CreateReferenceFromObject($axes.GetItem($dir))
            $distance = [Math]::Abs([double]$point.$coord)
            if ($distance -lt 1e-8) {
                $null = $position.Constraints.AddBiEltCst(2,$pinRef,$axisRef)
            } else {
                $offset = $position.Constraints.AddBiEltCst(1,$pinRef,$axisRef)
                $offset.Name = 'Center ' + $coord
                $offset.Dimension.Value = $distance
            }
        }
        $position.CloseEdition()
        $part.Update()
        $hole = $part.ShapeFactory.AddNewHoleFromSketch($position,($p.THICKNESS+1))
        $hole.Diameter.Value = $diameter
        # catUpToLastLimit keeps the hole through after a change to pad thickness.
        $hole.BottomLimit.LimitMode = 2
        $hole.Name = [string]::Format([cultureinfo]::InvariantCulture, '{0} - initial D{1} X{2:0.###} Y{3:0.###}', [object[]]@($label,$diameter,$point.x,$point.y))
        $part.InWorkObject = $hole
        $removed = [Math]::PI*[Math]::Pow($diameter/2,2)*$p.THICKNESS
        $expected -= $removed
        $matched = $false
        for ($attempt = 0; $attempt -lt 2; $attempt++) {
            if ($attempt) { $hole.Reverse() }
            try { $part.Update() } catch { if ($attempt) { throw }; continue }
            $actual = [double]$doc.Product.Analyze.Volume * $scale
            $tolerance = [Math]::Min($removed*0.02, $blank*1e-5)
            if ([Math]::Abs($actual-$expected) -le $tolerance) { $matched = $true; break }
        }
        if (!$matched) { throw 'CATIA through hole could not be verified' }
    }
    $doc.SaveAs($outputPath)
} finally {
    # Suppress the unsaved-part prompt only while closing the document we own.
    $alerts = $cat.DisplayFileAlerts
    try {
        $cat.DisplayFileAlerts = $false
        $doc.Close()
    } finally {
        $cat.DisplayFileAlerts = $alerts
        if ($previous) {
            try { $previous.Activate() }
            catch { Write-Warning 'The original CATIA document is no longer available' }
        }
    }
}
}
Export-Plate $cat $p (Join-Path $PWD.Path 'model.CATPart')

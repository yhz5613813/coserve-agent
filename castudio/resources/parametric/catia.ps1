param([switch]$ExportPlate)
$ErrorActionPreference = 'Stop'
# Attach only. Never launch CATIA, run customer macros or modify the active document.
$cat = [Runtime.InteropServices.Marshal]::GetActiveObject('CATIA.Application')
$exe = $cat.FullName
if ((Split-Path $exe -Leaf) -ine 'CNEXT.exe') { exit 1 }
$sig = Get-AuthenticodeSignature -LiteralPath $exe
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Dassault Syst') { exit 1 }
if (-not $cat.ActiveDocument.Part.ShapeFactory) { exit 1 }
if (-not $ExportPlate) { Write-Output 'ready'; exit 0 }
$p = Get-Content -Raw -LiteralPath '.\plate.json' | ConvertFrom-Json
$doc = $cat.Documents.Add('Part')
try {
    $part = $doc.Part
    $body = $part.MainBody
    $plane = $part.CreateReferenceFromObject($part.OriginElements.PlaneXY)
    $sketch = $body.Sketches.Add($plane)
    $factory = $sketch.OpenEdition()
    $x = $p.LENGTH / 2
    $y = $p.WIDTH / 2
    $null = $factory.CreateLine(-$x,-$y,$x,-$y)
    $null = $factory.CreateLine($x,-$y,$x,$y)
    $null = $factory.CreateLine($x,$y,-$x,$y)
    $null = $factory.CreateLine(-$x,$y,-$x,-$y)
    $sketch.CloseEdition()
    $part.Update()
    $pad = $part.ShapeFactory.AddNewPad($sketch,$p.THICKNESS)
    $part.Update()
    foreach ($point in $p.points) {
        $hole = $part.ShapeFactory.AddNewHoleFromPoint($point.x,$point.y,0.0,$plane,($p.THICKNESS+1))
        $hole.Diameter.Value = $p.HOLE_DIAMETER
        $part.Update()
    }
    # Do not emit an apparently successful part if a cut went in the wrong direction.
    $expected = ($p.LENGTH*$p.WIDTH - $p.points.Count*[Math]::PI*[Math]::Pow($p.HOLE_DIAMETER/2,2))*$p.THICKNESS
    $volume = $doc.Product.Analyze.Volume
    if ([Math]::Abs($volume-$expected) -gt 0.00001*$expected) { throw 'Unexpected CATIA volume' }
    $doc.SaveAs((Join-Path $PWD.Path 'model.CATPart'))
} finally {
    $doc.Close()
}

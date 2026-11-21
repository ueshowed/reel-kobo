<#
  OCR with the OCR engine built into Windows 10/11 (Windows.Media.Ocr). Used by reel-kobo on Windows.
  -List: UTF-8 text file, one PNG path per line. -Out: JSON file (UTF-8):
  [ { "file": "...", "w": 720, "h": 1280, "lines": [ { "text": "...", "x": 0.1, "y": 0.5, "w": 0.3, "h": 0.04 } ] } ]
  Coordinates are fractions of the image. ASCII only (Windows PowerShell 5.1).
#>
param([Parameter(Mandatory)][string]$List, [Parameter(Mandatory)][string]$Out, [string]$Lang = 'ja')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Web.Extensions
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
$asTaskG = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
function Wait-Rt($op, [type]$t) { $task = $asTaskG.MakeGenericMethod($t).Invoke($null, @($op)); [void]$task.Wait(-1); $task.Result }

$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $Lang))
if (-not $eng) { throw "no OCR language: $Lang (Windows Settings > Time & language > Language: add the language with OCR)" }
$res = New-Object System.Collections.ArrayList
foreach ($p in ([IO.File]::ReadAllLines($List, [Text.Encoding]::UTF8) | Where-Object { $_ })) {
  $file = Wait-Rt ([Windows.Storage.StorageFile]::GetFileFromPathAsync(($p -replace '/', '\'))) ([Windows.Storage.StorageFile])
  $st = Wait-Rt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $dec = Wait-Rt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($st)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bmp = Wait-Rt ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $r = Wait-Rt ($eng.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
  $W = [double]$bmp.PixelWidth; $H = [double]$bmp.PixelHeight
  $lines = New-Object System.Collections.ArrayList
  foreach ($l in $r.Lines) {
    $x0 = 1e9; $y0 = 1e9; $x1 = -1; $y1 = -1
    foreach ($wd in $l.Words) { $b = $wd.BoundingRect; if ($b.X -lt $x0) { $x0 = $b.X }; if ($b.Y -lt $y0) { $y0 = $b.Y }; if ($b.X + $b.Width -gt $x1) { $x1 = $b.X + $b.Width }; if ($b.Y + $b.Height -gt $y1) { $y1 = $b.Y + $b.Height } }
    if ($x1 -lt 0) { continue }
    [void]$lines.Add([ordered]@{ text = [string]($l.Text -replace '\s', ''); x = [double]($x0 / $W); y = [double]($y0 / $H); w = [double](($x1 - $x0) / $W); h = [double](($y1 - $y0) / $H) })
  }
  [void]$res.Add([ordered]@{ file = [string]$p; w = [int]$bmp.PixelWidth; h = [int]$bmp.PixelHeight; lines = @($lines) })
  $bmp.Dispose(); $st.Dispose()
}
$json = if ($res.Count) { ConvertTo-Json -InputObject @($res) -Depth 6 -Compress } else { '[]' }
[IO.File]::WriteAllText($Out, $json, (New-Object Text.UTF8Encoding $false))

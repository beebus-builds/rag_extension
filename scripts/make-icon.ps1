# Generates electron/icon.png (256x256) and electron/icon.ico (PNG-compressed ICO).
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $root 'electron'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$size = 256
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::Transparent)

function New-RoundRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

# Background: rounded square with blue -> violet gradient
$bg = New-RoundRectPath 8 8 240 240 56
$rect = New-Object System.Drawing.RectangleF(8, 8, 240, 240)
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, [System.Drawing.Color]::FromArgb(255, 77, 107, 254), [System.Drawing.Color]::FromArgb(255, 124, 82, 255), 45.0)
$g.FillPath($brush, $bg)

# Soft top highlight
$hl = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.RectangleF(8, 8, 240, 120)), [System.Drawing.Color]::FromArgb(46, 255, 255, 255), [System.Drawing.Color]::FromArgb(0, 255, 255, 255), 90.0)
$g.SetClip($bg)
$g.FillRectangle($hl, 8, 8, 240, 120)
$g.ResetClip()

# White diamond mark
$cx = 128.0; $cy = 104.0; $r = 54.0
$pts = @(
  (New-Object System.Drawing.PointF($cx, ($cy - $r))),
  (New-Object System.Drawing.PointF(($cx + $r), $cy)),
  (New-Object System.Drawing.PointF($cx, ($cy + $r))),
  (New-Object System.Drawing.PointF(($cx - $r), $cy))
)
$g.FillPolygon([System.Drawing.Brushes]::White, $pts)

# Inner cut-out diamond (gradient shows through) to make it look like a coded gem
$r2 = 22.0
$pts2 = @(
  (New-Object System.Drawing.PointF($cx, ($cy - $r2))),
  (New-Object System.Drawing.PointF(($cx + $r2), $cy)),
  (New-Object System.Drawing.PointF($cx, ($cy + $r2))),
  (New-Object System.Drawing.PointF(($cx - $r2), $cy))
)
$g.FillPolygon($brush, $pts2)

# "IDE" label
$font = New-Object System.Drawing.Font('Segoe UI', 34, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$sf = New-Object System.Drawing.StringFormat
$sf.Alignment = [System.Drawing.StringAlignment]::Center
$sf.LineAlignment = [System.Drawing.StringAlignment]::Center
$g.DrawString('IDE', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF(8, 168, 240, 56)), $sf)

$pngPath = Join-Path $outDir 'icon.png'
$bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()

# Wrap PNG into an ICO (256x256 PNG-compressed entry)
$png = [System.IO.File]::ReadAllBytes($pngPath)
$icoPath = Join-Path $outDir 'icon.ico'
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)            # reserved
$bw.Write([UInt16]1)            # type: icon
$bw.Write([UInt16]1)            # image count
$bw.Write([Byte]0)              # width (0 = 256)
$bw.Write([Byte]0)              # height (0 = 256)
$bw.Write([Byte]0)              # palette
$bw.Write([Byte]0)              # reserved
$bw.Write([UInt16]1)            # color planes
$bw.Write([UInt16]32)           # bits per pixel
$bw.Write([UInt32]$png.Length)  # size
$bw.Write([UInt32]22)           # offset
$bw.Write($png)
$bw.Close(); $fs.Close()

Write-Host "Wrote $pngPath and $icoPath ($($png.Length) bytes PNG)"

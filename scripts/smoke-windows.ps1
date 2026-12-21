# Installs a Trackr installer silently, starts the app, and fails unless it
# opens its window, loads its screen (which creates the database) and is still
# running after that. The first start of WebView2 on a fresh machine can take
# well over 20 seconds, so it waits up to two minutes and prints how long each
# step took. On failure it saves a screenshot. For GitHub's machines only:
# it would replace the Trackr installed on a real PC.
param([Parameter(Mandatory)][string]$Setup)
$ErrorActionPreference = "Stop"
if (-not $env:GITHUB_ACTIONS) { throw "This installs over your real Trackr. It is only for GitHub Actions." }

$p = Start-Process $Setup -ArgumentList "/S" -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "The installer failed with code $($p.ExitCode)" }
$exe = Join-Path $env:LOCALAPPDATA "Trackr\trackr.exe"
if (-not (Test-Path $exe)) { throw "The installer finished but $exe isn't there" }

$db = Join-Path $env:APPDATA "com.trackr.desktop\stats.db"
if (Test-Path $db) { throw "$db already exists, so this check would prove nothing" }

function Stop-WithScreenshot([string]$Message) {
  New-Item -ItemType Directory -Force smoke-failure | Out-Null
  try {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $bmp.Save((Join-Path (Get-Location) "smoke-failure\screen.png"))
  } catch { Write-Host "No screenshot: $_" }
  throw $Message
}

$clock = [System.Diagnostics.Stopwatch]::StartNew()
$app = Start-Process $exe -PassThru
$window = $null
$loaded = $null
while ($clock.Elapsed.TotalSeconds -lt 120 -and -not ($window -and $loaded)) {
  Start-Sleep -Milliseconds 500
  $app.Refresh()
  if ($app.HasExited) { Stop-WithScreenshot "Trackr closed by itself with code $($app.ExitCode)" }
  if (-not $window -and $app.MainWindowHandle -ne 0) { $window = $clock.Elapsed.TotalSeconds }
  if (-not $loaded -and (Test-Path $db)) { $loaded = $clock.Elapsed.TotalSeconds }
}
if (-not $window) { Stop-WithScreenshot "Trackr is running but didn't open its window in 2 minutes" }
if (-not $loaded) { Stop-WithScreenshot "Trackr opened but didn't create its database in 2 minutes, so its screen probably failed to load" }
Start-Sleep -Seconds 10
$app.Refresh()
if ($app.HasExited) { Stop-WithScreenshot "Trackr closed by itself soon after starting, with code $($app.ExitCode)" }
Write-Host ("Installed and started. Window after {0:n1} s, database after {1:n1} s, still running 10 s later." -f $window, $loaded)
Stop-Process -Id $app.Id -Force

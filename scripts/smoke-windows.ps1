# Installs a Trackr installer silently, starts the app, and fails unless it
# is still running with a window 20 seconds later. For GitHub's machines only:
# it would replace the Trackr installed on a real PC.
param([Parameter(Mandatory)][string]$Setup)
$ErrorActionPreference = "Stop"
if (-not $env:GITHUB_ACTIONS) { throw "This installs over your real Trackr. It is only for GitHub Actions." }

$p = Start-Process $Setup -ArgumentList "/S" -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "The installer failed with code $($p.ExitCode)" }
$exe = Join-Path $env:LOCALAPPDATA "Trackr\trackr.exe"
if (-not (Test-Path $exe)) { throw "The installer finished but $exe isn't there" }

$app = Start-Process $exe -PassThru
Start-Sleep -Seconds 20
$app.Refresh()
if ($app.HasExited) { throw "Trackr closed by itself with code $($app.ExitCode)" }
if ($app.MainWindowHandle -eq 0) { throw "Trackr is running but never opened its window" }
$db = Join-Path $env:APPDATA "com.trackr.desktop\stats.db"
if (-not (Test-Path $db)) { throw "Trackr opened but never created its database, so its screen probably failed to load" }
Write-Host "Installed, started, window open, database created."
Stop-Process -Id $app.Id -Force

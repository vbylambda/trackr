# Builds Trackr, installs it per-user (%LOCALAPPDATA%\Trackr) and removes the
# build's own exes, so Windows Search only lists the installed app.
#
# Run it from your own terminal (Windows Terminal / PowerShell), not from
# inside a packaged app such as the Claude desktop app: Windows redirects a
# packaged app's writes to AppData into its private storage, so the install
# would land in AppData\Local\Packages\<app>\LocalCache and the Start menu
# entry would break. In that case this script only builds the installer.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root "desktop\src-tauri\target"
Set-Location $root

# Detect redirection directly: write a marker to %LOCALAPPDATA% and see
# whether it lands in some package's private LocalCache instead.
$marker = "trackr-redirect-check-" + [guid]::NewGuid().ToString("N")
New-Item -ItemType File -Path (Join-Path $env:LOCALAPPDATA $marker) | Out-Null
$packaged = [bool](Get-ChildItem (Join-Path $env:LOCALAPPDATA "Packages\*\LocalCache\Local\$marker") -ErrorAction SilentlyContinue)
Remove-Item (Join-Path $env:LOCALAPPDATA $marker) -Force -ErrorAction SilentlyContinue

# After a git pull, new packages (e.g. a new Tauri plugin) must be installed
# before building. Install whenever package-lock.json differs from the last
# install this script did.
$lock = Join-Path $root "package-lock.json"
$stamp = Join-Path $root "node_modules\.trackr-lock-hash"
$lockHash = (Get-FileHash $lock -Algorithm SHA256).Hash
if (-not (Test-Path $stamp) -or (Get-Content $stamp -Raw).Trim() -ne $lockHash) {
  Write-Host "Packages changed since the last install: running npm install..."
  npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
  Set-Content -Path $stamp -Value $lockHash -NoNewline
}

npm run build
if ($LASTEXITCODE -ne 0) { throw "Build failed" }
$setup = Get-ChildItem (Join-Path $target "release\bundle\nsis") -Filter "Trackr_*-setup.exe" | Sort-Object LastWriteTime | Select-Object -Last 1

if ($packaged) {
  Write-Warning "This terminal runs inside a packaged app, so installing from here would not reach the real Start menu."
  Write-Host "Installer built. Double-click it in File Explorer, or rerun 'npm run install-app' from Windows Terminal:"
  Write-Host "  $($setup.FullName)"
  exit 0
}

Get-Process trackr -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 1
Start-Process $setup.FullName -ArgumentList "/S" -Wait
Get-ChildItem $target -Recurse -Include "trackr.exe", "Trackr_*-setup.exe" | Remove-Item -Force

# Windows caches each exe's icon by path, so a reinstall to the same place
# can keep showing an older icon in Start, Search and the taskbar. Ask the
# shell to rebuild its icon cache (no restart or sign-out needed).
$ie4uinit = Join-Path $env:WINDIR "System32\ie4uinit.exe"
if (Test-Path $ie4uinit) { & $ie4uinit -show }

Start-Process (Join-Path $env:LOCALAPPDATA "Trackr\trackr.exe")
Write-Host "Trackr installed and started."

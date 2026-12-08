# Installs Clara on this Windows computer: gets Node.js, Git and Chrome if they're missing, downloads Clara from GitHub,
# builds her, starts her at every login and opens setup in your browser. Running it again updates an existing install.
#
# Press Windows + R, paste this and press Enter:
#   powershell -NoExit -c "irm https://raw.githubusercontent.com/captainrobollc-source/bearo/main/install.ps1 | iex"
#
# If your partner sent you an invite file, save it in Downloads first: setup finds it and uses it.

$ErrorActionPreference = 'Stop'
$RepoUrl = 'https://github.com/captainrobollc-source/bearo.git'
$Dir = Join-Path $env:LOCALAPPDATA 'Clara'
$Port = 7420

function Say($text) { Write-Host "  $text" }
function Step($text) { Write-Host ''; Write-Host "== $text" -ForegroundColor Yellow }
function Run($exe, [string[]]$argv) {
  & $exe @argv
  if ($LASTEXITCODE -ne 0) { throw "$exe $($argv -join ' ') didn't work (exit code $LASTEXITCODE)" }
}
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Node-Ok {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $false }
  $parts = ((& node -v) -replace '^v', '').Split('.')
  return ([int]$parts[0] -gt 20) -or ([int]$parts[0] -eq 20 -and [int]$parts[1] -ge 12)
}
# Clara from this folder, if she's running (the supervisor and the daemon). Task Scheduler's /End only stops the
# hidden launcher, so the node processes are stopped too: npm can't replace packages a running Clara has open.
function Get-ClaraProcesses {
  $dist = Join-Path $Dir 'packages\daemon\dist'
  @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($dist.ToLower()) })
}
function Stop-Clara {
  & cmd.exe /d /c 'schtasks /End /TN "DotClone Daemon" >nul 2>&1'
  $procs = Get-ClaraProcesses
  if ($procs.Count -eq 0) { return }
  Say 'Stopping the Clara that is running now'
  foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  for ($i = 0; $i -lt 30 -and (Get-ClaraProcesses).Count -gt 0; $i++) { Start-Sleep -Seconds 1 }
}
function Find-Chrome {
  @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
}

$script:Stopped = $false
try {
  Write-Host ''
  Write-Host '  Installing Clara' -ForegroundColor Yellow
  Say "This takes about 5 minutes. Folder: $Dir"

  Step 'Checking this computer'
  $missing = @()
  if (-not (Node-Ok)) { $missing += [pscustomobject]@{ Name = 'Node.js'; Id = 'OpenJS.NodeJS.LTS'; Needed = $true } } else { Say "Node.js $((& node -v))" }
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { $missing += [pscustomobject]@{ Name = 'Git'; Id = 'Git.Git'; Needed = $true } } else { Say ((& git --version) -join ' ') }
  if (-not (Find-Chrome)) { $missing += [pscustomobject]@{ Name = 'Google Chrome'; Id = 'Google.Chrome'; Needed = $false } } else { Say 'Google Chrome' }

  if ($missing.Count -gt 0) {
    $names = ($missing | ForEach-Object { $_.Name }) -join ', '
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
      if ($missing | Where-Object { $_.Needed }) { throw "Clara needs $names. Install them (nodejs.org, git-scm.com), then run this again." }
      Write-Host "  Chrome isn't installed. Clara uses it to work on websites: get it from google.com/chrome." -ForegroundColor DarkYellow
    } else {
      Write-Host ''
      $a = Read-Host "  Clara needs $names. Install them now? Windows may ask for permission. [Y/n]"
      if ($a -ne '' -and $a -notmatch '^[Yy]') {
        if ($missing | Where-Object { $_.Needed }) { throw "Clara can't run without $names." }
      } else {
        $failed = @()
        foreach ($m in $missing) {
          Step "Installing $($m.Name)"
          & winget install --id $m.Id -e --silent --accept-source-agreements --accept-package-agreements
          # winget also says no when it's already installed, so what counts is whether it's there afterwards (below).
          if ($LASTEXITCODE -ne 0) { $failed += "$($m.Name) (winget exit code $LASTEXITCODE)" }
        }
        Refresh-Path
        if (-not (Node-Ok) -or -not (Get-Command git -ErrorAction SilentlyContinue)) {
          if ($failed.Count -gt 0) { throw "Installing $($failed -join ', ') didn't work. Install Node.js from nodejs.org and Git from git-scm.com, then paste the same line again." }
          throw 'Node.js and Git were installed, but this window can''t see them yet. Close it, then press Windows + R and paste the same line again.'
        }
      }
    }
  }

  Step 'Downloading Clara'
  if (Test-Path (Join-Path $Dir '.git')) {
    Say 'Already here: getting the newest version'
    Stop-Clara
    $script:Stopped = $true
    Run 'git' @('-C', $Dir, 'pull', '--ff-only', '--quiet')
  } else {
    Run 'git' @('clone', '--quiet', $RepoUrl, $Dir)
  }

  Push-Location $Dir
  try {
    Step 'Installing her parts (the longest step)'
    Run 'npm.cmd' @('ci', '--no-audit', '--no-fund', '--loglevel=error')

    Step 'Building'
    Run 'npm.cmd' @('run', '-s', 'build')

    Step 'Starting Clara (and at every login from now on)'
    Run 'npm.cmd' @('run', '-s', 'dot', '--', 'service', 'install')
  } finally {
    Pop-Location
  }

  Step 'Waiting for Clara'
  $up = $false
  for ($i = 0; $i -lt 60 -and -not $up; $i++) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://127.0.0.1:$Port/"
      $up = $r.StatusCode -eq 200
    } catch { Start-Sleep -Seconds 2 }
  }
  Write-Host ''
  if ($up) {
    Write-Host '  Clara is running. Setup is opening in your browser.' -ForegroundColor Green
    Start-Process "http://localhost:$Port/"
  } else {
    Write-Host "  Clara was installed but isn't answering yet. Open http://localhost:$Port/ in a minute." -ForegroundColor DarkYellow
    Write-Host "  If it still doesn't load, send a picture of this window to whoever sent you Clara." -ForegroundColor DarkYellow
  }
  Say 'She starts by herself when you log in, and keeps herself up to date. You can close this window.'
  Write-Host ''
} catch {
  Write-Host ''
  Write-Host "  Something went wrong: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host '  Fix the problem, then paste the same line again: it picks up where it stopped.' -ForegroundColor Red
  Write-Host '  If you''re stuck, send a picture of this window to whoever sent you Clara.' -ForegroundColor Red
  # She was stopped to update her: start what was there again, so a failed re-run doesn't leave her off.
  if ($script:Stopped) {
    & cmd.exe /d /c 'schtasks /Run /TN "DotClone Daemon" >nul 2>&1'
    if ($LASTEXITCODE -eq 0) { Write-Host '  Clara was started again as she was.' -ForegroundColor DarkYellow }
  }
  Write-Host ''
}

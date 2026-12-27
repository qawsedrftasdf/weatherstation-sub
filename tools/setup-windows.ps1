# Weather station - Windows setup (Arduino IDE 2.x already installed)
#
# Run via setup-windows.bat in the repo root (double-click). No need to "Run as administrator":
# only the driver install step asks for admin rights, by itself.
# What it does, in order:
#   1. Finds the arduino-cli that ships inside Arduino IDE 2.x
#   2. CP210x USB driver: checks the plugged-in board and the driver store first. If missing,
#      gets the official Silicon Labs package (direct download, or through your browser when
#      the site refuses scripts) and installs it with pnputil (admin prompt)
#   3. Installs the ESP32 board package (esp32:esp32 3.3.12)
#   4. Installs the libraries at fixed versions
#   5. Compile check of firmware/weather_station, including the Wi-Fi code
# Then shows whether an ESP32 (CP210x) is plugged in and on which COM port.
#
# Options:  -SkipDriver  -SkipCompile  -IdePath "D:\Apps\Arduino IDE"
# Log file: %TEMP%\weatherstation-setup.log
#
# v2 (2026-11-11, after the first real run):
#   - arduino-cli output decoded as UTF-8 (Korean text was garbled)
#   - silabs.com answered 403 to the script download -> fall back to the browser
#   - driver/board detection that works without admin rights, COM port in the summary
# v2.1 (2026-11-25): compile step prints its start time, says that a few silent
#   minutes are normal, and prints how long the compile took.

param(
  [switch]$SkipDriver,
  [switch]$SkipCompile,
  [string]$IdePath = ""
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # Invoke-WebRequest is very slow in PS 5.1 with the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

# arduino-cli prints UTF-8. Windows PowerShell 5.1 decodes program output with the console
# code page (CP949 on Korean Windows), which garbled the Korean lines. Restored at the end.
$OrigConsoleEncoding = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }

# ---------- Fixed versions (keep in sync with README) ----------
$Esp32Core     = 'esp32:esp32@3.3.12'
$Esp32IndexUrl = 'https://espressif.github.io/arduino-esp32/package_esp32_index.json'
$LibsWithDeps  = @('Adafruit Unified Sensor@1.1.15', 'Adafruit BusIO@1.17.4', 'BH1750@1.3.0')
$LibsNoDeps    = @('Adafruit BME280 Library@2.3.0')   # its deps are pinned above
$Fqbn          = 'esp32:esp32:esp32'                  # ESP32 Dev Module
$DriverUrl     = 'https://www.silabs.com/documents/public/software/CP210x_Universal_Windows_Driver.zip'
$DriverPage    = 'https://www.silabs.com/software-and-tools/usb-to-uart-bridge-vcp-drivers'
$DriverZipPattern = 'CP210x_Universal_Windows_Driver*.zip'

$RepoRoot   = Split-Path -Parent $PSScriptRoot
$SketchDir  = Join-Path $RepoRoot 'firmware\weather_station'
$LogFile    = Join-Path $env:TEMP 'weatherstation-setup.log'

$Results = [ordered]@{}
$Cli = $null
$CliCommon = @()
$EspPort = $null

try { Start-Transcript -Path $LogFile -Force | Out-Null } catch { }

function Write-Step([string]$Text) {
  Write-Host ""
  Write-Host "==== $Text ====" -ForegroundColor Cyan
}

function Write-Info([string]$Text) { Write-Host "  $Text" }
function Write-Warn([string]$Text) { Write-Host "  [주의] $Text" -ForegroundColor Yellow }

# Runs the bundled arduino-cli. Uses Continue so that progress text on stderr
# does not abort the script (PS 5.1 quirk); success is judged by the exit code.
function Invoke-Cli([string[]]$CliArgs) {
  $exe = $script:Cli
  $common = $script:CliCommon
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $exe @common @CliArgs 2>&1 | ForEach-Object { Write-Host "    $_" }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $old
  }
  if ($code -ne 0) { throw "arduino-cli $($CliArgs -join ' ') 실패 (exit $code)" }
}

function Find-ArduinoCli {
  $dirs = @()
  if ($IdePath) { $dirs += $IdePath }
  $dirs += @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Arduino IDE'),
    (Join-Path $env:ProgramFiles 'Arduino IDE')
  )
  if (${env:ProgramFiles(x86)}) { $dirs += (Join-Path ${env:ProgramFiles(x86)} 'Arduino IDE') }

  foreach ($dir in $dirs) {
    if (-not (Test-Path $dir)) { continue }
    $exact = Join-Path $dir 'resources\app\lib\backend\resources\arduino-cli.exe'
    if (Test-Path $exact) { return $exact }
    $found = Get-ChildItem -Path $dir -Recurse -Filter 'arduino-cli.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.FullName }
  }
  $cmd = Get-Command 'arduino-cli' -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Get-System32Dir {
  $sysnative = Join-Path $env:SystemRoot 'Sysnative'   # 32-bit PowerShell on 64-bit Windows
  if (Test-Path $sysnative) { return $sysnative }
  return (Join-Path $env:SystemRoot 'System32')
}

# True if the Silicon Labs VCP driver package (silabser.inf) is in the driver store.
# The folder check works without admin rights; pnputil is a second opinion.
function Test-Cp210xDriver {
  $store = Join-Path (Get-System32Dir) 'DriverStore\FileRepository'
  $hit = Get-ChildItem -Path $store -Filter 'silabser.inf_*' -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($hit) { return $true }

  $pnputil = Join-Path (Get-System32Dir) 'pnputil.exe'
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $pnputil /enum-drivers 2>&1 | Out-String
  } catch {
    $out = ''
  } finally {
    $ErrorActionPreference = $old
  }
  return ($out -match 'silabser\.inf')
}

# CP210x USB-serial chips currently plugged in (Silicon Labs vendor ID 10C4).
# Callers wrap the result in @() because PowerShell unrolls arrays on return.
function Get-Cp210xDevices {
  try {
    return @(Get-PnpDevice -PresentOnly -ErrorAction Stop |
      Where-Object { $_.InstanceId -like 'USB\VID_10C4&PID_EA*' })
  } catch {
    return @()
  }
}

function Get-ComPort($Device) {
  if ($Device.FriendlyName -match '\((COM\d+)\)') { return $Matches[1] }
  return $null
}

function Get-DownloadsDir {
  try {
    $p = (New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path
    if ($p -and (Test-Path $p)) { return $p }
  } catch { }
  return (Join-Path $env:USERPROFILE 'Downloads')
}

# Newest driver zip already downloaded by the user (Downloads folder or repo folder).
function Find-DriverZip {
  foreach ($dir in @((Get-DownloadsDir), $RepoRoot)) {
    $zip = Get-ChildItem -Path $dir -Filter $DriverZipPattern -File -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($zip) { return $zip.FullName }
  }
  return $null
}

function Install-Cp210xDriver([string]$ZipPath) {
  $dest = Join-Path $env:TEMP 'CP210x_Universal_Windows_Driver'
  if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
  Expand-Archive -Path $ZipPath -DestinationPath $dest -Force
  $inf = Get-ChildItem -Path $dest -Recurse -Filter 'silabser.inf' | Select-Object -First 1
  if (-not $inf) { throw "압축 파일 안에 silabser.inf가 없어 ($ZipPath)" }

  Write-Info "관리자 권한 창이 뜨면 '예'를 눌러줘."
  $pnputil = Join-Path (Get-System32Dir) 'pnputil.exe'
  $p = Start-Process -FilePath $pnputil -ArgumentList @('/add-driver', "`"$($inf.FullName)`"", '/install') -Verb RunAs -Wait -PassThru
  Write-Info "pnputil 종료 코드: $($p.ExitCode)"
  # 0 = installed, 3010 = installed (reboot recommended),
  # 259 = package added but no plugged-in device was updated
  if (-not ((Test-Cp210xDriver) -or (@(0, 259, 3010) -contains $p.ExitCode))) {
    throw "드라이버 설치 실패 (pnputil 종료 코드 $($p.ExitCode))"
  }
  if ($p.ExitCode -eq 3010) { Write-Warn "재부팅을 권장한대." }
}

Write-Host "기상관측소 개발환경 설치 스크립트 (v2.1)" -ForegroundColor Green
if ($PSVersionTable.PSVersion.Major -lt 5) {
  Write-Warn "PowerShell 5 이상이 필요해 (현재 $($PSVersionTable.PSVersion)). Windows 10/11 기본 PowerShell이면 괜찮아."
}
Write-Host "저장소: $RepoRoot"
Write-Host "로그:   $LogFile"

if (Get-Process -Name 'Arduino IDE' -ErrorAction SilentlyContinue) {
  Write-Warn "Arduino IDE가 열려 있어. 설치가 꼬일 수 있으니 IDE를 닫고 다시 실행하는 걸 추천해."
}

# ---------- 1. arduino-cli ----------
Write-Step "1/5 Arduino IDE 안의 arduino-cli 찾기"
$Cli = Find-ArduinoCli
if ($Cli) {
  Write-Info "찾음: $Cli"
  $ideConfig = Join-Path $env:USERPROFILE '.arduinoIDE\arduino-cli.yaml'
  if (Test-Path $ideConfig) {
    $CliCommon += @('--config-file', $ideConfig)
    Write-Info "IDE 설정 사용: $ideConfig"
  } else {
    Write-Info "IDE 설정 파일이 아직 없어서 기본 위치를 사용해 (IDE와 같은 기본값)."
  }
  $CliCommon += @('--additional-urls', $Esp32IndexUrl)
  try { Invoke-Cli @('version') } catch { Write-Warn $_.Exception.Message }
  $Results['arduino-cli'] = 'OK'
} else {
  Write-Warn "arduino-cli를 못 찾았어. Arduino IDE 2.x 설치 폴더를 -IdePath로 알려줘."
  Write-Warn '예: setup-windows.bat -IdePath "D:\Apps\Arduino IDE"'
  $Results['arduino-cli'] = '실패: IDE 폴더 못 찾음'
}

# ---------- 2. CP210x driver ----------
Write-Step "2/5 CP210x USB 드라이버"
if ($SkipDriver) {
  $Results['CP210x 드라이버'] = '건너뜀 (-SkipDriver)'
} else {
  $okDevs = @(Get-Cp210xDevices | Where-Object { $_.Status -eq 'OK' })
  if ($okDevs.Count -gt 0) {
    Write-Info "ESP32(CP210x)가 이미 정상 인식돼 있어: $($okDevs[0].FriendlyName)"
    $Results['CP210x 드라이버'] = 'OK (이미 설치됨)'
  } elseif (Test-Cp210xDriver) {
    Write-Info "드라이버는 이미 설치돼 있어 (silabser.inf)."
    $Results['CP210x 드라이버'] = 'OK (이미 설치됨)'
  } else {
    try {
      $zip = Find-DriverZip
      if ($zip) {
        Write-Info "이미 받아둔 파일 사용: $zip"
      } else {
        try {
          $tmpZip = Join-Path $env:TEMP 'CP210x_Universal_Windows_Driver.zip'
          Write-Info "Silicon Labs 공식 사이트에서 받는 중..."
          Invoke-WebRequest -Uri $DriverUrl -OutFile $tmpZip -UseBasicParsing
          $zip = $tmpZip
        } catch {
          Write-Warn "사이트가 스크립트 다운로드를 거절했어: $($_.Exception.Message)"
          Write-Info "대신 브라우저로 드라이버 파일을 열게. 다운로드가 끝나면 이 창으로 돌아와."
          Write-Info "자동으로 안 받아지면 이 페이지에서 'CP210x Universal Windows Driver'를 받아줘:"
          Write-Info "  $DriverPage"
          Start-Process $DriverUrl
          $answer = Read-Host "  다운로드가 끝났으면 Enter (건너뛰려면 s 입력 후 Enter)"
          if ($answer -match '^\s*(s|ㄴ)\s*$') { throw "드라이버 단계를 건너뜀" }
          $zip = Find-DriverZip
          if (-not $zip) {
            throw "다운로드 폴더($(Get-DownloadsDir))에서 CP210x_Universal_Windows_Driver*.zip을 못 찾았어"
          }
          Write-Info "찾음: $zip"
        }
      }
      Install-Cp210xDriver $zip
      $Results['CP210x 드라이버'] = 'OK (설치함)'
    } catch {
      Write-Warn $_.Exception.Message
      Write-Warn "직접 설치: $DriverPage 에서 'CP210x Universal Windows Driver' 받고, 압축 풀어서 silabser.inf 우클릭 > 설치"
      $Results['CP210x 드라이버'] = "실패: $($_.Exception.Message)"
    }
  }
}

# ---------- 3. ESP32 core ----------
Write-Step "3/5 ESP32 보드 패키지 ($Esp32Core) - 처음엔 용량이 커서 몇 분 걸려"
if ($Cli) {
  try {
    Invoke-Cli @('core', 'update-index')
    Invoke-Cli @('core', 'install', $Esp32Core)
    $Results['ESP32 보드 패키지'] = 'OK'
  } catch {
    Write-Warn $_.Exception.Message
    $Results['ESP32 보드 패키지'] = "실패: $($_.Exception.Message)"
  }
} else {
  $Results['ESP32 보드 패키지'] = '건너뜀 (arduino-cli 없음)'
}

# ---------- 4. Libraries ----------
Write-Step "4/5 라이브러리 (버전 고정)"
if ($Cli) {
  try {
    Invoke-Cli @('lib', 'update-index')
    Invoke-Cli (@('lib', 'install') + $LibsWithDeps)
    Invoke-Cli (@('lib', 'install', '--no-deps') + $LibsNoDeps)
    $Results['라이브러리'] = 'OK'
  } catch {
    Write-Warn $_.Exception.Message
    $Results['라이브러리'] = "실패: $($_.Exception.Message)"
  }
} else {
  $Results['라이브러리'] = '건너뜀 (arduino-cli 없음)'
}

# ---------- 5. Compile check ----------
Write-Step "5/5 펌웨어 컴파일 확인 (Wi-Fi 코드 포함)"
$canCompile = $Cli -and ($Results['ESP32 보드 패키지'] -eq 'OK') -and ($Results['라이브러리'] -eq 'OK')
if ($SkipCompile) {
  $Results['컴파일 확인'] = '건너뜀 (-SkipCompile)'
} elseif (-not $canCompile) {
  $Results['컴파일 확인'] = '건너뜀 (앞 단계 실패)'
} else {
  # Work on a temp copy so the repo folder is untouched. If there is no secrets.h,
  # the example file is used so that the Wi-Fi/upload code is compiled too.
  $work = Join-Path $env:TEMP 'weatherstation-compile-check'
  $workSketch = Join-Path $work 'weather_station'
  try {
    if (Test-Path $work) { Remove-Item $work -Recurse -Force }
    New-Item -ItemType Directory -Path $work | Out-Null
    Copy-Item -Path $SketchDir -Destination $workSketch -Recurse
    $secrets = Join-Path $workSketch 'secrets.h'
    if (-not (Test-Path $secrets)) {
      Copy-Item -Path (Join-Path $workSketch 'secrets.example.h') -Destination $secrets
    }
    Write-Info ("시작 시각 {0:HH:mm:ss}. 처음엔 몇 분 동안 아무 출력 없이 조용할 수 있어 - 정상이야." -f (Get-Date))
    Write-Info "진행 중인지 보려면: 작업 관리자 > 세부 정보에서 cc1plus.exe가 떴다 사라지는지 확인"
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    try {
      Invoke-Cli @('compile', '--fqbn', $Fqbn, $workSketch)
      $Results['컴파일 확인'] = 'OK (기본 파티션)'
    } catch {
      Write-Warn "기본 파티션으로 실패. Huge APP 파티션으로 다시 시도해볼게."
      Invoke-Cli @('compile', '--fqbn', $Fqbn, '--board-options', 'PartitionScheme=huge_app', $workSketch)
      $Results['컴파일 확인'] = 'OK (Huge APP 파티션 필요 - IDE 도구 메뉴에서 Partition Scheme 변경)'
    }
    Write-Info ("컴파일 걸린 시간: {0}분 {1}초" -f [int][math]::Floor($watch.Elapsed.TotalMinutes), $watch.Elapsed.Seconds)
  } catch {
    Write-Warn $_.Exception.Message
    $Results['컴파일 확인'] = "실패: 위 로그의 오류 문구를 확인"
  } finally {
    if (Test-Path $work) { Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

# ---------- ESP32 connection ----------
$devs = @(Get-Cp210xDevices)
if ($devs.Count -eq 0) {
  $Results['ESP32 연결'] = '확인 안 됨 (CP210x 장치가 안 보여 - ESP32를 꽂고 다시 실행하면 확인돼)'
} else {
  $dev = $devs[0]
  $EspPort = Get-ComPort $dev
  if (($dev.Status -eq 'OK') -and $EspPort) {
    $Results['ESP32 연결'] = "OK ($EspPort)"
  } else {
    $Results['ESP32 연결'] = "문제 있음: $($dev.FriendlyName) / 상태 $($dev.Status) - 드라이버 확인 필요"
  }
}

# ---------- Summary ----------
Write-Step "결과"
foreach ($k in $Results.Keys) {
  $v = $Results[$k]
  if ($v -like 'OK*') { $color = 'Green' }
  elseif (($v -like '건너뜀*') -or ($v -like '확인 안 됨*')) { $color = 'Gray' }
  else { $color = 'Red' }
  Write-Host ("  {0,-14} {1}" -f $k, $v) -ForegroundColor $color
}

if ($Cli) {
  Write-Host ""
  Write-Host "PC에 있는 시리얼 포트 전체 (ESP32가 아닌 장치도 섞여 있을 수 있어):"
  try { Invoke-Cli @('board', 'list') } catch { Write-Warn $_.Exception.Message }
}

Write-Host ""
if ($EspPort) {
  Write-Host "다음: Arduino IDE에서 firmware\weather_station\weather_station.ino 열기 -> 보드 'ESP32 Dev Module' -> 포트 $EspPort -> 업로드"
} else {
  Write-Host "다음: Arduino IDE에서 firmware\weather_station\weather_station.ino 열기 -> 보드 'ESP32 Dev Module' -> ESP32 포트 선택 -> 업로드"
}
Write-Host "문제가 있으면 로그 파일을 보내줘: $LogFile"

try { Stop-Transcript | Out-Null } catch { }
try { [Console]::OutputEncoding = $OrigConsoleEncoding } catch { }

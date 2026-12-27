param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$setup = Join-Path $PSScriptRoot 'setup-windows.ps1'
$name = 'arduino-ide_2.3.10_Windows_64bit.zip'
$expected = '5dd9d6b2e2c9ef8dd9d98da7808f712daff97911a91d3ccfaf946355c6b6abb3'
$dir = Join-Path $env:LOCALAPPDATA 'Programs\Arduino IDE'
$portable = Join-Path (Split-Path -Parent $root) 'IDE'
if ((Test-Path -LiteralPath (Join-Path $portable 'Arduino IDE.exe')) -and
    (Test-Path -LiteralPath (Join-Path $portable 'resources\app\lib\backend\resources\arduino-cli.exe'))) {
    $dir = $portable
    Write-Host "Arduino IDE 준비 완료. 다운로드와 압축 해제를 건너뜁니다. $dir"
}
$exe = Join-Path $dir 'Arduino IDE.exe'
$cli = Join-Path $dir 'resources\app\lib\backend\resources\arduino-cli.exe'
$sketch = Join-Path $root 'firmware\weather_station\weather_station.ino'
foreach ($item in @($setup, $sketch, (Join-Path $root 'firmware\weather_station\secrets.example.h'))) {
    if (!(Test-Path -LiteralPath $item -PathType Leaf)) { throw "파일을 찾지 못했어요. $item" }
}
if ($CheckOnly) {
    if (!(Test-Path -LiteralPath $cli)) { throw 'Arduino CLI를 찾지 못했어요.' }
    Write-Host "Arduino IDE $((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion)"
    & $cli version
    if ($LASTEXITCODE -ne 0) { throw 'CLI 확인 실패' }
    Write-Output 'Local files OK'
    return
}
if (Get-Process -Name 'Arduino IDE' -ErrorAction SilentlyContinue) { throw 'Arduino IDE를 닫고 다시 실행해 주세요.' }
if (!(Test-Path -LiteralPath $exe)) {
    if (Test-Path -LiteralPath $dir) { throw "기존 폴더가 있어 설치를 중단했어요. $dir" }
    $tmp = Join-Path $env:TEMP ('ws-' + [guid]::NewGuid().ToString('N').Substring(0,10))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    $zip = Join-Path $env:USERPROFILE "Downloads\$name"
    if (!(Test-Path -LiteralPath $zip)) {
        Write-Host 'Arduino IDE 2.3.10 공식 배포 파일을 받는 중입니다.'
        $zip = Join-Path $tmp $name
        & curl.exe --fail --location --proto '=https' --proto-redir '=https' --retry 2 --output $zip "https://downloads.arduino.cc/arduino-ide/$name"
        if ($LASTEXITCODE -ne 0) { throw '다운로드에 실패했어요. 네트워크 연결을 확인해 주세요.' }
    }
    if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) { throw 'Arduino 공식 배포본과 파일이 일치하지 않아 중단했어요.' }
    Write-Host '파일 검증 완료. 압축을 푸는 중입니다.'
    $unpacked = Join-Path $tmp 'i'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zip,$unpacked)
    $files = @(Get-ChildItem -LiteralPath $unpacked -Recurse -File -Filter 'Arduino IDE.exe')
    if ($files.Count -ne 1) { throw '압축 안에서 Arduino IDE 실행 파일을 구분할 수 없어요.' }
    $srcDir = $files[0].Directory.FullName
    if (!$srcDir.StartsWith($tmp + '\',[StringComparison]::OrdinalIgnoreCase)) { throw '잘못된 설치 경로입니다.' }
    New-Item -Path (Split-Path -Parent $dir) -ItemType Directory -Force | Out-Null
    if (Test-Path -LiteralPath $dir) { throw '설치 폴더가 이미 있습니다.' }
    [System.IO.Directory]::Move($srcDir, $dir)
    if ($zip -eq (Join-Path $tmp $name)) { Remove-Item -LiteralPath $zip }
}
if (!(Test-Path -LiteralPath $cli)) { throw 'Arduino CLI를 찾지 못했어요.' }
Write-Host 'ESP32와 센서 라이브러리를 설치하고 컴파일만 검사합니다. 보드에는 업로드하지 않습니다.'
& $setup -IdePath $dir -SkipDriver

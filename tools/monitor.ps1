param([int]$Seconds = 0)
$ErrorActionPreference = 'Stop'
$map = Get-ItemProperty -Path 'HKLM:\HARDWARE\DEVICEMAP\SERIALCOMM' -ErrorAction SilentlyContinue
$ports = @($map.PSObject.Properties | Where-Object { $_.Name -match '^\\Device\\Silabser\d+$' -and $_.Value -match '^COM\d+$' } | ForEach-Object { $_.Value })
if ($ports.Count -ne 1) { Write-Host 'Silicon Labs 장치 한 대가 연결돼 있어야 합니다. USB 연결을 확인하세요.'; exit 1 }
$port = New-Object System.IO.Ports.SerialPort($ports[0],115200)
$port.DtrEnable = $false
$port.RtsEnable = $false
$port.ReadTimeout = 900
try {
    $port.Open()
    Write-Host "기상관측소 $($ports[0]) / 115200 · 읽기 전용 · 종료하려면 창을 닫으세요." -ForegroundColor Cyan
    Write-Host '빗물센서가 분리돼 있다면 Rain Raw 값은 무시하세요.'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($Seconds -eq 0 -or $clock.Elapsed.TotalSeconds -lt $Seconds) {
        try { $line = $port.ReadLine().Trim() }
        catch [TimeoutException] { continue }
        if ($line -match '^Upload result: HTTP 201\b') { Write-Host 'HTTP 201 · 서버가 측정값을 받았습니다.' -ForegroundColor Green }
        elseif ($line -eq 'Setup: http://192.168.4.1') { Write-Host '휴대폰에서 WeatherStation-demo-01에 연결한 뒤 http://192.168.4.1 을 여세요.' -ForegroundColor Cyan }
        elseif ($line -eq 'Setup: saved') { Write-Host '보드에 Wi-Fi를 저장했습니다. 서버 응답을 기다리세요.' -ForegroundColor Green }
        elseif ($line -match '^Setup: (connection failed|storage error|AP error)$') { Write-Host $line -ForegroundColor Yellow }
        elseif ($line -match '^Wi-Fi: not connected$') { Write-Host 'Wi-Fi 연결 안 됨' -ForegroundColor Yellow }
        elseif ($line -match '^(Temperature|Humidity|Pressure|Light|UV Raw|UV Voltage|Rain Raw): [-0-9.]+[ A-Za-z%]*$|^Wi-Fi: connected, RSSI -?\d+ dBm$|^Wi-Fi status: [ a-zA-Z0-9.()-]+$|^Upload result: HTTP -?\d+.*$|^ERROR: (BME280|BH1750) not found!$|^----+$') { Write-Host $line }
    }
} finally { $port.Dispose() }

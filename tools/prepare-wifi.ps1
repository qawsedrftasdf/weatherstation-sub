param([switch]$SelfTest)
$ErrorActionPreference = 'Stop'
$folder = Join-Path (Split-Path -Parent $PSScriptRoot) 'firmware\weather_station'
$dest = Join-Path $folder 'secrets.h'
$url = 'https://project.example.invalid/functions/v1/ingest'
function New-SetupKey {
    $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    $bytes = New-Object byte[] 16
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return -join ($bytes | ForEach-Object { $alphabet[$_ -band 31] })
}
function Test-DeviceFormat([string]$value) {
    return ($value -cmatch '^[a-zA-Z0-9_+/=-]{16,256}$' -and $value -notmatch '^(sb_|sbp_|eyJ|sk-|ghp_|github_pat_)')
}
function New-Header([string]$token,[string]$key) {
    if (!(Test-DeviceFormat $token) -or $key -cnotmatch '^[A-Z2-9]{16}$') {throw 'Invalid settings'}
    return @"
#pragma once
#define WIFI_SSID ""
#define WIFI_PASSWORD ""
#define SETUP_PASSWORD "$key"
#define DEVICE_ID "demo-01"
#define INGEST_URL "$url"
#define DEVICE_TOKEN "$token"
"@
}
function Confirm-Device([string]$token) {
    # The ingest function authenticates the device, then rejects a boolean fw before inserting.
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    try {
        $client.Timeout = [TimeSpan]::FromSeconds(15)
        $client.DefaultRequestHeaders.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer',$token)
        $body = [Net.Http.StringContent]::new('{"device_id":"demo-01","fw":false}',[Text.Encoding]::UTF8,'application/json')
        $res = $client.PostAsync($url,$body).GetAwaiter().GetResult()
        $status = [int]$res.StatusCode
        if ($status -eq 401) {return 'denied'}
        if ($status -eq 400) {
            $data = $res.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json
            if ($data.error -ceq 'fw must be a short string') {return 'ok'}
        }
        return 'unknown'
    } finally { $client.Dispose() }
}
if ($SelfTest) {
    $key=New-SetupKey
    if ((Test-DeviceFormat 'sb_secret_donotuse1234') -or (Test-DeviceFormat 'eyJxxx.xxx.xxx') -or (Test-DeviceFormat 'sbp_123456789123456789')) {throw 'Key filter failed'}
    if (!(New-Header 'local-placeholder-123' $key).Contains($key)) {throw 'Header failed'}
    'Local checks passed'; return
}
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
function Show-SetupKey([string]$key) {
    [void][Windows.Forms.MessageBox]::Show("설정용 Wi-Fi   WeatherStation-demo-01`n암호   $key`n`n펌웨어 업로드 후 휴대폰에서 위 Wi-Fi에 연결하세요.`n인터넷 없이 연결을 유지한 뒤 http://192.168.4.1 을 여세요.`n`n이 창을 닫아도 같은 파일을 실행하면 암호를 다시 볼 수 있어요.`n아직 보드에 업로드하지 않았어요.",'기상관측소 · 설정용 Wi-Fi')
}
if(Test-Path -LiteralPath $dest) {
    $m=[regex]::Match([IO.File]::ReadAllText($dest),'(?m)^#define SETUP_PASSWORD "([A-Z2-9]{16})"')
    if ($m.Success) { Show-SetupKey $m.Groups[1].Value }
    else { [void][Windows.Forms.MessageBox]::Show('기존 secrets.h가 있어 덮어쓰지 않았어요.') }
    return
}
$form=New-Object Windows.Forms.Form
$form.Text='기상관측소 · demo-01'
$form.Font=New-Object Drawing.Font('Malgun Gothic',10)
$form.ClientSize=New-Object Drawing.Size(540,276)
$form.StartPosition='CenterScreen'
$form.FormBorderStyle='FixedDialog'
$form.MaximizeBox=$false
$label=New-Object Windows.Forms.Label
$label.SetBounds(20,16,504,110)
$label.Text="별도로 발급한 demo-01 기기 토큰을 입력하세요.`n계정 토큰, 프로젝트 API 키, Wi-Fi 비밀번호는 입력하지 마세요.`n`n관측소의 Supabase ingest에서 확인 후 이 PC의 secrets.h에`n평문으로 저장합니다. 파일을 공유하지 마세요."
$field=New-Object Windows.Forms.TextBox
$field.SetBounds(20,133,498,32)
$field.UseSystemPasswordChar=$true
$note=New-Object Windows.Forms.Label
$note.SetBounds(20,171,500,42)
$note.Text='기존 토큰을 재발급하거나 보드에 업로드하지 않습니다.'
$btn=New-Object Windows.Forms.Button
$btn.SetBounds(287,220,231,40)
$btn.Text='기기 토큰 확인 후 저장'
$form.Controls.AddRange(@($label,$field,$note,$btn))
$btn.Add_Click({
    $v=$field.Text.Trim()
    if (!(Test-DeviceFormat $v)) {$note.Text='기기 전용 토큰 형식을 확인하세요. 저장하지 않았어요.';return}
    $btn.Enabled=$false; $note.Text='관측소 서버에 확인 중…';$form.Refresh()
    try {
        $result=Confirm-Device $v
        if ($result -eq 'denied') {$note.Text='토큰이 유효하지 않거나 기기가 비활성 상태예요. 저장하지 않았어요.';return}
        if ($result -ne 'ok') {$note.Text='demo-01 인증을 확인할 수 없어 저장하지 않았어요.';return}
        $key=New-SetupKey
        $bytes=[Text.Encoding]::ASCII.GetBytes((New-Header $v $key))
        $file=[IO.File]::Open($dest,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try {$file.Write($bytes,0,$bytes.Length)} finally {$file.Dispose()}
        $field.Clear(); $form.Hide();Show-SetupKey $key; $form.Close()
    } catch { $note.Text='통신 또는 저장에 실패했어요. 네트워크와 기존 파일을 확인하세요.' }
    finally { $btn.Enabled=$true }
})
[void]$form.ShowDialog()
$form.Dispose()

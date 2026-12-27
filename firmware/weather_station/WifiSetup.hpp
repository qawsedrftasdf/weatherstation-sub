#pragma once
#include <WebServer.h>
#include <Preferences.h>
#include <esp_random.h>

// Old secrets.h files still work; never create an open access point.
#ifndef SETUP_PASSWORD
#define SETUP_PASSWORD ""
#endif

namespace stationWifi {
constexpr uint32_t retryMs = WIFI_RETRY_INTERVAL_MS;
constexpr uint32_t trialMs = 25000, windowMs = 600000, graceMs = 9000;
const IPAddress ip(192,168,4,1);
WebServer web(ip, 80);
Preferences prefs;
struct Profile { char ssid[33]; char pass[65]; };
Profile saved{}, candidate{};
enum Phase { Idle, Queued, Trying, Failed, Success, StorageError };
Phase phase = Idle;
bool ready = false, portal = false, online = false;
uint32_t opened, changed, downSince;
String nonce;
bool testing() { return phase == Queued || phase == Trying; }

bool valid(const String &s, const String &p) {
  if (!s.length() || s.length() > 32 || p.length() < 8 || p.length() > 64) return false;
  for (size_t i=0; i<s.length(); ++i) if ((uint8_t)s[i] < 32) return false;
  for (size_t i=0; i<p.length(); ++i) {
    if ((uint8_t)p[i] < 32 || (p.length()==64 && !isxdigit((unsigned char)p[i]))) return false;
  }
  return true;
}

const char page[] PROGMEM = R"HTML(<!doctype html>
<html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>기상관측소 Wi-Fi</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#eff5f7;color:#153843;font:16px/1.6 system-ui;word-break:keep-all}
main{max-width:450px;margin:6vh auto;padding:26px}small{letter-spacing:2px;color:#007671;font-weight:700}
h1{font-size:27px;line-height:1.3;margin:10px 0}label{display:block;font-weight:600;margin:18px 0 5px}
input,button{width:100%;border:1px solid #9fb7be;border-radius:10px;font:inherit;padding:13px}
button{background:#006c66;color:white;border:0;font-weight:bold;margin-top:20px}button:disabled{opacity:.55}
output{display:block;margin:16px 0;font-weight:600}p{font-size:14px;color:#40616d}
</style>
<main><small>DEMO-01 · 기상관측소</small><h1>Wi-Fi 연결</h1>
<p>관측소가 사용할 2.4 GHz 네트워크를 입력해 주세요. 연결에 성공하면 보드에 저장됩니다.</p>
<form method="post" action="/connect" autocomplete="off">
<input type="hidden" name="code" value="@CODE@">
<label for="ssid">Wi-Fi 이름</label><input id="ssid" name="ssid" required maxlength="32" autocapitalize="none" spellcheck="false">
<label for="pw">Wi-Fi 비밀번호</label><input id="pw" name="pw" type="password" autocomplete="new-password" required minlength="8" maxlength="64">
<button>연결하고 저장하기</button></form><output aria-live="polite"></output>
<p>인터넷 연결이 없다는 안내가 뜨면 현재 연결을 유지해 주세요. 연결이 끝나면 설정용 Wi-Fi는 꺼집니다.</p></main>
<script>
const f=document.querySelector('form'), out=document.querySelector('output'), b=f.querySelector('button');
let timer;
function show(t,lock){out.textContent=t;b.disabled=lock}
async function check(){
 clearTimeout(timer);
 try{
 const r=await fetch('/status',{cache:'no-store'}); if(!r.ok)throw Error();
 const s=await r.text();
 if(s==='ok')return show('저장했어요. 휴대폰을 평소 쓰는 Wi-Fi로 연결하세요.',true);
 if(s==='failed')return show('연결에 실패했어요. 이름과 비밀번호를 확인하고 다시 시도하세요.',false);
 if(s==='storage')return show('연결됐지만 보드에 저장하지 못했어요. 다시 시도하세요.',false);
 if(s==='idle')return show('',false);
 show('연결을 확인하고 있어요. 최대 25초 걸려요.',true);
 }catch{show('설정용 Wi-Fi 연결을 확인해 주세요. 연결이 끝나면 설정용 Wi-Fi가 꺼져요.',true)}
 timer=setTimeout(check,1500)
}
f.onsubmit=async e=>{
 e.preventDefault(); clearTimeout(timer);show('연결 요청 중…',true);
 try{
 const r=await fetch('/connect',{method:'POST',body:new URLSearchParams(new FormData(f))});
 if(r.status===400)return show('이름은 1~32바이트, 비밀번호는 8~63바이트로 입력하세요.',false);
 if(r.status===403)return show('설정 시간이 지났어요. 페이지를 새로 열어 주세요.',false);
 document.getElementById('pw').value='';
 }catch{}
 check()
};check()
</script></html>)HTML";

bool local() {
  const String host = web.hostHeader();
  if (!portal || web.client().localIP()!=ip || (host!="192.168.4.1" && host!="192.168.4.1:80")) {
    web.send(403,"text/plain","Forbidden"); return false;
  }
  web.sendHeader("Cache-Control","no-store");
  web.sendHeader("Content-Security-Policy","default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  return true;
}
void routes() {
  web.on("/", HTTP_GET, [](){
    if(!local()) return;
    String html(page); html.replace("@CODE@",nonce);
    web.send(200,"text/html; charset=utf-8",html);
  });
  web.on("/status", HTTP_GET, [](){
    if(!local()) return;
    web.send(200,"text/plain",testing()?"waiting":phase==Failed?"failed":
      phase==Success?"ok":phase==StorageError?"storage":"idle");
  });
  web.on("/connect", HTTP_POST, [](){
    if(!local()) return;
    if(nonce.isEmpty() || web.arg("code")!=nonce) {web.send(403,"text/plain","Expired");return;}
    if(testing() || phase==Success) {web.send(409,"text/plain","Busy");return;}
    String s=web.arg("ssid"), p=web.arg("pw");
    if(!valid(s,p)){web.send(400,"text/plain","Invalid");return;}
    candidate=Profile{};
    s.toCharArray(candidate.ssid,sizeof(candidate.ssid));
    p.toCharArray(candidate.pass,sizeof(candidate.pass));
    phase=Queued; changed=millis();
    web.send(202,"text/plain","Testing");
  });
  web.onNotFound([](){web.send(404,"text/plain","Not found");});
}
void closePortal(){
  web.stop(); portal=false; nonce="";
  WiFi.mode(WIFI_STA);
  phase=Idle;
  Serial.println("Setup: closed");
}
void openPortal(uint32_t now){
  downSince=now;
  if(strlen(SETUP_PASSWORD)<12 || strlen(SETUP_PASSWORD)>63) return;
  if(!WiFi.softAP("WeatherStation-" DEVICE_ID,SETUP_PASSWORD,1,0,1)){
    WiFi.mode(WIFI_STA);Serial.println("Setup: AP error");return;
  }
  char n[33];
  snprintf(n,sizeof n,"%08lx%08lx%08lx%08lx",(unsigned long)esp_random(),(unsigned long)esp_random(),
    (unsigned long)esp_random(),(unsigned long)esp_random());
  nonce=n; opened=now; phase=Idle; portal=true;
  web.begin();
  Serial.println("Setup: http://192.168.4.1");
}
void retry(uint32_t now){
  lastWifiAttemptMs=now;
  if(saved.ssid[0]) WiFi.begin(saved.ssid,saved.pass);
  else if(strlen(WIFI_SSID)) WiFi.begin(WIFI_SSID,WIFI_PASSWORD);
}
void start(){
  ready=prefs.begin("ws-wifi",false);
  if(ready && prefs.getBytesLength("profile")==sizeof(saved)){
    if(prefs.getBytes("profile",&saved,sizeof(saved))!=sizeof(saved) ||
       saved.ssid[32] || saved.pass[64] || !valid(saved.ssid,saved.pass)) saved=Profile{};
  }
  if(!saved.ssid[0] && !strlen(WIFI_SSID) && strlen(SETUP_PASSWORD)<12) return;
  wifiEnabled=true;
  WiFi.persistent(false); // candidates never go to the SDK's flash storage
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  routes();
  downSince=millis();
  if(!saved.ssid[0] && !strlen(WIFI_SSID)) openPortal(downSince);
  else retry(downSince);
}
void tick(uint32_t now){
  if(!wifiEnabled) return;
  if(portal) web.handleClient();
  now=millis();
  wl_status_t status=WiFi.status();
  if(status!=lastWifiStatus){
    Serial.print("Wi-Fi status: "); Serial.println(wifiStatusName(status)); lastWifiStatus=status;
  }
  bool connected=status==WL_CONNECTED && WiFi.localIP()!=IPAddress(0,0,0,0);
  if(phase==Queued){
    if(now-changed>=600){
      WiFi.disconnect(false,false,350);
      WiFi.begin(candidate.ssid,candidate.pass);
      phase=Trying; changed=millis(); online=false;
    }
    return;
  }
  if(phase==Trying){
    if(connected && WiFi.SSID()==candidate.ssid){
      // One NVS blob: a typo or a failed write leaves the previous pair intact.
      if(ready && prefs.putBytes("profile",&candidate,sizeof(candidate))==sizeof(candidate)){
        saved=candidate; phase=Success;
        Serial.println("Setup: saved");
      }else{
        phase=StorageError; WiFi.disconnect(); connected=false;
        Serial.println("Setup: storage error");
      }
    }else if(now-changed>=trialMs){
      WiFi.disconnect(); phase=Failed; connected=false;
      Serial.println("Setup: connection failed");
    }else return;
    changed=lastWifiAttemptMs=opened=now;
    candidate=Profile{};
  }
  if(connected){
    online=true; lastWifiAttemptMs=now;
    if(portal && (phase!=Success || now-changed>=graceMs)) closePortal();
    return;
  }
  if(online){online=false; downSince=now; lastWifiAttemptMs=now; if(phase==Success)phase=Failed;}
  if(portal && now-opened>=windowMs){closePortal();downSince=now;}
  if(!portal && now-downSince>=retryMs) openPortal(now);
  if(now-lastWifiAttemptMs>=retryMs){
    WiFi.disconnect(); retry(now);
  }
}
}  // namespace stationWifi

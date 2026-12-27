// Dashboard settings.
//
// The publishable key is meant to be public (it ships in the web page). With it, a
// browser uses read-only dashboard functions. It cannot access raw tables or issue tokens.
// Never put a Supabase secret key here.
window.WS_CONFIG = {
  supabaseUrl: 'https://project.example.invalid',
  publishableKey: 'YOUR_PUBLISHABLE_KEY',
  deviceId: 'demo-01',
};

// 실내/실외 표시와 현재 하늘 추정. 위치를 확인할 수 없을 때는 추정하지 않는다.
// 조도 기준(20,000 / 10,000 lux)은 임시값이다. 실외에서 비교하며 조정한다.
window.WS_SKY={
  sunElevation(ms){
    const r=Math.PI/180,n=ms/864e5-10957.5,g=(357.528+0.9856003*n)*r;
    const l=(280.46+0.9856474*n+1.915*Math.sin(g)+0.02*Math.sin(2*g))*r,e=23.439*r;
    const dec=Math.asin(Math.sin(e)*Math.sin(l)),ra=Math.atan2(Math.cos(e)*Math.sin(l),Math.cos(l));
    const h=(280.46061837+360.98564736629*n+127.03)*r-ra,lat=37.26*r;
    return Math.asin(Math.sin(lat)*Math.sin(dec)+Math.cos(lat)*Math.cos(dec)*Math.cos(h))/r;
  },
  estimate(s,now){
    if(!s||!(now-Date.parse(s.received_at)<=180000))return '최신 측정값이 없어 판단하지 않아요';
    const rain=s.rain_raw,lux=s.lux;
    const wet=rain>=1758&&rain<=2894,dry=rain===4095;
    if(!wet&&!dry)return rain===0?'빗물 감지판 연결 확인 필요':'빗물 감지판 값 판정 보류';
    const day=this.sunElevation(now)>15&&Number.isFinite(lux);
    if(wet){
      if(!day)return '감지판 젖음 · 비 또는 이슬';
      if(lux>=20000)return '밝은데 감지판 젖음 · 여우비, 남은 물기, 이슬 중 하나';
      return lux<10000?'비 추정':'감지판 젖음 · 약한 비 가능';
    }
    if(!day)return '비 감지 없음 · 해가 낮아 하늘 상태는 판단 안 해요';
    return lux>=Climate.strongLightLux?'맑음 추정':lux<10000?'흐림 추정':'구름 조금 추정';
  }
};
(()=>{
  const badge=document.getElementById('place-note'),sky=document.getElementById('sky-note');
  window.updateStationContext=(mode,latest,now)=>{
    const labels={
      indoor:'실내 테스트 중 · 실외 기록과 분석에서 제외해요.',
      settling:'실외로 옮긴 뒤 20분이 지난 측정값부터 그래프와 분석에 써요.',
      unknown:'센서 위치를 확인 중이에요.'
    };
    badge.textContent=labels[mode]||'';
    badge.hidden=!badge.textContent;
    const diff=document.getElementById('wx-diff');
    if(diff)diff.style.display=mode==='outdoor'?'':'none';
    sky.textContent=mode==='outdoor'?'지금 하늘 추정(임시 기준) · '+window.WS_SKY.estimate(latest,now)
      :mode==='stale'?'최신 측정값이 없어 하늘 상태를 판단하지 않아요.':'';
    sky.hidden=!sky.textContent;
  };
})();

// AI 문장의 **중요한 말**을 굵게 보여준다.
(()=>{
  const bold=box=>{
    if(!box)return;
    const run=()=>{
      const walker=document.createTreeWalker(box,NodeFilter.SHOW_TEXT),nodes=[];
      while(walker.nextNode())if(/\*\*.+?\*\*/.test(walker.currentNode.data))nodes.push(walker.currentNode);
      for(const node of nodes)node.replaceWith(...node.data.split(/\*\*(.+?)\*\*/).map((t,i)=>{if(!(i%2))return t;const b=document.createElement('b');b.textContent=t;return b}));
    };
    new MutationObserver(run).observe(box,{childList:true,subtree:true});
  };
  bold(document.getElementById('wx-response'));
  bold(document.getElementById('wx-past-list'));
})();

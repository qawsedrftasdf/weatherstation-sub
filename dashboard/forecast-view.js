// All time labels and sunset decisions use the station's Korean calendar day.
const ForecastView=(()=>{
  const byId=id=>document.getElementById('wx-'+id);
  const fmt=(n,unit)=>Number.isFinite(n)?n+unit:'—';
  const stamp=Climate.stamp;
  const kst=ms=>new Date(ms+32400000).toISOString().slice(11,16);
  const toTime=hour=>Date.parse(hour+':00:00+09:00');
  const shortTime=h=>Number(h.slice(11))+'시';
  const hourLabel=(h,now)=> (h.slice(0,10)===stamp(now).slice(0,10)?'오늘 ':'내일 ')+shortTime(h);
  const node=(tag,cls,text)=>{
    const n=document.createElement(tag);n.className=cls;
    if(text!=null)n.textContent=text;
    return n;
  };
  const names={clear:'맑음',night:'맑음',partly:'구름 많음',partlyNight:'구름 많음',
    cloudy:'흐림',fog:'안개',rain:'비',snow:'눈',mixed:'비·눈',storm:'뇌우',unknown:'정보 없음'};

  // Use official SKY and PTY when present. Do not infer snow, rain, or sky
  // from temperature or precipitation probability alone.
  function sky(row){
    if(!row)return null;
    if([3,7].includes(row.pty))return 'snow';
    if([2,6].includes(row.pty))return 'mixed';
    if([1,4,5].includes(row.pty))return 'rain';
    if(row.sky===1)return 'clear';
    if(row.sky===3)return 'partly';
    if(row.sky===4)return 'cloudy';
    const c=row.code;
    if(c===0)return 'clear';
    if(c===1||c===2)return 'partly';
    if(c===3)return 'cloudy';
    if(c===45||c===48)return 'fog';
    if((c>=71&&c<=77)||c===85||c===86)return 'snow';
    if((c>=51&&c<=67)||(c>=80&&c<=82))return 'rain';
    if(c>=95&&c<=99)return 'storm';
    const yr=row.symbol;
    if(!yr)return null;
    if(/thunder/.test(yr))return 'storm';
    if(/sleet/.test(yr))return 'mixed';
    if(/snow/.test(yr))return 'snow';
    if(/rain/.test(yr))return 'rain';
    if(/^clearsky/.test(yr))return 'clear';
    if(/^(fair|partly)/.test(yr))return 'partly';
    if(/^cloudy/.test(yr))return 'cloudy';
    if(/^fog/.test(yr))return 'fog';
    return null;
  }
  function condition(kind,hour){
    const dark=window.WS_SKY.sunElevation(toTime(hour))<0;
    const icon=dark&&kind==='clear'?'night':dark&&kind==='partly'?'partlyNight':kind||'unknown';
    return {icon,label:names[icon]};
  }
  function hourlySky(row){
    const official=sky(row.values.find(v=>v.name==='기상청'));
    if(official)return condition(official,row.hour);
    const votes=new Map();
    for(const val of row.values){
      const kind=sky(val);
      if(kind)votes.set(kind,(votes.get(kind)||0)+1);
    }
    const ranked=[...votes.entries()].sort((a,b)=>b[1]-a[1]);
    // A tie is not a consensus. Keep all actual values in the detailed view.
    return condition(ranked[0]?.[1]> (ranked[1]?.[1]||0)?ranked[0][0]:null,row.hour);
  }

  function current(sensor,obs,now){
    const kma=obs?.state==='ready'&&[stamp(now),stamp(now-3600000)].includes(obs.hour)?obs:null;
    const local=Number.isFinite(sensor?.temperature_c)&&now-Date.parse(sensor.received_at)<=180000;
    const temp=local?sensor.temperature_c:kma?.tempC;
    const pressure=Number.isFinite(sensor?.pressure_hpa)&&now-Date.parse(sensor.received_at)<=180000;
    const kind=condition(sky(kma),kma?.hour||stamp(now));
    const day=new Date(now+32400000);
    byId('today').textContent=(day.getUTCMonth()+1)+'월 '+day.getUTCDate()+'일 '+'일월화수목금토'[day.getUTCDay()]+'요일';
    byId('current').textContent=Number.isFinite(temp)?Number(temp.toFixed(1)).toString():'—';
    const icon=kind.icon==='unknown'?'thermometer':kind.icon;
    const host=byId('now-icon');
    host.replaceChildren(WSIcons.make(icon));
    host.title=kind.icon==='unknown'?'기온':'기상청 날씨 · '+kind.label;
    const source=local?'실외 센서 '+kst(Date.parse(sensor.received_at))
      :kma?'기상청 '+shortTime(kma.hour)+' 관측':obs?'최신 관측값 없음':'날씨 확인 중';
    byId('current-source').textContent=(kind.icon==='unknown'?'':kind.label+' · ')+source;
    byId('humidity').textContent=fmt(local?Math.round(sensor.humidity_pct??NaN):kma?.humidityPct,'%');
    byId('wind-label').textContent=local?'기상청 바람':'바람';
    byId('wind').textContent=fmt(kma?.windMS,' m/s');
    byId('third-icon').replaceChildren(WSIcons.make(pressure?'pressure':'rainfall'));
    byId('third-label').textContent=pressure?'기압':'1시간 강수량';
    byId('third').textContent=pressure?fmt(Math.round(sensor.pressure_hpa),' hPa'):fmt(kma?.previous1hMM,' mm');
  }

  const rail=byId('hour-scroll'),track=byId('hours'),prev=byId('prev'),next=byId('next');
  const nav=byId('hour-nav'),toggle=byId('table-toggle');
  const buttons=[];
  let data=[],active=0,chosenHour=null,displayTime=Date.now();
  const line=document.createElementNS('http://www.w3.org/2000/svg','svg');
  line.setAttribute('aria-hidden','true');
  line.setAttribute('preserveAspectRatio','none');
  line.setAttribute('viewBox','0 0 1200 64');
  const stroke=document.createElementNS(line.namespaceURI,'path');
  stroke.setAttribute('vector-effect','non-scaling-stroke');
  line.append(stroke);track.append(line);
  function resize(){
    if(!rail.clientWidth)return;
    const slots=Math.max(4,Math.min(12,Math.floor(rail.clientWidth/60)));
    track.style.width=1200/slots+'%';
    updateArrows();
  }
  function updateArrows(){
    const last=rail.scrollWidth-rail.clientWidth;
    nav.hidden=rail.hidden||last<2;
    prev.disabled=rail.scrollLeft<2;
    next.disabled=rail.scrollLeft>=last-2;
  }
  function move(direction){
    const col=track.clientWidth/12;
    const count=Math.max(1,Math.round(rail.clientWidth/col)-1);
    rail.scrollBy({left:direction*col*count,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
  }
  prev.addEventListener('click',()=>move(-1));
  next.addEventListener('click',()=>move(1));
  rail.addEventListener('scroll',updateArrows,{passive:true});
  rail.addEventListener('scrollend',()=>{
    if(!data.length||!rail.clientWidth||track.contains(document.activeElement))return;
    const col=track.clientWidth/12,first=Math.round(rail.scrollLeft/col);
    if(active<first||active>=first+Math.round(rail.clientWidth/col))select(first,true);
  });
  new ResizeObserver(resize).observe(rail);
  toggle.addEventListener('click',()=>{
    const box=byId('numbers');
    box.hidden=!box.hidden;
    toggle.setAttribute('aria-expanded',String(!box.hidden));
  });
  function select(i,user=false){
    active=i;
    const h=data[i];
    if(!h)return;
    if(user)chosenHour=h.hour;
    for(const [index,col] of buttons.entries()){
      col.button.tabIndex=i===index?0:-1;
      col.button.setAttribute('aria-pressed',String(i===index));
    }
    const info=byId('focus');
    const temp=Number.isFinite(h.display)?' '+h.display+'°C':'';
    const head=node('strong','picked-time',hourLabel(h.hour,displayTime)+' · '+h.description.label+temp);
    info.replaceChildren(head);
    if(h.values.length){
      for(const label of ['습도 '+fmt(h.humidity,'%'),'바람 '+fmt(h.wind,' m/s'),
        h.rainCount?'비·눈 '+h.rainCount+'곳 중 '+h.wet+'곳':'강수 자료 없음']){
        info.append(node('span','picked-stat',label));
      }
    }
    if(user){
      const btn=buttons[i].button;
      const left=btn.offsetLeft, right=left+btn.offsetWidth;
      if(left<rail.scrollLeft)rail.scrollLeft=left;
      else if(right>rail.scrollLeft+rail.clientWidth)rail.scrollLeft=right-rail.clientWidth;
    }
  }
  function column(i){
    const button=node('button','hour-item');
    button.type='button';
    const time=node('span','hour-label'),symbol=node('span','hour-symbol');
    const chance=node('span','hour-pop'),prob=node('span','');
    const temp=node('span','hour-degree'),dot=node('span','hour-dot');
    chance.append(WSIcons.make('drop'),prob);
    button.append(time,symbol,chance,temp,dot);
    button.addEventListener('click',()=>select(i,true));
    button.addEventListener('keydown',event=>{
      const target={ArrowLeft:i-1,ArrowRight:i+1,Home:0,End:11}[event.key];
      if(target===undefined)return;
      event.preventDefault();
      const to=Math.max(0,Math.min(11,target));
      select(to,true);
      buttons[to].button.focus({preventScroll:true});
    });
    track.append(button);
    return {button,time,symbol,prob,temp,dot};
  }
  function hourly(series,now){
    displayTime=now;
    const rows=series.filter(h=>Number.isFinite(h.tempC));
    rail.hidden=toggle.hidden=!rows.length;
    if(!rows.length){
      byId('focus').textContent='시간별 예보를 불러오지 못했어요.';
      byId('hourly-info').textContent='';
      byId('numbers').hidden=true;
      toggle.setAttribute('aria-expanded','false');
      updateArrows();
      return;
    }
    // A single scale and a single source for the full curve. Break it at missing hours.
    const anchored=rows.every(h=>Number.isFinite(h.sensorC));
    data=series.map(h=>({...h,display:anchored?h.sensorC:h.tempC,description:hourlySky(h),
      pop:h.values.find(v=>v.name==='기상청')?.pop}));
    const temps=data.map(h=>h.display).filter(Number.isFinite);
    const lo=Math.min(...temps),hi=Math.max(...temps),mid=(lo+hi)/2;
    const scale=50/Math.max(hi-lo,3);
    let path='',joined=false;
    for(const [i,h] of data.entries()){
      const col=buttons[i]??(buttons[i]=column(i));
      const finite=Number.isFinite(h.display);
      const height=finite?32+(h.display-mid)*scale:32;
      const hour=shortTime(h.hour);
      col.time.textContent=h.hour.endsWith('T00')?'내일 0시':hour;
      col.symbol.replaceChildren(WSIcons.make(h.description.icon));
      col.symbol.title=h.description.label;
      col.prob.textContent=fmt(h.pop,'%');
      col.temp.textContent=finite?Number(h.display.toFixed(0))+'°':'—';
      col.dot.hidden=!finite;
      col.button.style.setProperty('--alt',height+'px');
      col.button.setAttribute('aria-label',hourLabel(h.hour,now)+' '+h.description.label+
        (finite?', '+h.display+'도':', 기온 정보 없음')+(Number.isFinite(h.pop)?', 강수확률 '+h.pop+'%':', 강수확률 정보 없음'));
      if(finite)path+=(joined?' L':' M')+(i*100+50)+' '+(64-height).toFixed(2);
      joined=finite;
    }
    stroke.setAttribute('d',path.trim());
    const keep=chosenHour?data.findIndex(h=>h.hour===chosenHour):-1;
    if(keep<0)chosenHour=null;
    const focused=track.contains(document.activeElement);
    select(keep<0?0:keep);
    if(focused)buttons[active].button.focus({preventScroll:true});
    byId('hourly-info').textContent=(anchored?'실외 센서 기준 기온':'기관별 기온 중간값')+' · 기상청 강수확률';
    resize();
  }
  return {current,hourly,sky,condition};
})();

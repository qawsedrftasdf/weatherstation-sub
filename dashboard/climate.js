// Shared by the Vercel cache and the browser fallback. Dates are Korean calendar dates.
const Climate = (() => {
  const models = ['ecmwf_ifs025','gfs_seamless','icon_seamless'];
  const coords = {latitude:37.26, longitude:127.03, timezone:'Asia/Seoul'};
  const stamp = (ms=Date.now()) => new Date(ms+32400000).toISOString().slice(0,13);
  // The database defines the settling period. Also check the reading's time:
  // a fresh indoor sample can still be the latest row just after a move.
  function stationState(placement, reading, now = Date.now()) {
    if (placement?.mode === 'indoor') return 'indoor';
    const from = Date.parse(placement?.usable_from);
    if (placement?.mode !== 'outdoor' || !Number.isFinite(from)) return 'unknown';
    if (now < from) return 'settling';
    const at = Date.parse(reading?.received_at);
    if (!Number.isFinite(at) || at > now + 2000 || now - at > 180000) return 'stale';
    return at < from ? 'settling' : 'outdoor';
  }
  const avg = xs => xs.length ? +(xs.reduce((a,b)=>a+b,0)/xs.length).toFixed(1) : null;
  async function get(host,args) {
    const r=await fetch('https://'+host+'.open-meteo.com/v1/'+(host==='api'?'forecast':'archive')+'?'+new URLSearchParams({...coords,...args}),{signal:AbortSignal.timeout(16000)});
    if(!r.ok) throw Error('weather unavailable');
    return r.json();
  }
  function stats(d,day) {
    const year=+day.slice(0,4), month=day.slice(5,7);
    return [5,10].map(span=>{
      const lows=[], highs=[], rain=[], dates=new Set();
      d.time.forEach((date,i)=>{
        if(+date.slice(0,4)<year-span || +date.slice(0,4)>=year || date.slice(5,7)!==month || dates.has(date))return;
        dates.add(date);
        const a=d.temperature_2m_min[i], b=d.temperature_2m_max[i], c=d.precipitation_sum[i];
        if(Number.isFinite(a)&&Number.isFinite(b)&&a<=b){lows.push(a);highs.push(b)}
        if(Number.isFinite(c)&&c>=0)rain.push(c);
      });
      return {start:year-span,end:year-1,month,days:lows.length,meanLowC:avg(lows),meanHighC:avg(highs),precipSamples:rain.length,daysAtLeast1mm:rain.filter(v=>v>=1).length};
    });
  }
  async function load(kind) {
    const hour=stamp(), day=hour.slice(0,10),year=+day.slice(0,4);
    if(kind==='history'){
      const month=day.slice(5,7);
      const end=new Date(Date.UTC(year-1,+month,0)).toISOString().slice(0,10);
      const {daily}=await get('archive-api',{start_date:(year-10)+'-'+month+'-01',end_date:end,models:'era5',daily:'temperature_2m_min,temperature_2m_max,precipitation_sum'});
      const history=stats(daily,day);
      if(!history[1].days&&!history[1].precipSamples)throw Error('empty archive');
      return {history,period:day.slice(0,7)};
    }
    const {hourly:h}=await get('api',{models:models.join(','),hourly:'temperature_2m,relative_humidity_2m,precipitation,wind_speed_10m,weather_code',wind_speed_unit:'ms',forecast_days:2});
    const i=h.time.indexOf(hour+':00');
    if(i<0)throw Error('wrong forecast date');
    const rows=models.map(model=>{
      const at=(field,j=i)=>h[field+'_'+model]?.[j]??null;
      const rain=Array.from({length:6},(_,n)=>at('precipitation',i+n+1));
      const hours=h.time.slice(i,i+13).map((time,j)=>({hour:time.slice(0,13),tempC:at('temperature_2m',i+j),
        humidityPct:at('relative_humidity_2m',i+j),windMS:at('wind_speed_10m',i+j),
        rain:at('precipitation',i+j),code:at('weather_code',i+j)}));
      // The briefing compares earlier outdoor samples with their own hour.
      const recent=h.time.slice(Math.max(0,i-6),i).map((time,j)=>({
        hour:time.slice(0,13),tempC:at('temperature_2m',Math.max(0,i-6)+j)
      }));
      return {model,...hours[0],hours,recent,next6hMM:rain.every(Number.isFinite)?+rain.reduce((a,b)=>a+b,0).toFixed(2):null};
    }).filter(r=>Number.isFinite(r.tempC));
    if(!rows.length)throw Error('empty forecasts');
    return {hour,rows};
  }
  function median(values){
    const sorted=values.filter(Number.isFinite).sort((a,b)=>a-b),n=sorted.length;
    return n?(sorted[(n-1)>>1]+sorted[n>>1])/2:null;
  }
  // Existing provisional bright-sun and temperature-gap limits. This is a
  // quality flag, not a temperature correction or a UV measurement.
  const strongLightLux=20000, heatGapC=8;
  function solarHeating(reading,obs,forecast){
    const at=Date.parse(reading?.received_at??reading?.bucket_start);
    if(!Number.isFinite(at)||!Number.isFinite(reading?.lux)||reading.lux<strongLightLux||
       !Number.isFinite(reading.temperature_c))return false;
    const h=stamp(at),next=stamp(at+3600000);
    const refs=[];
    if(obs?.state==='ready'&&Number.isFinite(obs.tempC)&&[h,stamp(at-3600000)].includes(obs.hour)){
      refs.push(obs.tempC);
    }
    const fraction=(at-Date.parse(h+':00:00+09:00'))/3600000;
    const estimates=[];
    for(const name of models){
      const row=forecast?.rows?.find(r=>r.model===name);
      const lookup=hour=>row?.hours?.find(r=>r.hour===hour)?.tempC
        ??row?.recent?.find(r=>r.hour===hour)?.tempC
        ??(forecast?.hour===hour?row?.tempC:null);
      const a=lookup(h),b=lookup(next);
      if(Number.isFinite(a))estimates.push(Number.isFinite(b)?a+(b-a)*fraction:a);
    }
    if(estimates.length>=2)refs.push(median(estimates));
    // If both references are available, the sensor must exceed both.
    return refs.length>0&&reading.temperature_c-Math.max(...refs)>=heatGapC;
  }
  // Compare like-for-like forecasts. Anchor each model's change at the actual
  // observation minute, not the top of the hour. No learned correction or weights.
  function hourly(forecast,sources,sensor,now=Date.now()){
    const base=stamp(now),start=Date.parse(base+':00:00+09:00');
    const at=Date.parse(sensor?.received_at);
    const anchor=Number.isFinite(sensor?.temperature_c)&&at>=start&&at<=now+2000&&now-at<=180000;
    const fraction=(at-start)/3600000;
    const series=[['기상청',sources?.local],['유럽 IFS',forecast?.rows?.find(r=>r.model===models[0])?.hours],
      ['미국 GFS',forecast?.rows?.find(r=>r.model===models[1])?.hours],
      ['독일 ICON',forecast?.rows?.find(r=>r.model===models[2])?.hours],['노르웨이 Yr',sources?.met]];
    const round=v=>Number.isFinite(v)?+v.toFixed(1):null;
    return Array.from({length:12},(_,i)=>{
      const hour=stamp(start+(i+1)*3600000),changes=[],values=[];
      for(const [name,rows] of series){
        const get=h=>rows?.find(row=>row.hour===h);
        const target=get(hour);
        if(!Number.isFinite(target?.tempC))continue;
        values.push({...target,name});
        const a=get(base)?.tempC,b=get(stamp(start+3600000))?.tempC;
        if(anchor&&Number.isFinite(a)&&Number.isFinite(b))changes.push(target.tempC-(a+(b-a)*fraction));
      }
      const temps=values.map(v=>v.tempC),rain=values.filter(v=>typeof v.wet==='boolean'||Number.isFinite(v.rain));
      return {hour,values,tempC:round(median(temps)),low:temps.length?Math.min(...temps):null,
        high:temps.length?Math.max(...temps):null,
        sensorC:changes.length>=2?round(sensor.temperature_c+median(changes)):null,
        humidity:round(median(values.map(v=>v.humidityPct))),wind:round(median(values.map(v=>v.windMS))),
        wet:rain.filter(v=>v.wet??v.rain>0).length,rainCount:rain.length};
    });
  }
  return {stamp,load,stats,stationState,hourly,solarHeating,strongLightLux,heatGapC};
})();
if(typeof module!=='undefined') module.exports=Climate;

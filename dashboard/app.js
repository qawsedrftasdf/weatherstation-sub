// The current tiles show device diagnostics. Graphs and tables show settled
// outdoor samples only. No build step, no libraries.
(() => {
  'use strict';

  const cfg = window.WS_CONFIG || {};
  const REFRESH_MS = 60 * 1000;
  const STALE_MS = 3 * 60 * 1000;
  // demo-01, 2026-12-26. Observations only, not a rainfall calibration.
  const PLATE = { dry: 4095, wetLow: 1758, wetHigh: 2894 };
  function plateState(raw) {
    if (!Number.isInteger(raw) || raw < 0 || raw > PLATE.dry) return ['unknown', '값 없음'];
    if (raw === 0) return ['check', '연결 확인'];
    if (raw === PLATE.dry) return ['dry', '건조'];
    if (raw >= PLATE.wetLow && raw <= PLATE.wetHigh) return ['wet', '젖음 추정'];
    return ['unknown', '판정 보류'];
  }
  const MANUAL_COOLDOWN_MS = 5 * 1000;   // refresh button: at most one manual load per 5 s
  const RANGES = { 6: { key: '6h', label: '6시간' }, 24: { key: '24h', label: '24시간' }, 168: { key: '7d', label: '7일' } };

  // One chart per measure, one y-axis each. minSpan keeps tiny noise from
  // filling the whole chart and looking like a big swing.
  const METRICS = [
    { key: 'temperature_c', title: '온도', unit: '°C', digits: 1, minSpan: 2 },
    { key: 'humidity_pct', title: '습도', unit: '%', digits: 1, minSpan: 5, clamp: [0, 100] },
    { key: 'pressure_hpa', title: '기압', unit: 'hPa', digits: 1, minSpan: 2 },
    { key: 'lux', title: '조도', unit: 'lux', digits: 0, minSpan: 50, clamp: [0, Infinity] },
    { key: 'uv_mv', title: 'UV 표시 전압', unit: 'mV', digits: 0, minSpan: 50, clamp: [0, Infinity],
      note: '기기가 표시한 전압의 구간별 평균' },
    { key: 'rain_raw_min', title: '빗물센서 원시값', unit: '', digits: 0, domain: [0, 4095], agg: '최솟값',
      note: '구간별 최솟값 · 파란 띠는 젖은 감지판에서 관측한 범위' },
  ];

  const TILES = [
    { key: 'humidity_pct', label: '습도', unit: '%', digits: 1 },
    { key: 'pressure_hpa', label: '기압', unit: 'hPa', digits: 1 },
    { key: 'lux', label: '조도', unit: 'lux', digits: 0 },
    { key: 'uv_mv', label: 'UV 표시 전압', unit: 'mV', digits: 0 },
    { key: 'uv_raw', label: 'UV 원시값', unit: '', digits: 0,
      hint: () => '최근 32번 읽은 값의 평균' },
    { key: 'rain_raw', label: '빗물 감지판', unit: '', digits: 0, tag: '실험 기준' },
  ];

  const state = { hours: 24, latest: null, placement: null, series: [], range: null, error: null, seq: 0, everLoaded: false, checkedAt: null };

  // ---------- helpers ----------
  const $ = (sel) => document.querySelector(sel);
  const pad2 = (n) => String(n).padStart(2, '0');
  const koreanDate = d => new Date(d.getTime()+9*3600000);
  const hm = d => koreanDate(d).toISOString().slice(11,16);
  const hms = d => hm(d)+':'+pad2(d.getUTCSeconds());
  const md = d => (koreanDate(d).getUTCMonth()+1)+'/'+koreanDate(d).getUTCDate();
  // PostgREST sends microseconds; trim to milliseconds so every browser parses it.
  const parseTs = (s) => Date.parse(String(s).replace(/(\.\d{3})\d+/, '$1'));

  function fmtNum(v, digits) {
    if (v == null) return '–';
    const n = Number(v);
    if (!Number.isFinite(n)) return '–';
    return n.toLocaleString('ko-KR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function rel(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return '방금';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}분 전`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h}시간 전`;
    return `${Math.floor(h / 24)}일 전`;
  }

  function dur(sec) {
    if (sec == null) return '–';
    const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
    if (d) return `${d}일 ${h}시간`;
    if (h) return `${h}시간 ${m}분`;
    return `${m}분`;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  const SVGNS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, text) {
    const e = document.createElementNS(SVGNS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }

  // Clean y ticks (1/2/5 x 10^n steps).
  function niceTicks(min, max, count) {
    const raw = (max - min) / count;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const f = raw / mag;
    const step = (f >= 7.5 ? 10 : f >= 3.5 ? 5 : f >= 1.5 ? 2 : 1) * mag;
    const lo = Math.floor(min / step) * step;
    const hi = Math.ceil(max / step) * step;
    const ticks = [];
    for (let v = lo; v <= hi + step * 1e-6; v += step) ticks.push(Number(v.toFixed(10)));
    return { lo, hi, step, ticks };
  }

  function yScaleFor(metric, values) {
    if (metric.domain) {
      const [lo, hi] = metric.domain;
      const t = niceTicks(lo, hi, 4);
      return { lo, hi, step: t.step, ticks: t.ticks.filter((v) => v >= lo && v <= hi) };
    }
    let min = values.length ? Math.min(...values) : 0;
    let max = values.length ? Math.max(...values) : 1;
    if (max - min < metric.minSpan) {
      const mid = (min + max) / 2;
      min = mid - metric.minSpan / 2;
      max = mid + metric.minSpan / 2;
    }
    if (metric.clamp) {
      if (min < metric.clamp[0]) { max += metric.clamp[0] - min; min = metric.clamp[0]; }
      if (max > metric.clamp[1]) { min -= max - metric.clamp[1]; max = metric.clamp[1]; }
    }
    const t = niceTicks(min, max, 4);
    let { lo, hi } = t;
    if (metric.clamp) { lo = Math.max(lo, metric.clamp[0]); hi = Math.min(hi, metric.clamp[1]); }
    return { lo, hi, step: t.step, ticks: t.ticks.filter((v) => v >= lo - 1e-9 && v <= hi + 1e-9) };
  }

  // Time ticks aligned to the local clock (midnight, whole hours).
  function timeTicks(t0, t1, maxTicks) {
    const MIN = 60 * 1000;
    const steps = [10, 15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880, 4320].map((m) => m * MIN);
    const span = t1 - t0;
    const step = steps.find((s) => span / s <= maxTicks) || steps[steps.length - 1];
    const off = -9 * 60 * MIN;
    const ticks = [];
    for (let t = Math.ceil((t0 - off) / step) * step + off; t <= t1; t += step) ticks.push(t);
    return { ticks, step };
  }

  function timeLabel(t, step, hours) {
    const d = new Date(t);
    if (step >= 24 * 3600 * 1000) return md(d);
    if (hours > 24 && hm(d) === '00:00') return md(d);
    return hm(d);
  }

  // ---------- data ----------
  async function rpc(name, params) {
    const url = new URL(`${cfg.supabaseUrl}/rest/v1/rpc/${name}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const res = await fetch(url, {
      headers: { apikey: cfg.publishableKey, Accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const date = Date.parse(res.headers.get('date'));
    return { rows: await res.json(), date };
  }

  async function load({ manual = false } = {}) {
    const seq = ++state.seq;
    const showRecords = !$('#measurements-panel').hidden;
    const hours = state.hours;
    document.body.classList.add('is-loading');
    refreshBusy();
    try {
      const [{ rows: latest, date }, { rows: series }, placement] = await Promise.all([
        rpc('dashboard_latest', { p_device_id: cfg.deviceId }),
        showRecords ? rpc('dashboard_outdoor_series', { p_hours: hours }) : {rows:null},
        rpc('dashboard_placement', {}).catch(() => null),
      ]);
      if (seq !== state.seq) return;
      const end = Number.isFinite(date) ? date : Date.now();
      state.clockOffset = end - Date.now();
      state.latest = Array.isArray(latest) && latest.length ? latest[0] : null;
      state.placement = placement?.rows ?? null;
      if (showRecords) {
        state.series = Array.isArray(series) ? series : [];
        state.range = { start: end - hours * 3600 * 1000, end, hours };
      }
      state.error = null;
      state.everLoaded = true;
      state.checkedAt = Date.now();
    } catch (e) {
      if (seq !== state.seq) return;
      state.error = e;
    } finally {
      if (seq === state.seq) {
        document.body.classList.remove('is-loading');
        renderAll();
        refreshDone(manual && !state.error);
        scheduleNext();
      }
    }
  }

  // ---------- refresh button + auto refresh ----------
  // "방금 / N분 전" is the age of the last reading, not of the last check, so a
  // manual refresh with no new reading would look like nothing happened. The button
  // therefore spins while loading and briefly shows "확인함" when done.
  let cooldownUntil = 0;
  let btnTimer = 0;
  let nextTimer = 0;

  function setRefreshLabel(icon, text) {
    const b = $('#refresh');
    b.querySelector('.refresh-icon').replaceChildren(WSIcons.make(icon));
    b.querySelector('.refresh-text').textContent = text;
  }

  function refreshBusy() {
    const b = $('#refresh');
    clearTimeout(btnTimer);
    setRefreshLabel('refresh', '새로고침');
    b.disabled = true;
    b.setAttribute('aria-busy', 'true');
  }

  function refreshDone(showDone) {
    const b = $('#refresh');
    b.removeAttribute('aria-busy');
    if (state.checkedAt) b.title = `마지막 확인 ${hms(new Date(state.checkedAt))}`;
    if (showDone) setRefreshLabel('check', '확인함');
    const wait = Math.max(showDone ? 1500 : 0, cooldownUntil - Date.now());
    clearTimeout(btnTimer);
    btnTimer = setTimeout(() => { setRefreshLabel('refresh', '새로고침'); b.disabled = false; }, wait);
  }

  // Next automatic load comes 60 s after the last load of any kind (manual included);
  // a hidden tab just waits.
  function scheduleNext() {
    clearTimeout(nextTimer);
    nextTimer = setTimeout(() => { if (document.hidden) scheduleNext(); else load(); }, REFRESH_MS);
  }

  // ---------- render ----------
  function renderAll() {
    renderRangeButtons();
    renderBanner();
    renderStatus();
    renderNow();
    renderCharts();
    renderTable();
  }

  function renderRangeButtons() {
    for (const b of document.querySelectorAll('.seg button')) {
      b.setAttribute('aria-checked', String(Number(b.dataset.hours) === state.hours));
    }
  }

  function renderBanner() {
    const box = $('#banner');
    if (!state.error) { box.hidden = true; return; }
    const msg = state.everLoaded
      ? '새 데이터를 불러오지 못했어요. 마지막으로 받은 화면을 보여주는 중이고, 1분 뒤 다시 시도해요.'
      : '데이터를 불러오지 못했어요. Supabase 프로젝트가 일시정지됐거나 인터넷 연결 문제일 수 있어요. 1분 뒤 다시 시도해요.';
    box.replaceChildren(el('span', 'icon', '✕'), document.createTextNode(`${msg} (${state.error.message})`));
    box.hidden = false;
  }

  function readingAge() {
    return Date.now() + (state.clockOffset || 0) - parseTs(state.latest.received_at);
  }

  function renderPlate() {
    const tile = $('.tile[data-key="rain_raw"]');
    const r = state.latest;
    const [kind, label] = plateState(r?.rain_raw);
    const age = r ? readingAge() : NaN;
    const old = state.error || !Number.isFinite(age) || Math.abs(age) > STALE_MS;
    tile.dataset.state = old ? 'unknown' : kind;
    tile.querySelector('.value').textContent = !r ? (state.everLoaded || state.error ? '값 없음' : '–')
      : old ? '확인 불가' : label;
    tile.querySelector('.hint').textContent = r
      ? (old ? '마지막 기록 · ' + label + ' · ' : '원시값 ') + fmtNum(r.rain_raw, 0)
      : '';
  }

  function renderStatus() {
    const now = Date.now() + (state.clockOffset || 0);
    const mode = Climate.stationState(state.placement, state.error ? null : state.latest, now);
    window.updateStationContext(mode, state.latest, now);
    window.weatherUpdate?.(mode === 'outdoor' ? state.latest : null);
    if (!$('#measurements-panel').hidden) renderUV(mode,now);
    renderPlate();
    const box = $('#status');
    let cls = 'is-warning', icon = '▲', text;
    if (!state.everLoaded) {
      if (!state.error) { box.className = 'status'; box.textContent = '불러오는 중…'; return; }
      cls = 'is-critical'; icon = '✕'; text = '연결 안 됨';
    } else if (!state.latest) {
      text = '아직 받은 데이터 없음';
    } else {
      const age = readingAge();
      if (state.error) { cls = 'is-critical'; icon = '✕'; text = '갱신 실패'; }
      else if (!Number.isFinite(age) || age < -STALE_MS) { text = '수신 시각 확인 필요'; }
      else if (age <= STALE_MS) { cls = 'is-good'; icon = '●'; text = `정상 수신 · ${rel(age)}`; }
      else { text = '수신 끊김 · ' + rel(age); }
    }
    box.className = `status ${cls}`;
    const [label,age] = text.split(' · ');
    const message = el('span', null, label);
    if(age)message.append(el('span', 'age', ' · ' + age));
    box.replaceChildren(el('span', 'icon', icon), message);
    const wifi = $('#wifi-pill');
    if (wifi) {
      const hasRssi = Number.isFinite(state.latest?.rssi_dbm);
      wifi.textContent = hasRssi ? `Wi-Fi ${fmtNum(state.latest.rssi_dbm, 0)} dBm` : 'Wi-Fi –';
      wifi.classList.toggle('is-live', Boolean(hasRssi && !state.error && Math.abs(readingAge()) <= STALE_MS));
    }
  }

  let uvReference=null,uvLoading=false,uvLastCheck=0;
  function renderUV(mode,now) {
    const status=StationUV.readingState(state.latest,cfg.deviceId,mode);
    const labels={test:'실험 기록',floor:'측정 하한 부근',high:'측정 상한 부근',
      inactive:'실외 측정 대기',stale:'마지막 수신값',unmatched:'측정 범위 미확인'};
    $('.tile[data-key="uv_mv"] .hint').textContent=labels[status]||'';
    const hour=Climate.stamp(now);
    const data=uvReference?.hour===hour?uvReference:null;
    const block=data?.forecast;
    const h=Number(hour.slice(11))+'시';
    $('#uv-hour').textContent=h+' 기준';
    $('#uv-kma-label').textContent=Number.isFinite(data?.analysis)?'기상청 · 위성 분석'
      :block?'기상청 · '+block.start+'~'+block.end+'시 최고 예보':'기상청';
    $('#uv-kma').textContent=data?.analysis??block?.value??'—';
    $('#uv-model-label').textContent='Open-Meteo · '+h+' 예보';
    $('#uv-model').textContent=data?.model??'—';
    if(uvLoading||now-uvLastCheck<(data?300000:60000))return;
    uvLoading=true;uvLastCheck=now;
    fetch('/api/weather?kind=uv',{signal:AbortSignal.timeout(9000)})
      .then(r=>r.ok?r.json():null)
      .then(r=>{uvReference=r;})
      .catch(()=>{uvReference=null;})
      .finally(()=>{
        uvLoading=false;
        if(!$('#measurements-panel').hidden)renderStatus();
      });
  }

  function buildTiles() {
    const dl = $('#tiles');
    for (const t of TILES) {
      const wrap = el('div', 'tile');
      wrap.dataset.key = t.key;
      const dt = el('dt', null, t.label);
      const symbols = {humidity_pct:'drop',pressure_hpa:'pressure',lux:'sun',uv_mv:'bolt',uv_raw:'activity',rain_raw:'rainfall'};
      dt.prepend(WSIcons.make(symbols[t.key]));
      if (t.tag) dt.append(el('span', 'tag', t.tag));
      const dd = el('dd');
      dd.append(el('span', 'value', '–'));
      if (t.unit) dd.append(el('span', 'unit', t.unit));
      if (t.hint || t.key === 'rain_raw' || t.key === 'uv_mv') dd.append(el('p', 'hint', ''));
      if (t.key === 'rain_raw') dd.setAttribute('aria-live', 'polite');
      wrap.append(dt, dd);
      dl.append(wrap);
    }
  }

  function renderNow() {
    const r = state.latest;
    $('#hero-temp').textContent = r ? fmtNum(r.temperature_c, 1) : '–';
    if (r) {
      const d = new Date(parseTs(r.received_at));
      $('#hero-sub').textContent = `마지막 수신 ${md(d)} ${hms(d)}`;
      $('#device-meta').textContent = `펌웨어 ${r.fw || '–'} · 기기 가동 ${dur(r.uptime_s)}`;
    } else {
      $('#hero-sub').textContent = '';
      $('#device-meta').textContent = state.everLoaded ? '아직 받은 데이터가 없어요' : '불러오는 중…';
    }
    for (const t of TILES) {
      if (t.key === 'rain_raw') continue;
      const tile = document.querySelector(`.tile[data-key="${t.key}"]`);
      tile.querySelector('.value').textContent = r ? fmtNum(r[t.key], t.digits) : '–';
      if (t.hint) tile.querySelector('.hint').textContent = r ? t.hint(r) : '';
    }
    $('#device-name').textContent = cfg.deviceId || '';
  }

  function buildCharts() {
    const host = $('#charts');
    for (const m of METRICS) {
      const fig = el('figure', 'chart');
      fig.dataset.key = m.key;
      const cap = el('figcaption');
      cap.append(el('span', 'c-title', m.title));
      if (m.unit) cap.append(el('span', 'c-unit', m.unit));
      if (m.note) cap.append(el('span', 'c-note', m.note));
      const plot = el('div', 'plot');
      plot.tabIndex = 0;
      plot.setAttribute('role', 'group');
      const tip = el('div', 'tooltip');
      tip.hidden = true;
      plot.append(tip);
      fig.append(cap, plot);
      host.append(fig);

      // Keyboard gives the same readout as hover. (A tap also focuses the plot;
      // only keyboard focus jumps to the last point, so a tap keeps its own point.)
      plot.addEventListener('focus', () => {
        if (plot._chart && plot.matches(':focus-visible')) plot._chart.showIndex(plot._chart.lastIndex());
      });
      plot.addEventListener('blur', () => plot._chart && plot._chart.hide());
      plot.addEventListener('keydown', (e) => {
        const c = plot._chart;
        if (!c || !c.count()) return;
        const keys = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
        if (!(e.key in keys)) { if (e.key === 'Escape') c.hide(); return; }
        e.preventDefault();
        const step = keys[e.key];
        const i = step === -Infinity ? 0 : step === Infinity ? c.count() - 1
          : Math.min(c.count() - 1, Math.max(0, (c.current ?? c.lastIndex()) + step));
        c.showIndex(i);
      });
    }
  }

  function renderCharts() {
    if (!state.range || $('#measurements-panel').hidden) return;
    for (const fig of document.querySelectorAll('.chart')) {
      drawChart(fig, METRICS.find((m) => m.key === fig.dataset.key));
    }
  }

  function drawChart(fig, metric) {
    const plot = fig.querySelector('.plot');
    const tip = plot.querySelector('.tooltip');
    const W = Math.max(260, Math.floor(plot.clientWidth || 600));
    const H = 190;
    const M = { top: 10, right: 12, bottom: 24, left: 52 };
    const iw = W - M.left - M.right;
    const ih = H - M.top - M.bottom;
    const { start: t0, end: t1, hours } = state.range;

    const pts = [];
    for (const r of state.series) {
      const raw = r[metric.key];
      if (raw == null) continue;
      const v = Number(raw);
      if (!Number.isFinite(v)) continue;
      const w = (Number(r.bucket_seconds) || 60) * 1000;
      const start = parseTs(r.bucket_start);
      pts.push({ start, w, t: start + w / 2, v, n: r.n });
    }

    const ys = yScaleFor(metric, pts.map((p) => p.v));
    const x = (t) => M.left + ((t - t0) / (t1 - t0)) * iw;
    const y = (v) => M.top + (1 - (v - ys.lo) / (ys.hi - ys.lo)) * ih;
    const yDigits = Math.max(0, -Math.floor(Math.log10(ys.step) + 1e-9));

    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, 'aria-hidden': 'true' });
    const clipId = `clip-${metric.key}`;
    const defs = svg('defs', {});
    const clip = svg('clipPath', { id: clipId });
    clip.append(svg('rect', { x: M.left, y: M.top - 6, width: iw, height: ih + 12 }));
    defs.append(clip);
    root.append(defs);
    const rain = metric.key === 'rain_raw_min';
    if (rain && pts.length) {
      root.append(svg('rect', { class: 'wet-band', x: M.left, y: y(PLATE.wetHigh),
        width: iw, height: y(PLATE.wetLow) - y(PLATE.wetHigh) }));
    }

    // Grid + y ticks
    for (const v of ys.ticks) {
      const yy = Math.round(y(v)) + 0.5;
      root.append(svg('line', { class: 'grid', x1: M.left, x2: M.left + iw, y1: yy, y2: yy }));
      root.append(svg('text', { class: 'tick', x: M.left - 8, y: yy, 'text-anchor': 'end', dy: '0.32em' },
        fmtNum(v, yDigits)));
    }
    // Baseline + x ticks
    const by = M.top + ih + 0.5;
    root.append(svg('line', { class: 'axis', x1: M.left, x2: M.left + iw, y1: by, y2: by }));
    const tt = timeTicks(t0, t1, Math.max(2, Math.floor(iw / 64)));
    for (const t of tt.ticks) {
      const xx = x(t);
      if (xx < M.left + 12 || xx > M.left + iw - 12) continue;
      root.append(svg('text', { class: 'tick', x: xx, y: H - 6, 'text-anchor': 'middle' }, timeLabel(t, tt.step, hours)));
    }

    // Line, broken wherever buckets are missing
    const segs = [];
    let cur = [];
    pts.forEach((p, i) => {
      const prev = pts[i - 1];
      if (prev && p.start > prev.start + prev.w + 1000) { segs.push(cur); cur = []; }
      cur.push(p);
    });
    if (cur.length) segs.push(cur);

    const g = svg('g', { 'clip-path': `url(#${clipId})` });
    for (const s of segs) {
      if (s.length === 1) {
        g.append(svg('circle', { class: 'dot', cx: x(s[0].t), cy: y(s[0].v), r: 4 }));
      } else {
        const d = s.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
        g.append(svg('path', { class: 'line', d }));
      }
    }
    if (pts.length) {
      const last = pts[pts.length - 1];
      g.append(svg('circle', { class: 'dot', cx: x(last.t), cy: y(last.v), r: 4 }));
    }
    root.append(g);

    if (!pts.length) {
      root.append(svg('text', { class: 'empty', x: M.left + iw / 2, y: M.top + ih / 2, 'text-anchor': 'middle' },
        '이 기간에 실외 기록이 없어요'));
    }

    // Hover layer: crosshair snaps to the nearest bucket
    const cross = svg('line', { class: 'cross', y1: M.top, y2: M.top + ih, visibility: 'hidden' });
    const focusDot = svg('circle', { class: 'dot', r: 4.5, visibility: 'hidden' });
    const hit = svg('rect', { class: 'hit', x: M.left, y: 0, width: iw, height: M.top + ih });
    root.append(cross, focusDot, hit);

    const old = plot.querySelector('svg');
    if (old) old.replaceWith(root); else plot.prepend(root);

    const rangeLabel = RANGES[hours] ? RANGES[hours].label : `${hours}시간`;
    if (pts.length) {
      const vals = pts.map((p) => p.v);
      const unit = metric.unit ? ` ${metric.unit}` : '';
      plot.setAttribute('aria-label',
        `${metric.title} ${rangeLabel} 추이. 최저 ${fmtNum(Math.min(...vals), metric.digits)}${unit}, ` +
        `최고 ${fmtNum(Math.max(...vals), metric.digits)}${unit}, 마지막 ${fmtNum(vals[vals.length - 1], metric.digits)}${unit}. ` +
        '좌우 화살표 키로 구간별 값을 볼 수 있어요.');
    } else {
      plot.setAttribute('aria-label', `${metric.title} ${rangeLabel}: 받은 데이터 없음`);
    }

    const chart = {
      current: null,
      count: () => pts.length,
      lastIndex: () => pts.length - 1,
      showIndex(i) {
        if (i < 0 || i >= pts.length) return;
        this.current = i;
        const p = pts[i];
        const px = x(p.t), py = y(p.v);
        cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
        focusDot.setAttribute('cx', px); focusDot.setAttribute('cy', py); focusDot.setAttribute('visibility', 'visible');
        const a = new Date(p.start), b = new Date(p.start + p.w);
        const span = `${hours > 24 ? `${md(a)} ` : ''}${hm(a)}–${hm(b)}`;
        tip.replaceChildren(
          el('div', 'tt-value', `${fmtNum(p.v, metric.digits)}${metric.unit ? ` ${metric.unit}` : ''}` +
            (rain ? ' · ' + plateState(p.v)[1] : '')),
          el('div', 'tt-time', `${span} ${metric.agg || '평균'} · ${p.n}회 측정`),
        );
        tip.hidden = false;
        const scale = plot.clientWidth / W || 1;
        const tw = tip.offsetWidth;
        let left = px * scale + 12;
        if (left + tw > plot.clientWidth) left = px * scale - tw - 12;
        tip.style.transform = `translate(${Math.max(0, left)}px, ${Math.max(0, py * scale - 46)}px)`;
      },
      hide() {
        this.current = null;
        cross.setAttribute('visibility', 'hidden');
        focusDot.setAttribute('visibility', 'hidden');
        tip.hidden = true;
      },
    };
    plot._chart = chart;

    const nearest = (t) => {
      let best = 0, bd = Infinity;
      pts.forEach((p, i) => { const d = Math.abs(p.t - t); if (d < bd) { bd = d; best = i; } });
      return best;
    };
    const onPointer = (e) => {
      if (!pts.length) return;
      const rect = root.getBoundingClientRect();
      const sx = ((e.clientX - rect.left) / rect.width) * W;
      chart.showIndex(nearest(t0 + ((sx - M.left) / iw) * (t1 - t0)));
    };
    hit.addEventListener('pointermove', onPointer);
    hit.addEventListener('pointerdown', onPointer);
    // Mouse: hide on leave. Touch: keep the readout until the plot loses focus.
    hit.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') chart.hide(); });
  }

  function renderTable() {
    const table = $('#table');
    const rows = [...state.series].reverse();
    const hours = state.range ? state.range.hours : state.hours;
    const cols = [
      ['구간 시작', null],
      ['측정 수', (r) => fmtNum(r.n, 0)],
      ['온도 °C', (r) => fmtNum(r.temperature_c, 1)],
      ['습도 %', (r) => fmtNum(r.humidity_pct, 1)],
      ['기압 hPa', (r) => fmtNum(r.pressure_hpa, 1)],
      ['조도 lux', (r) => fmtNum(r.lux, 0)],
      ['UV 표시 전압 (mV)', (r) => fmtNum(r.uv_mv, 0)],
      ['빗물(최소)', (r) => fmtNum(r.rain_raw_min, 0)],
      ['감지판(최솟값 기준)', (r) => plateState(r.rain_raw_min)[1]],
      ['Wi-Fi dBm', (r) => fmtNum(r.rssi_dbm, 0)],
    ];
    const thead = el('thead');
    const hr = el('tr');
    for (const [name] of cols) { const th = el('th', null, name); th.scope = 'col'; hr.append(th); }
    thead.append(hr);
    const tbody = el('tbody');
    for (const r of rows) {
      const tr = el('tr');
      const d = new Date(parseTs(r.bucket_start));
      tr.append(el('td', null, `${hours > 24 ? `${md(d)} ` : ''}${hm(d)}`));
      for (const [, f] of cols.slice(1)) tr.append(el('td', null, f(r)));
      tbody.append(tr);
    }
    table.replaceChildren(thead, tbody);
    // First, last and placement-boundary buckets can be shorter than the nominal width.
    const width = Math.ceil(hours * 60 / 300);
    const rangeLabel = RANGES[hours] ? RANGES[hours].label : `${hours}시간`;
    if (!state.everLoaded) { $('#table-note').textContent = '불러오는 중…'; return; }
    $('#table-note').textContent = rows.length
      ? `최근 ${rangeLabel} 실외 기록 · 최대 ${width}분 단위 평균 (빗물은 구간 최솟값) · 최신순 · ${rows.length}개 구간`
      : `최근 ${rangeLabel} 동안 실외 기록이 없어요.`;
  }

  // Tabs preserve range links and move focus without reloading the page.
  function setupTabs() {
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    const url = new URL(location.href);
    function activate(tab,initial=false) {
      const records = tab.id === 'measurements-tab';
      for(const button of tabs) {
        const current = tab === button;
        button.setAttribute('aria-selected',String(current));
        button.tabIndex = current ? 0 : -1;
        document.getElementById(button.getAttribute('aria-controls')).hidden = !current;
      }
      if(initial)return;
      const link = new URL(location.href);
      if(records)link.searchParams.set('tab','measurements');
      else link.searchParams.delete('tab');
      if(records && state.hours!==24) link.searchParams.set('range',RANGES[state.hours].key);
      else link.searchParams.delete('range');
      history.replaceState(null,'',link);
      if(records){
        renderCharts();
        load();
      }
    }
    for (const [i,tab] of tabs.entries()) {
      tab.addEventListener('click',()=>{if(tab.tabIndex!==0)activate(tab)});
      tab.addEventListener('keydown',event=>{
        const to = {ArrowRight:(i+1)%tabs.length,ArrowLeft:(i+tabs.length-1)%tabs.length,
          Home:0,End:tabs.length-1}[event.key];
        if(to===undefined)return;
        event.preventDefault();
        tabs[to].focus();
        if(to!==i)activate(tabs[to]);
      });
    }
    const saved = url.searchParams.get('tab')==='measurements' ||
      Object.values(RANGES).some(r=>r.key===url.searchParams.get('range'));
    activate(tabs[saved?1:0],true);
  }

  // ---------- init ----------
  function init() {
    const q = new URLSearchParams(location.search).get('range');
    for (const [h, r] of Object.entries(RANGES)) if (r.key === q) state.hours = Number(h);

    setupTabs();
    buildTiles();
    buildCharts();
    for (const b of document.querySelectorAll('.seg button')) {
      b.addEventListener('click', () => {
        const h = Number(b.dataset.hours);
        if (h === state.hours) return;
        state.hours = h;
        const url = new URL(location.href);
        url.searchParams.set('range', RANGES[h].key);
        history.replaceState(null, '', url);
        renderRangeButtons();
        load();
      });
    }
    $('#refresh').addEventListener('click', () => {
      if (Date.now() < cooldownUntil) return;
      cooldownUntil = Date.now() + MANUAL_COOLDOWN_MS;
      window.refreshWeather?.();
      load({ manual: true });
    });
    renderAll();

    if (!cfg.supabaseUrl || !cfg.publishableKey) {
      state.error = new Error('config.js 설정이 비어 있어요');
      $('#refresh').disabled = true;
      renderAll();
      return;
    }
    load();
    setInterval(renderStatus, 15 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });

    let raf = 0;
    new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(renderCharts);
    }).observe($('#charts'));
  }

  init();
})();

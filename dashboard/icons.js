// Local SVGs. Only predefined shapes go into the SVG markup.
const WSIcons=(()=>{
  const paths={
    station:'M5 18a4 4 0 1 1 1-7.9 6 6 0 0 1 11.9-.5A4.3 4.3 0 1 1 19 18H5Z M9 5V3m9 3 1.5-1.5',
    weather:'M7 14a5 5 0 1 1 8-5 M10 2v1M2 10h1M4 4l1 1m11 0 1-1 M8 20a3.6 3.6 0 0 1 0-7.2 5.6 5.6 0 0 1 10.7.6A3.3 3.3 0 0 1 19 20Z',
    activity:'M2 12h5l3-8 4 16 3-8h5',
    refresh:'M20 9a8.5 8.5 0 0 0-14-3L3 9m0-6v6h6m-5 6a8.5 8.5 0 0 0 14 3l3-3m0 6v-6h-6',
    check:'m5 12 4 4L19 6',
    drop:'M12 2.5C10 6 5 10.3 5 14.3a7 7 0 0 0 14 0C19 10.3 14 6 12 2.5Z M8.5 14.5a3 3 0 0 0 2.5 3',
    wind:'M3 8h8a2.7 2.7 0 1 0-2.7-2.8M2 12h16a3.2 3.2 0 1 0-3.2-3.2M5 16h8a2.8 2.8 0 1 1-2.8 2.8',
    pressure:'M4 18a9.5 9.5 0 1 1 16 0H4ZM12 14l4-5m-10 4H5m14 0h-1M12 6v1',
    rainfall:'M6 14a4 4 0 0 1 0-8 6 6 0 0 1 11.5 1A3.6 3.6 0 0 1 18 14 M8 16l-1 3m6-3-1.8 5m6-5-1 3',
    sparkles:'M10 4C9 10 8 11 2 12c6 1 7 2 8 8 1-6 2-7 8-8-6-1-7-2-8-8ZM19 2v6m-3-3h6m-3 11v5m-2.5-2.5h5',
    alert:'M10.3 4a2 2 0 0 1 3.4 0L22 18a1.9 1.9 0 0 1-1.7 3H3.7A1.9 1.9 0 0 1 2 18L10.3 4ZM12 9v4m0 3.5v.1',
    external:'M6 18 18 6M7 6h11v11',
    clock:'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM12 6.5V12l4 2',
    left:'m14.5 6-6 6 6 6',right:'m9.5 6 6 6-6 6',down:'m6 9 6 6 6-6',
    layers:'m12 3 10 5-10 5L2 8l10-5Zm-10 9 10 5 10-5M2 16l10 5 10-5',
    radio:'M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM8 8a6 6 0 0 0 0 8m8-8a6 6 0 0 1 0 8M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14',
    thermometer:'M9 14V5a3 3 0 0 1 6 0v9a4.8 4.8 0 1 1-6 0ZM12 9v8m0 1v-.5',
    sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
    bolt:'M14 2 4 14h7l-1 8 10-12h-7l1-8Z',
    unknown:'M3 12h18'
  };
  const sun='<g stroke="#e9a12d" stroke-width="2.7"><path d="M24 3v4m0 34v4M3 24h4m34 0h4M9 9l3 3m24 24 3 3M9 39l3-3m24-24 3-3"/><circle cx="24" cy="24" r="11.7" fill="#ffce58"/></g>';
  const moon='<path d="M21 6a18 18 0 1 0 20 23A17 17 0 0 1 21 6Z" fill="#ffe09a" stroke="#dba346"/><path d="M33 6v10m-5-5h10" stroke="#dba346"/>';
  const cloud='<path d="M12 37a9 9 0 1 1 .2-18 12.5 12.5 0 0 1 24.1 2.4A8 8 0 0 1 36 37Z" fill="var(--cloud)" stroke="var(--cloud-edge)"/>';
  const wetCloud='<g transform="translate(0 -7)">'+cloud+'</g>';
  const rain='<path d="m14 35-2 6m12-6-3 9m13-9-2 6" stroke="#4198e7" stroke-width="3.1"/>';
  const snow='<path d="M12 34v10m-4.4-7.5 8.8 5m0-5-8.8 5M33 34v10m-4.4-7.5 8.8 5m0-5-8.8 5" stroke="#549ee4"/>';
  const partial=body=>'<g transform="translate(14 -1) scale(.7)">'+body+'</g><g transform="translate(0 9) scale(.86)">'+cloud+'</g>';
  const sky={
    clear:sun,night:moon,partly:partial(sun),partlyNight:partial(moon),cloudy:cloud,
    rain:wetCloud+rain,snow:wetCloud+snow,
    mixed:wetCloud+snow+'<path d="m24 35-2 7" stroke="#3a8eda" stroke-width="3"/>',
    storm:wetCloud+'<path d="m25 24-8 12h6l-2 10 10-14h-7l3-8Z" fill="#ffce58" stroke="#da9525"/>',
    fog:wetCloud+'<path d="M6 35h31M12 41h30" stroke="var(--cloud-edge)" stroke-width="3"/>'
  };
  function make(name){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    const isSky=Object.hasOwn(sky,name);
    svg.setAttribute('class',isSky?'sky-symbol':'ui-icon');
    svg.setAttribute('viewBox',isSky?'0 0 48 48':'0 0 24 24');
    svg.setAttribute('fill','none');
    svg.setAttribute('stroke','currentColor');
    svg.setAttribute('stroke-width',isSky?'2.2':'1.8');
    svg.setAttribute('stroke-linecap','round');
    svg.setAttribute('stroke-linejoin','round');
    svg.setAttribute('aria-hidden','true');
    if(isSky)svg.innerHTML=sky[name];
    else{
      const path=document.createElementNS(svg.namespaceURI,'path');
      path.setAttribute('d',paths[name]||paths.unknown);svg.append(path);
    }
    return svg;
  }
  document.querySelectorAll('[data-icon]').forEach(host=>host.replaceChildren(make(host.dataset.icon)));
  return {make};
})();

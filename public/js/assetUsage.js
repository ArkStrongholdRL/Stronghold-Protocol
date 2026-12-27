// Local diagnostics only. A worker miss can still be an HTTP-cache hit.
export const spUsage = (() => {
  let current, last;
  const reset = label => {
    current = {label, requests:0, hits:0, compact:0, art:0, music:0, scene:0, knownWire:0, repeats:0, paid:new Set()};
  };
  reset('lobby');
  globalThis.navigator?.serviceWorker?.addEventListener('message', e => {
    const d = e.data;
    if (d?.type !== 'sp-art-usage' || !['art','scene','music'].includes(d.group)) return;
    current.requests++;
    if (d.hit) current.hits++;
    else current[d.group] += Number(d.size)||0;
    if (d.compact) current.compact++;
  });
  try {
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) {
        if (!(e.transferSize > 0) || !e.name.startsWith(location.origin+'/')) continue;
        current.knownWire += e.transferSize;
        if (!/^\/(assets|media|fonts|build)\//.test(new URL(e.name).pathname)) continue;
        if (current.paid.has(e.name)) current.repeats += e.transferSize;
        if (current.paid.size < 8192) current.paid.add(e.name);
      }
    }).observe({type:'resource',buffered:true});
  } catch {}
  function line(v) {
    const mb = k => (v[k]/1048576).toFixed(2);
    return v.label+' SW hits='+v.hits+'/'+v.requests+' WebP='+v.compact+' SW miss body MiB (art/scene/music)='+
      ['art','scene','music'].map(mb).join('/')+' visible transfer/repeat MiB='+mb('knownWire')+'/'+mb('repeats');
  }
  return {
    change(s,p) {
      if (s.match?.public && !p.match?.public) reset('match');
      if (!s.match?.public && p.match?.public) { last = line(current); reset('lobby'); }
    },
    report() { return [line(current),last].filter(Boolean).join('\n'); }
  };
})();

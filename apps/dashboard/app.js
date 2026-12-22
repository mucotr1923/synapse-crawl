const $ = (id) => document.getElementById(id);
function showError(msg){ const e=$('error'); if(!msg){e.hidden=true;e.textContent='';return;} e.hidden=false; e.textContent=msg; }
async function api(path, opts={}){
  const res = await fetch(path, {headers:{'content-type':'application/json'}, ...opts});
  const text = await res.text();
  let data=null; try{ data=text?JSON.parse(text):null; }catch{ data={raw:text}; }
  if(!res.ok) throw new Error((data&&data.error)||(`HTTP ${res.status}`));
  return data;
}
function esc(s){ return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function checkHealth(){
  try{ const h=await api('/health'); const el=$('health'); el.className='pill ok'; el.textContent=`API online · v${h.version}`; }
  catch(e){ const el=$('health'); el.className='pill bad'; el.textContent='API offline — start with: synapse serve'; }
}
async function refresh(){
  showError('');
  try{
    const [stats, runs, records, jobs] = await Promise.all([api('/stats'), api('/runs?limit=30'), api('/records?limit=50'), api('/jobs')]);
    const cards = $('statsCards'); cards.innerHTML='';
    const add=(label,value)=>{ const d=document.createElement('div'); d.className='stat'; d.innerHTML=`<b>${esc(value)}</b><span>${esc(label)}</span>`; cards.appendChild(d); };
    add('Records', stats.summary?.total ?? 0);
    add('Runs', stats.runs ?? 0);
    for(const [k,v] of Object.entries(stats.summary?.bySchema||{})) add('Schema: '+k, v);
    for(const [k,v] of Object.entries(stats.summary?.byDomain||{})) add('Domain: '+k, v);
    add('Analytics engine', stats.engine||'typescript-fallback');
    $('runsBody').innerHTML = (runs.runs||[]).map(r=>`<tr><td>${esc(r.createdAt)}</td><td>${esc(r.status)}</td><td>${esc(r.url)}</td><td>${esc(JSON.stringify(r.meta||{}))}</td></tr>`).join('') || '<tr><td colspan="4">No runs yet. Extract or crawl a page above.</td></tr>';
    $('recordsBody').innerHTML = (records.records||[]).map(x=>{
      const r=x.record||{};
      const fields=Object.keys(r.data||{}).join(', ');
      return `<tr><td>${esc(r.schema)}</td><td>${esc(r.sourceUrl)}</td><td>${esc(fields)}</td><td><details><summary>view JSON</summary><pre>${esc(JSON.stringify(r,null,2))}</pre></details></td></tr>`;
    }).join('') || '<tr><td colspan="4">No records yet.</td></tr>';
    $('jobs').innerHTML = jobs.queue ? ((jobs.jobs||[]).map(j=>`<div>${esc(j.status)} · ${esc(j.type)} · ${esc(j.url)} · attempts ${esc(j.attempts)}/${esc(j.maxAttempts)}</div>`).join('') || 'Queue is empty.') : 'No queue configured on this server (synapse serve --queue memory|sqlite|redis|rabbitmq|nats).';
  }catch(e){ showError(e.message); }
}
$('extractForm').addEventListener('submit', async (ev)=>{
  ev.preventDefault(); showError('');
  const schemaText=$('extractSchema').value.trim();
  let schema; if(schemaText){ try{ schema=JSON.parse(schemaText); }catch(e){ showError('Schema is not valid JSON: '+e.message); return; } }
  const body={url:$('extractUrl').value.trim(), skill:$('extractSkill').value||undefined, schema, semantic:$('extractSemantic').checked||undefined, ignoreRobots:$('extractIgnoreRobots').checked||undefined};
  try{
    const data=await api('/extract',{method:'POST', body:JSON.stringify(body)});
    const out=$('extractResult'); out.hidden=false; out.textContent=JSON.stringify(data,null,2);
    await refresh();
  }catch(e){ showError(e.message); }
});
$('crawlForm').addEventListener('submit', async (ev)=>{
  ev.preventDefault(); showError('');
  const body={url:$('crawlUrl').value.trim(), maxPages:Number($('crawlMaxPages').value||10), maxDepth:Number($('crawlMaxDepth').value||2), ignoreRobots:$('crawlIgnoreRobots').checked||undefined};
  try{
    const data=await api('/crawl',{method:'POST', body:JSON.stringify(body)});
    const out=$('crawlResult'); out.hidden=false; out.textContent=JSON.stringify(data,null,2);
    await refresh();
  }catch(e){ showError(e.message); }
});
$('jobForm').addEventListener('submit', async (ev)=>{
  ev.preventDefault(); showError('');
  try{ await api('/jobs',{method:'POST', body:JSON.stringify({type:'extract', url:$('jobUrl').value.trim()})}); await refresh(); }
  catch(e){ showError(e.message); }
});
$('refreshBtn').addEventListener('click', ()=>{ refresh(); });
checkHealth(); refresh();

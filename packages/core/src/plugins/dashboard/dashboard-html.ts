export const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Cordis 实验面板</title>
  <style>
    :root { color-scheme:light; font-family:Inter,"Segoe UI","Microsoft YaHei",sans-serif; color:#172033; background:#f3f6fb; }
    * { box-sizing:border-box; }
    body { margin:0; }
    header { display:flex; align-items:center; justify-content:space-between; gap:20px; padding:22px clamp(18px,4vw,56px); color:#fff; background:linear-gradient(115deg,#14243d,#245d7a); }
    h1 { margin:0; font-size:22px; }
    header p { margin:6px 0 0; color:#c7d8e7; font-size:13px; }
    select { max-width:min(520px,50vw); padding:9px 11px; border:1px solid #d5deea; border-radius:6px; background:#fff; color:#172033; }
    main { max-width:1440px; margin:0 auto; padding:24px clamp(14px,3vw,40px) 48px; }
    .statusline { display:flex; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:18px; color:#536179; font-size:13px; }
    .pill { display:inline-flex; align-items:center; gap:6px; padding:5px 10px; border-radius:999px; background:#e6edf5; color:#40516a; font-weight:650; }
    .pill.running { background:#fff1d7; color:#8a5b05; }
    .pill.completed { background:#dcf5e9; color:#17633f; }
    .pill.interrupted { background:#fde8e7; color:#9d312b; }
    .grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:14px; margin-bottom:18px; }
    .card, section { background:#fff; border:1px solid #e2e8f0; border-radius:6px; }
    .card { padding:15px 17px; }
    .label { color:#66758c; font-size:12px; }
    .value { margin-top:7px; font-size:24px; font-weight:700; }
    section { margin-top:16px; overflow:hidden; }
    section h2 { margin:0; padding:16px 18px; border-bottom:1px solid #edf0f5; font-size:16px; }
    .section-head { display:flex; align-items:center; justify-content:space-between; gap:16px; padding-right:18px; }
    .section-head select { max-width:240px; }
    .tuning-filters { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:9px; }
    .tuning-filters label { display:flex; align-items:center; gap:6px; color:#64748b; font-size:12px; }
    .tuning-filters select { min-width:150px; }
    .section-note { margin:0; padding:11px 18px 0; color:#708097; font-size:12px; }
    .chart-wrap { padding:12px 16px 8px; overflow-x:auto; }
    .chart { display:block; width:100%; min-width:620px; height:auto; }
    .legend { display:flex; flex-wrap:wrap; gap:16px; padding:0 18px 14px; color:#536179; font-size:12px; }
    .legend span { display:inline-flex; align-items:center; gap:6px; }
    .swatch { width:12px; height:3px; background:var(--swatch); }
    .swatch.dot { width:9px; height:9px; border-radius:50%; }
    .tablewrap { overflow:auto; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th,td { padding:11px 13px; text-align:left; border-bottom:1px solid #edf0f5; white-space:nowrap; }
    th { color:#64748b; font-size:11px; font-weight:650; }
    tbody tr:last-child td { border-bottom:0; }
    .pr-button { padding:0; border:0; background:none; color:#176b8d; text-align:left; cursor:pointer; font:inherit; }
    .pr-button:hover { text-decoration:underline; }
    .error { color:#a33b32; }
    .muted { color:#8290a4; }
    #findings { display:grid; gap:10px; padding:14px 18px 18px; }
    .finding { padding:13px 14px; border:1px solid #e6ebf2; border-left:4px solid #7093b5; border-radius:6px; }
    .finding.critical,.finding.error { border-left-color:#c74d4d; }
    .finding.warning { border-left-color:#d59b24; }
    .finding.info { border-left-color:#5195ad; }
    .finding h3 { margin:0; font-size:14px; }
    .finding p { margin:7px 0 0; color:#536179; font-size:13px; white-space:pre-wrap; }
    code { display:block; margin-top:8px; padding:9px 10px; overflow:auto; border-radius:5px; background:#f4f7fa; color:#334155; font-size:12px; white-space:pre-wrap; }
    .empty { padding:25px 18px; color:#738198; text-align:center; font-size:13px; }
    .footer { padding:15px 19px; color:#8290a4; font-size:11px; }
    @media (max-width:850px) { .grid { grid-template-columns:repeat(2,minmax(0,1fr)); } header { align-items:flex-start; flex-direction:column; } select { max-width:100%; width:100%; } .section-head { align-items:flex-start; flex-direction:column; padding-right:0; } .tuning-filters { justify-content:flex-start; padding:0 18px 12px; width:100%; } .tuning-filters label { flex:1 1 180px; flex-direction:column; align-items:stretch; } .tuning-filters select { max-width:100%; width:100%; } }
    @media (max-width:480px) { .grid { gap:9px; } .card { padding:12px; } .value { font-size:20px; } }
  </style>
</head>
<body>
  <header>
    <div><h1>Cordis 实验面板</h1><p>只读查看 AACR 开发集实验结果与运行进度</p></div>
    <label><span class="muted" style="position:absolute;left:-9999px">选择运行</span><select id="runSelect" aria-label="选择运行"></select></label>
  </header>
  <main>
    <div id="statusline" class="statusline">正在读取实验报告…</div>
    <div id="cards" class="grid"></div>
    <section><h2>运行进度</h2><p id="progressNote" class="section-note">按 checkpoint 记录完成的 PR 数；红点表示出现失败实验臂，橙色短柱表示新增 429 等待。</p><div class="chart-wrap"><svg id="progressChart" class="chart" viewBox="0 0 900 300" role="img" aria-label="运行进度图"></svg></div><div class="legend"><span><i class="swatch" style="--swatch:#167d9a"></i>完成 PR</span><span><i class="swatch dot" style="--swatch:#c84940"></i>失败</span><span><i class="swatch" style="--swatch:#d48a16"></i>429 等待</span></div></section>
    <section><div class="section-head"><h2>调优效果</h2><div class="tuning-filters"><label>实验臂<select id="tuningVariant" aria-label="调优趋势实验臂"></select></label><label>模型<select id="tuningModel" aria-label="调优趋势模型"></select></label><label>运行状态<select id="tuningStatus" aria-label="调优趋势运行状态"><option value="completed">仅已完成</option><option value="all">全部状态</option><option value="running">运行中</option><option value="interrupted">已中断</option><option value="legacy">历史状态缺失</option></select></label><label>评分<select id="tuningScoreMode" aria-label="调优趋势评分范围"><option value="scored">仅有语义分数</option><option value="all">包含无评分运行</option></select></label></div></div><p id="tuningNote" class="section-note">默认只看开发集、已完成、bcilab-flash 且有语义分数的运行。跨不同 PR 子集的结果不宜直接比较。</p><div class="chart-wrap"><svg id="tuningChart" class="chart" viewBox="0 0 900 300" role="img" aria-label="跨运行调优效果图"></svg></div><div class="legend"><span><i class="swatch" style="--swatch:#167d9a"></i>Precision</span><span><i class="swatch" style="--swatch:#47845a"></i>Recall</span><span><i class="swatch" style="--swatch:#c27b17"></i>Balanced</span></div><div class="tablewrap"><table><thead><tr><th>Run / 配置</th><th>状态</th><th>成功 PR</th><th>Precision</th><th>Recall</th><th>Balanced</th><th>Token</th><th>成本 (USD)</th><th>耗时</th></tr></thead><tbody id="tuningRows"></tbody></table></div></section>
    <section><h2>实验臂对比</h2><p class="section-note">语义裁判启用时显示 Precision、Recall 和 Balanced；质量—成本散点与 PR 配对线仅纳入有语义分数的结果。</p><div class="chart-wrap"><svg id="armChart" class="chart" viewBox="0 0 900 330" role="img" aria-label="实验臂质量指标对比"></svg></div><div class="legend"><span><i class="swatch" style="--swatch:#167d9a"></i>Precision</span><span><i class="swatch" style="--swatch:#47845a"></i>Recall</span><span><i class="swatch" style="--swatch:#c27b17"></i>Balanced</span></div><h3 style="margin:8px 18px 0;font-size:14px">质量与成本</h3><div class="chart-wrap"><svg id="costChart" class="chart" viewBox="0 0 900 300" role="img" aria-label="实验臂质量与成本散点图"></svg></div><h3 style="margin:8px 18px 0;font-size:14px">逐 PR 配对变化</h3><p class="section-note">每条线连接同一 PR 在各实验臂的 Balanced 分数；只显示至少有两个有效臂结果的 PR。</p><div class="chart-wrap"><svg id="pairedChart" class="chart" viewBox="0 0 900 330" role="img" aria-label="逐 PR 配对分数图"></svg></div></section>
    <section><h2>实验臂汇总</h2><div class="tablewrap"><table><thead><tr><th>实验臂</th><th>Balanced</th><th>Precision</th><th>Recall</th><th>成功 PR</th><th>Finding 数</th><th>耗时</th><th>429 等待</th></tr></thead><tbody id="variants"></tbody></table></div></section>
    <section><h2>PR 结果</h2><div class="tablewrap"><table><thead><tr><th>实验臂</th><th>PR</th><th>状态</th><th>分数</th><th>Findings</th><th>耗时</th></tr></thead><tbody id="prs"></tbody></table></div></section>
    <section><h2 id="detailTitle">Finding 详情</h2><div id="findings"><div class="empty">选择一条 PR 结果查看 Finding。</div></div></section>
    <div class="footer">面板仅读取 JSON 运行报告；不启动模型、不修改实验文件。运行中的结果每 5 秒自动刷新。</div>
  </main>
<script>
const runSelect=document.getElementById('runSelect');
const tuningVariantSelect=document.getElementById('tuningVariant');
const tuningModelSelect=document.getElementById('tuningModel');
const tuningStatusSelect=document.getElementById('tuningStatus');
const tuningScoreModeSelect=document.getElementById('tuningScoreMode');
const statusline=document.getElementById('statusline');
const cards=document.getElementById('cards');
const variantsBody=document.getElementById('variants');
const prsBody=document.getElementById('prs');
const tuningRows=document.getElementById('tuningRows');
const findingsBox=document.getElementById('findings');
const detailTitle=document.getElementById('detailTitle');
let activeRunId='';
let activeRun=null;
let allRuns=[];
let refreshTimer=null;
const NS='http://www.w3.org/2000/svg';
const COLORS={precision:'#167d9a',recall:'#47845a',balanced:'#c27b17',error:'#c84940',wait:'#d48a16',grid:'#e7edf3',axis:'#738198'};
const fmt=(v,d=3)=>typeof v==='number'&&Number.isFinite(v)?v.toFixed(d):'—';
const pct=v=>typeof v==='number'&&Number.isFinite(v)?(v*100).toFixed(1)+'%':'—';
const seconds=v=>typeof v==='number'&&Number.isFinite(v)?(v/1000).toFixed(1)+' s':'—';
const semantic=s=>s?.semantic??s?.semanticScore??null;
const scoreOf=r=>semantic(r?.score)?.balancedScore;
const safeNum=v=>typeof v==='number'&&Number.isFinite(v)?v:null;
function el(tag,attrs={},text){const node=document.createElement(tag);for(const [key,value] of Object.entries(attrs))node.setAttribute(key,String(value));if(text!==undefined)node.textContent=text;return node;}
function svg(tag,attrs={},text){const node=document.createElementNS(NS,tag);for(const [key,value] of Object.entries(attrs))node.setAttribute(key,String(value));if(text!==undefined)node.textContent=text;return node;}
function clear(node){while(node.firstChild)node.removeChild(node.firstChild);}
function svgText(parent,x,y,text,attrs={}){const node=svg('text',{x,y,fill:COLORS.axis,'font-size':12,...attrs},text);parent.append(node);return node;}
function chartBase(id,width,height,margins={left:54,right:24,top:18,bottom:48}){const root=document.getElementById(id);clear(root);const plot={x:margins.left,y:margins.top,w:width-margins.left-margins.right,h:height-margins.top-margins.bottom};return {root,plot};}
function addTitle(node,text){node.append(svg('title',{},text));}
function drawYAxis(root,plot,max=1,format=v=>v.toFixed(1)){for(let i=0;i<=4;i++){const value=max*i/4,y=plot.y+plot.h-(value/max)*plot.h;root.append(svg('line',{x1:plot.x,y1:y,x2:plot.x+plot.w,y2:y,stroke:COLORS.grid}));svgText(root,plot.x-9,y+4,format(value),{'text-anchor':'end'});}root.append(svg('line',{x1:plot.x,y1:plot.y,x2:plot.x,y2:plot.y+plot.h,stroke:COLORS.axis}));root.append(svg('line',{x1:plot.x,y1:plot.y+plot.h,x2:plot.x+plot.w,y2:plot.y+plot.h,stroke:COLORS.axis}));}
function cell(row,value,cls=''){const td=el('td',{},value??'—');if(cls)td.className=cls;row.append(td);return td;}
function card(label,value){const box=el('div',{class:'card'});box.append(el('div',{class:'label'},label),el('div',{class:'value'},value));cards.append(box);}
async function json(url){const response=await fetch(url,{cache:'no-store'});if(!response.ok)throw new Error('请求失败: '+response.status);return response.json();}
async function loadRuns(keep=true){
  try{
    const result=await json('/api/runs');allRuns=result.runs??[];const prior=keep?activeRunId:'';clear(runSelect);
    if(!allRuns.length){const option=el('option',{},'还没有运行报告');runSelect.append(option);statusline.textContent='在 benchmark-results/runs 中没有找到 JSON 运行报告。';clear(cards);clear(variantsBody);clear(prsBody);renderProgress(null);renderTuning();renderArms(null);return;}
    for(const run of allRuns){const option=el('option',{value:run.runId},run.runId+' · '+(run.split??'未知 split')+' · '+(run.status??'未知状态'));runSelect.append(option);}
    activeRunId=allRuns.some(r=>r.runId===prior)?prior:allRuns[0].runId;runSelect.value=activeRunId;await loadRun();renderTuning();
  }catch(error){statusline.textContent=error.message;statusline.className='statusline error';}
}
async function loadRun(){
  if(!runSelect.value)return;activeRunId=runSelect.value;
  try{
    const run=await json('/api/runs/'+encodeURIComponent(activeRunId));activeRun=run;
    const stateClass=run.status==='running'?'running':run.status==='interrupted'?'interrupted':'completed';const stateLabel=run.status==='interrupted'?'已中断':run.status??'状态未知';const badge=el('span',{class:'pill '+stateClass},stateLabel);clear(statusline);statusline.className='statusline';statusline.append(badge);
    statusline.append(el('span',{},(run.split??'未知 split')+' · 已完成 '+(run.completedPrCount??0)+' / '+(run.selectedPrCount??0)+' PR'+(run.updatedAt?' · 更新于 '+new Date(run.updatedAt).toLocaleString():'')));
    if(run.interruptionReason)statusline.append(el('span',{class:'error'},run.interruptionReason));
    clear(cards);card('实验臂',String(run.variants.length));card('已完成 PR',(run.completedPrCount??0)+' / '+(run.selectedPrCount??0));
    const ok=run.variants.reduce((n,v)=>n+(v.summary?.overall?.evaluatedPrCount??0),0);card('成功评测条目',String(ok));
    const best=run.variants.map(v=>({name:v.name,score:v.summary?.overall?.semantic?.balancedScore})).filter(x=>typeof x.score==='number').sort((a,b)=>b.score-a.score)[0];card('最佳语义分',best?best.name+' · '+fmt(best.score):'未启用');
    renderProgress(run);renderArms(run);renderVariants(run);renderPrs(run);
    if(refreshTimer)clearTimeout(refreshTimer);if(run.status==='running')refreshTimer=setTimeout(()=>loadRuns(true),5000);
  }catch(error){statusline.textContent=error.message;statusline.className='statusline error';}
}
function renderProgress(run){
  const {root,plot}=chartBase('progressChart',900,300);const note=document.getElementById('progressNote');if(!run){root.append(svgText(root,450,150,'暂无运行数据',{'text-anchor':'middle'}));if(note)note.textContent='还没有运行报告。';return;}
  let events=Array.isArray(run.progressEvents)?run.progressEvents.filter(e=>e&&typeof e.at==='string'):[];
  if(!events.length){if(note)note.textContent='此报告生成于 checkpoint 历史记录功能加入之前；当前仅显示最新进度，后续运行会保留完整曲线。';events=[{at:run.updatedAt??run.startedAt??new Date().toISOString(),status:run.status,completedPrCount:run.completedPrCount??0,failedPrCount:0,rateLimitWaitMs:0}];}else if(note)note.textContent='按 checkpoint 记录完成的 PR 数；红点表示出现失败实验臂，橙色短柱表示新增 429 等待。';
  const start=Date.parse(run.startedAt??events[0].at)||Date.parse(events[0].at)||Date.now();
  const points=events.map(e=>({event:e,x:Math.max(0,(Date.parse(e.at)-start)/60000),done:safeNum(e.completedPrCount)??0,failed:safeNum(e.failedPrCount)??0,wait:safeNum(e.rateLimitWaitMs)??0}));
  const maxX=Math.max(1,...points.map(p=>p.x));const maxY=Math.max(1,safeNum(run.selectedPrCount)??0);
  for(let i=0;i<=4;i++){const value=Math.round(maxY*i/4);if(i>0&&value===Math.round(maxY*(i-1)/4))continue;const yy=plot.y+plot.h-value/maxY*plot.h;root.append(svg('line',{x1:plot.x,y1:yy,x2:plot.x+plot.w,y2:yy,stroke:COLORS.grid}));svgText(root,plot.x-9,yy+4,String(value),{'text-anchor':'end'});}root.append(svg('line',{x1:plot.x,y1:plot.y,x2:plot.x,y2:plot.y+plot.h,stroke:COLORS.axis}));root.append(svg('line',{x1:plot.x,y1:plot.y+plot.h,x2:plot.x+plot.w,y2:plot.y+plot.h,stroke:COLORS.axis}));
  const x=p=>plot.x+p.x/maxX*plot.w,y=p=>plot.y+plot.h-p.done/maxY*plot.h;
  const poly=svg('polyline',{points:points.map(p=>x(p)+','+y(p)).join(' '),fill:'none',stroke:'#167d9a','stroke-width':3,'stroke-linejoin':'round','stroke-linecap':'round'});root.append(poly);
  const maxWait=Math.max(1,...points.map(p=>p.wait));let priorFailed=0,priorWait=0;
  points.forEach((p,index)=>{
    const cx=x(p),cy=y(p);const dot=svg('circle',{cx,cy,r:index===points.length-1?5:3,fill:'#167d9a'});addTitle(dot,new Date(p.event.at).toLocaleString()+' · 完成 '+p.done+'/'+maxY+' PR');root.append(dot);
    if(p.failed>priorFailed){const fail=svg('circle',{cx,cy,r:8,fill:COLORS.error,stroke:'#fff','stroke-width':2});addTitle(fail,'累计失败实验臂 '+p.failed);root.append(fail);}
    const added=p.wait-priorWait;if(added>0){const barHeight=Math.max(6,added/maxWait*34);const bar=svg('rect',{x:cx-4,y:plot.y+plot.h-barHeight,width:8,height:barHeight,fill:COLORS.wait,opacity:.85});addTitle(bar,'本 checkpoint 新增 429 等待 '+seconds(added));root.append(bar);}
    priorFailed=p.failed;priorWait=p.wait;
  });
  for(let i=0;i<=4;i++){const minute=maxX*i/4;const xx=plot.x+plot.w*i/4;svgText(root,xx,plot.y+plot.h+23,minute.toFixed(minute<10?1:0)+' 分',{'text-anchor':'middle'});}
  svgText(root,plot.x+plot.w/2,290,'运行耗时',{'text-anchor':'middle'});
}
function variantsFor(run){return Array.isArray(run?.variants)?run.variants:[];}
function metricsFor(variant){const overall=variant?.summary?.overall??{};const semanticScore=overall.semantic??null;const tokens=overall.totalPromptTokens==null||overall.totalCompletionTokens==null?null:overall.totalPromptTokens+overall.totalCompletionTokens+(semanticScore?.totalTokens??0);const cost=overall.totalEstimatedCostUsd==null||semanticScore&&semanticScore.estimatedCostUsd==null?null:overall.totalEstimatedCostUsd+(semanticScore?.estimatedCostUsd??0);return {precision:safeNum(semanticScore?.precision),recall:safeNum(semanticScore?.recall),balanced:safeNum(semanticScore?.balancedScore),tokens,cost,duration:safeNum(overall.totalDurationMs),overall};}
function runConfigLabel(run,variant){const settings=run.experimentSettings??{};const modelNames=Array.isArray(run.models)?run.models:[];const modelLabel=modelNames.length?(run.modelIdentitySource==='configured'?'记录模型 ':'模型 ')+modelNames.join(', '):'模型未知';const parts=[modelLabel,settings.thinking?'thinking '+settings.thinking:null,typeof settings.temperature==='number'?'T '+settings.temperature:null,typeof settings.maxTokens==='number'?'max '+settings.maxTokens:null,run.contextLevel?'ctx '+run.contextLevel:null,typeof run.findingConfidenceThreshold==='number'?'阈值 '+run.findingConfidenceThreshold:null,variant.name.endsWith('-no-method')?'无方法':'含方法'];return parts.filter(Boolean).join(' · ');}
function renderTuning(){
  const development=allRuns.filter(run=>run.split==='development').sort((a,b)=>String(a.startedAt??a.updatedAt??a.runId??'').localeCompare(String(b.startedAt??b.updatedAt??b.runId??'')));
  const modelNames=[...new Set(development.flatMap(run=>Array.isArray(run.models)?run.models:[]))].sort();const previousModel=tuningModelSelect.value;clear(tuningModelSelect);tuningModelSelect.append(el('option',{value:'bcilab-flash'},'bcilab-flash（默认）'));for(const model of modelNames){if(model!=='bcilab-flash')tuningModelSelect.append(el('option',{value:model},model));}tuningModelSelect.append(el('option',{value:'all'},'全部模型'));tuningModelSelect.value=[...tuningModelSelect.options].some(o=>o.value===previousModel)?previousModel:(modelNames.includes('bcilab-flash')?'bcilab-flash':'all');
  const selectedModel=tuningModelSelect.value;const selectedStatus=tuningStatusSelect.value||'completed';const selectedScoreMode=tuningScoreModeSelect.value||'scored';
  const statusMatches=run=>selectedStatus==='all'||(selectedStatus==='legacy'?!run.status:run.status===selectedStatus);
  const modelMatches=run=>selectedModel==='all'||(Array.isArray(run.models)&&run.models.includes(selectedModel));
  const eligibleRuns=development.filter(run=>statusMatches(run)&&modelMatches(run));
  const variantNames=[...new Set(eligibleRuns.flatMap(run=>variantsFor(run).map(v=>v.name)))];const previous=tuningVariantSelect.value;clear(tuningVariantSelect);
  for(const name of variantNames)tuningVariantSelect.append(el('option',{value:name},name));
  if(!variantNames.length){const {root}=chartBase('tuningChart',900,300);root.append(svgText(root,450,150,'当前筛选条件下没有运行报告',{'text-anchor':'middle'}));clear(tuningRows);document.getElementById('tuningNote').textContent='筛选后 0 轮。可放宽模型或运行状态条件查看历史运行。';return;}
  tuningVariantSelect.value=variantNames.includes(previous)?previous:(variantNames.includes('specialized')?'specialized':variantNames[0]);
  const name=tuningVariantSelect.value;let points=eligibleRuns.map(run=>({run,variant:variantsFor(run).find(v=>v.name===name)})).filter(item=>item.variant).map(item=>({run:item.run,variant:item.variant,...metricsFor(item.variant)}));const matchingCount=points.length;if(selectedScoreMode==='scored')points=points.filter(point=>point.balanced!==null);
  document.getElementById('tuningNote').textContent='筛选后 '+matchingCount+' 轮；图表显示 '+points.length+' 轮有语义 Balanced score 的运行。默认筛选为 development、已完成、bcilab-flash；不同 PR 子集的分数不宜直接比较。';
  const {root,plot}=chartBase('tuningChart',900,300);if(!points.length){root.append(svgText(root,450,150,matchingCount?'筛选结果中没有语义分数':'当前实验臂暂无结果',{'text-anchor':'middle'}));clear(tuningRows);return;}
  drawYAxis(root,plot,1,v=>Math.round(v*100)+'%');const x=i=>points.length===1?plot.x+plot.w/2:plot.x+i/(points.length-1)*plot.w;const y=v=>plot.y+plot.h-v*plot.h;
  for(const [key,color] of [['precision',COLORS.precision],['recall',COLORS.recall],['balanced',COLORS.balanced]]){
    const valid=points.map((p,i)=>({p,i,value:p[key]})).filter(item=>item.value!==null);if(!valid.length)continue;
    if(valid.length>1)root.append(svg('polyline',{points:valid.map(item=>x(item.i)+','+y(item.value)).join(' '),fill:'none',stroke:color,'stroke-width':2}));
    for(const item of valid){const dot=svg('circle',{cx:x(item.i),cy:y(item.value),r:5,fill:color});addTitle(dot,item.p.run.runId+' · '+key+' '+pct(item.value));root.append(dot);}
  }
  points.forEach((point,index)=>svgText(root,x(index),plot.y+plot.h+22,String(index+1),{'text-anchor':'middle'}));svgText(root,plot.x+plot.w/2,290,'development run 顺序',{'text-anchor':'middle'});
  clear(tuningRows);for(const point of points){const row=el('tr');const config=cell(row,'');config.append(el('strong',{},point.run.runId),el('div',{class:'muted'},runConfigLabel(point.run,point.variant)));cell(row,point.run.status??'未知');const overall=point.overall??{};cell(row,(overall.evaluatedPrCount??0)+' / '+(overall.prCount??0));cell(row,pct(point.precision));cell(row,pct(point.recall));cell(row,pct(point.balanced));cell(row,point.tokens==null?'—':point.tokens.toLocaleString());cell(row,point.cost==null?'—':'$'+point.cost.toFixed(4));cell(row,seconds(point.duration));tuningRows.append(row);}
}
function renderArms(run){
  const variants=variantsFor(run);const armChart=chartBase('armChart',900,330);const scored=variants.map(variant=>({variant,...metricsFor(variant)}));
  if(!scored.some(item=>item.balanced!==null)){armChart.root.append(svgText(armChart.root,450,165,'没有语义分数；运行时未启用语义裁判或尚无已评分 PR',{'text-anchor':'middle'}));}else{
    const {root,plot}=armChart;drawYAxis(root,plot,1,v=>Math.round(v*100)+'%');const groupWidth=plot.w/Math.max(1,scored.length);const barWidth=Math.min(18,groupWidth*.18);const series=[['precision',COLORS.precision],['recall',COLORS.recall],['balanced',COLORS.balanced]];
    scored.forEach((item,index)=>{const center=plot.x+groupWidth*(index+.5);series.forEach(([key,color],seriesIndex)=>{const value=item[key];if(value===null)return;const h=value*plot.h;const bar=svg('rect',{x:center+(seriesIndex-1)*barWidth-barWidth/2,y:plot.y+plot.h-h,width:barWidth-2,height:h,fill:color});addTitle(bar,item.variant.name+' · '+key+' '+pct(value));root.append(bar);});const label=item.variant.name;svgText(root,center,plot.y+plot.h+20,label.length>21?label.slice(0,19)+'…':label,{'text-anchor':'end',transform:'rotate(-32 '+center+' '+(plot.y+plot.h+20)+')'});});
  }
  renderCost(run,scored);renderPaired(run,variants);
}
function renderCost(run,scored){
  const {root,plot}=chartBase('costChart',900,300);const points=scored.filter(item=>item.balanced!==null&&item.cost!==null);
  if(!points.length){root.append(svgText(root,450,150,'缺少语义分数或完整成本数据',{'text-anchor':'middle'}));return;}
  const maxX=Math.max(...points.map(item=>item.cost),.0001);drawYAxis(root,plot,1,v=>Math.round(v*100)+'%');
  points.forEach(item=>{const cx=plot.x+item.cost/maxX*plot.w,cy=plot.y+plot.h-item.balanced*plot.h;const dot=svg('circle',{cx,cy,r:7,fill:'#167d9a',opacity:.82});addTitle(dot,item.variant.name+' · Balanced '+pct(item.balanced)+' · $'+item.cost.toFixed(4)+' · '+(item.tokens==null?'Token 未知':item.tokens.toLocaleString()+' Token'));root.append(dot);svgText(root,cx+9,cy-9,item.variant.name,{'font-size':11});});
  for(let i=0;i<=4;i++){const amount=maxX*i/4;const xx=plot.x+plot.w*i/4;svgText(root,xx,plot.y+plot.h+22,'$'+amount.toFixed(maxX<1?3:2),{'text-anchor':'middle'});}svgText(root,plot.x+plot.w/2,290,'估算成本 (USD)',{'text-anchor':'middle'});
}
function renderPaired(run,variants){
  const {root,plot}=chartBase('pairedChart',900,330);if(variants.length<2){root.append(svgText(root,450,165,'至少需要两个实验臂',{'text-anchor':'middle'}));return;}
  const byPr=new Map();for(const [variantIndex,variant] of variants.entries())for(const pr of variant.pullRequests??[]){const score=scoreOf(pr);if(score===null||score===undefined)continue;const key=pr.githubPrUrl??pr.prId??String(pr.index??'');if(!key)continue;if(!byPr.has(key))byPr.set(key,{index:byPr.size+1,values:Array(variants.length).fill(null)});byPr.get(key).values[variantIndex]=score;}
  const pairs=[...byPr.values()].filter(item=>item.values.filter(value=>value!==null).length>=2);if(!pairs.length){root.append(svgText(root,450,165,'没有可配对的语义 PR 分数',{'text-anchor':'middle'}));return;}
  drawYAxis(root,plot,1,v=>Math.round(v*100)+'%');const x=i=>plot.x+(i/(variants.length-1))*plot.w,y=value=>plot.y+plot.h-value*plot.h;
  pairs.forEach(item=>{const values=item.values.map((value,index)=>({value,index})).filter(entry=>entry.value!==null);if(values.length>1){const line=svg('polyline',{points:values.map(entry=>x(entry.index)+','+y(entry.value)).join(' '),fill:'none',stroke:'#167d9a','stroke-width':1.2,opacity:.2});addTitle(line,'PR '+item.index+' 配对分数');root.append(line);}values.forEach(entry=>{const dot=svg('circle',{cx:x(entry.index),cy:y(entry.value),r:2.6,fill:'#167d9a',opacity:.48});addTitle(dot,'PR '+item.index+' · '+variants[entry.index].name+' · '+pct(entry.value));root.append(dot);});});
  variants.forEach((variant,index)=>svgText(root,x(index),plot.y+plot.h+20,variant.name.length>24?variant.name.slice(0,22)+'…':variant.name,{'text-anchor':'middle','font-size':10}));svgText(root,plot.x+plot.w/2,320,pairs.length+' 个 PR 的 Balanced 配对变化',{'text-anchor':'middle'});
}
function renderVariants(run){clear(variantsBody);for(const variant of variantsFor(run)){const s=variant.summary?.overall??{};const semanticScore=s.semantic??null;const row=el('tr');cell(row,variant.name);cell(row,semanticScore?pct(semanticScore.balancedScore):'位置 '+pct(s.categoryAndLocationPrecision));cell(row,semanticScore?pct(semanticScore.precision):pct(s.categoryAndLocationPrecision));cell(row,semanticScore?pct(semanticScore.recall):pct(s.categoryAndLocationRecall));cell(row,(s.evaluatedPrCount??0)+' / '+(s.prCount??0));cell(row,String(s.generatedFindings??'—'));cell(row,seconds(s.totalDurationMs));cell(row,seconds(s.totalRateLimitWaitMs));variantsBody.append(row);}}
function renderPrs(run){clear(prsBody);for(const variant of variantsFor(run)){for(const pr of variant.pullRequests??[]){const row=el('tr');cell(row,variant.name);const prCell=cell(row,'');const button=el('button',{class:'pr-button',title:'点击查看 Finding'},pr.githubPrUrl??'(PR URL 缺失)');button.addEventListener('click',()=>loadPr(variant.name,pr.githubPrUrl));prCell.append(button);cell(row,pr.success?'成功':'失败',pr.success?'':'error');const sem=semantic(pr.score);cell(row,sem?pct(sem.balancedScore):pct(pr.score?.categoryAndLocationRecall));cell(row,String(pr.findingCount??pr.findings?.length??0));cell(row,seconds(pr.durationMs));prsBody.append(row);}}}
async function loadPr(variant,prUrl){
  if(!activeRunId||!prUrl)return;detailTitle.textContent='Finding 详情 · '+variant+' · '+prUrl;clear(findingsBox);
  try{const path='/api/runs/'+encodeURIComponent(activeRunId)+'/pr?variant='+encodeURIComponent(variant)+'&pr='+encodeURIComponent(prUrl);const result=await json(path);const findings=result.findings??[];if(!findings.length){const empty=el('div',{class:'empty'},result.success?'该 PR 没有生成 Finding。':(result.errors??[]).map(e=>e.error).join('; ')||'该 PR 运行失败。');findingsBox.append(empty);return;}
    for(const finding of findings){const box=el('article',{class:'finding '+(finding.severity??'')});box.append(el('h3',{},'['+(finding.severity??'unknown')+'] '+(finding.category??finding.type??'未分类')+' · '+(finding.file??'')+':'+(finding.startLine??finding.line??'?')),el('p',{},finding.message??''));if(finding.description)box.append(el('p',{},finding.description));if(finding.code)box.append(el('code',{},finding.code));if(finding.suggestion)box.append(el('p',{},'建议：'+finding.suggestion));findingsBox.append(box);}
  }catch(error){findingsBox.append(el('div',{class:'empty error'},error.message));}
}
runSelect.addEventListener('change',()=>loadRun());
tuningVariantSelect.addEventListener('change',renderTuning);
tuningModelSelect.addEventListener('change',renderTuning);
tuningStatusSelect.addEventListener('change',renderTuning);
tuningScoreModeSelect.addEventListener('change',renderTuning);
loadRuns(false);setInterval(()=>loadRuns(true),15000);
</script>
</body>
</html>`;

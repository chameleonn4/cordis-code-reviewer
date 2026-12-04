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
    .run-controls { display:flex; align-items:center; flex-wrap:wrap; gap:10px; padding:15px 18px; }
    .run-controls button { padding:10px 18px; border:1px solid #167d9a; border-radius:6px; color:#fff; background:#167d9a; cursor:pointer; font:inherit; font-size:13px; font-weight:600; }
    .run-controls button.secondary { color:#536179; background:#fff; border-color:#c8d3df; }
    .run-controls button:disabled { cursor:default; opacity:.45; }
    .run-controls p { flex-basis:100%; margin:1px 0 0; font-size:12px; color:#66758c; }
    .file-progress.paused .file-progress-fill { animation-play-state:paused; }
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
    .memory-feedback { display:grid; gap:12px; padding:18px; }
    .memory-feedback label { display:grid; gap:5px; font-size:13px; }
    .memory-feedback input,.memory-feedback textarea { width:100%; padding:9px; border:1px solid #d5deea; border-radius:6px; font:inherit; }
    .memory-feedback textarea { min-height:90px; resize:vertical; }
    .memory-feedback button { justify-self:start; padding:9px 16px; cursor:pointer; }
    .live-review { padding:16px 18px; }
    .live-files { margin:10px 0 8px; color:#536179; font-size:12px; overflow-wrap:anywhere; max-height:160px; overflow:auto; white-space:pre-line; }
    .file-progress { position:relative; width:100%; height:12px; overflow:hidden; border-radius:999px; background:#e7edf3; }
    .file-progress[hidden] { display:none; }
    .file-progress-fill { display:block; width:0; height:100%; border-radius:inherit; background:#167d9a; transition:width .45s ease; }
    .file-progress.indeterminate .file-progress-fill { width:28%; transition:none; animation:progress-flow 2.1s linear infinite; will-change:transform,opacity; }
    @keyframes progress-flow { 0% { transform:translateX(-110%); opacity:0; } 14% { opacity:1; } 72% { opacity:1; } 100% { transform:translateX(370%); opacity:0; } }
    @media (prefers-reduced-motion:reduce) { .file-progress-fill { transition:none; } .file-progress.indeterminate .file-progress-fill { animation:none; transform:translateX(125%); opacity:.65; } }
    .live-count { margin-top:7px; color:#536179; font-size:12px; }
    #liveArms { display:grid; grid-template-columns:repeat(auto-fit,minmax(280px,1fr)); gap:12px; margin-top:14px; }
    .live-arm { min-width:0; padding:12px; border:1px solid #e2e8f0; border-radius:6px; }
    .live-arm .live-files { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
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
    .pr-results { min-width:1080px; table-layout:fixed; }
    .pr-results th:first-child { width:200px; }
    .pr-results th { white-space:normal; overflow-wrap:anywhere; }
    .pr-results td { vertical-align:top; white-space:normal; }
    .pr-identity { color:#176b8d; text-decoration:none; overflow-wrap:anywhere; font-weight:650; }
    .pr-identity:hover { text-decoration:underline; }
    .pr-cell { display:grid; gap:7px; }
    .pr-cell .pr-button { font-size:12px; }
    .pr-metric { display:block; color:#536179; font-size:12px; }
    .pr-score { color:#172033; font-size:17px; font-weight:650; }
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
    <div><h1>Cordis 实验面板</h1><p>查看 AACR 实验进度，控制开始、暂停与继续</p></div>
    <label><span class="muted" style="position:absolute;left:-9999px">选择运行</span><select id="runSelect" aria-label="选择运行"></select></label>
  </header>
  <main>
    <div id="statusline" class="statusline">正在读取实验报告…</div>
    <section aria-label="实验运行控制"><div class="run-controls"><button id="startRun" type="button" disabled>开始 / 继续</button><button id="pauseRun" class="secondary" type="button" disabled>暂停</button><span id="controlStatus" role="status" aria-live="polite"></span><p id="controlNote">暂停后保留进度；正在执行的请求会完成并保存，继续时优先补跑之前失败的 PR。</p></div></section>
    <div id="cards" class="grid"></div>
    <section><h2>启动方式</h2><div class="live-review"><label>启动选项 <select id="restartMode" aria-label="下次启动方式"><option value="resume">从上次继续</option><option value="fresh">从头开始（保留旧报告）</option></select></label><p id="restartNote" class="label"></p><code id="restartCommand"></code><p class="label">选择启动方式后，点击上方“开始 / 继续”。也可在 packages/core 终端执行命令；启动器会拒绝重复启动，总并发不超过 15。</p></div></section>
    <section><h2>当前 PR 文件进度</h2><div class="live-review"><div id="livePr" class="label"></div><div id="liveConcurrency" class="live-count"></div><div id="liveFiles" class="live-files" aria-live="polite">等待运行…</div><div id="fileProgress" class="file-progress" role="progressbar" aria-label="当前 PR 文件审查进度"><span class="file-progress-fill"></span></div><div id="liveCount" class="live-count"></div><div id="liveArms"></div></div></section>
    <section><h2>运行进度</h2><p id="progressNote" class="section-note">按 checkpoint 记录完成的 PR 数；红点表示出现失败实验臂，橙色短柱表示新增 429 等待。</p><div class="chart-wrap"><svg id="progressChart" class="chart" viewBox="0 0 900 300" role="img" aria-label="运行进度图"></svg></div><div class="legend"><span><i class="swatch" style="--swatch:#167d9a"></i>完成 PR</span><span><i class="swatch dot" style="--swatch:#c84940"></i>失败</span><span><i class="swatch" style="--swatch:#d48a16"></i>429 等待</span></div></section>
    <section><div class="section-head"><h2>调优效果</h2><div class="tuning-filters"><label>实验臂<select id="tuningVariant" aria-label="调优趋势实验臂"></select></label><label>模型<select id="tuningModel" aria-label="调优趋势模型"></select></label><label>运行状态<select id="tuningStatus" aria-label="调优趋势运行状态"><option value="all">全部状态（含运行中）</option><option value="completed">仅已完成</option><option value="running">运行中</option><option value="interrupted">已中断</option><option value="legacy">历史状态缺失</option></select></label><label>评分<select id="tuningScoreMode" aria-label="调优趋势评分范围"><option value="all">包含无评分运行</option><option value="scored">仅有语义分数</option></select></label></div></div><p id="tuningNote" class="section-note">默认显示开发集、bcilab-lite 的全部运行，每秒刷新当前报告；无评分时保留状态与进度。此处对比运行结果，不会自动调优。</p><div class="chart-wrap"><svg id="tuningChart" class="chart" viewBox="0 0 900 300" role="img" aria-label="跨运行调优效果图"></svg></div><div class="legend"><span><i class="swatch" style="--swatch:#167d9a"></i>Precision</span><span><i class="swatch" style="--swatch:#47845a"></i>Recall</span><span><i class="swatch" style="--swatch:#c27b17"></i>Balanced</span></div><div class="tablewrap"><table><thead><tr><th>Run / 配置</th><th>状态</th><th>该臂成功 PR</th><th>整轮进度</th><th>Precision</th><th>Recall</th><th>Balanced</th><th>Token</th><th>成本 (USD)</th><th>耗时</th><th>报告更新于</th></tr></thead><tbody id="tuningRows"></tbody></table></div></section>
    <section><h2>实验臂对比</h2><p class="section-note">语义裁判启用时显示 Precision、Recall 和 Balanced；质量—成本散点与 PR 配对线仅纳入有语义分数的结果。</p><div class="chart-wrap"><svg id="armChart" class="chart" viewBox="0 0 900 370" role="img" aria-label="实验臂质量指标对比"></svg></div><div class="legend"><span><i class="swatch" style="--swatch:#167d9a"></i>Precision</span><span><i class="swatch" style="--swatch:#47845a"></i>Recall</span><span><i class="swatch" style="--swatch:#c27b17"></i>Balanced</span></div><h3 style="margin:8px 18px 0;font-size:14px">质量与成本</h3><div class="chart-wrap"><svg id="costChart" class="chart" viewBox="0 0 900 300" role="img" aria-label="实验臂质量与成本散点图"></svg></div><h3 style="margin:8px 18px 0;font-size:14px">逐 PR 配对变化</h3><p class="section-note">每条线连接同一 PR 在各实验臂的 Balanced 分数；只显示至少有两个有效臂结果的 PR。</p><div class="chart-wrap"><svg id="pairedChart" class="chart" viewBox="0 0 900 370" role="img" aria-label="逐 PR 配对分数图"></svg></div></section>
    <section><h2>实验臂汇总</h2><div class="tablewrap"><table><thead><tr><th>实验臂</th><th>Balanced</th><th>Precision</th><th>Recall</th><th>成功 PR</th><th>Finding 数</th><th>耗时</th><th>429 等待</th></tr></thead><tbody id="variants"></tbody></table></div></section>
    <section><h2>PR 结果</h2><p class="section-note" id="prResultsNote">每个 PR 一行，横向对比各实验臂；点击“查看发现”查看对应结果。</p><div class="tablewrap"><table class="pr-results"><thead><tr id="prHeaders"></tr></thead><tbody id="prs"></tbody></table></div></section>
    <section><div class="section-head"><h2>ACE 方法记忆</h2><button id="refreshMemory" type="button">刷新</button></div><p class="section-note" id="memorySummary">读取当前 Playbook 与待处理提案。</p><div class="tablewrap"><table><thead><tr><th>提案</th><th>状态</th><th>变更</th><th>操作</th></tr></thead><tbody id="memoryProposals"></tbody></table></div><div class="tablewrap"><table><thead><tr><th>记忆条目</th><th>类别</th><th>状态</th><th>revision</th><th>来源</th><th>操作</th></tr></thead><tbody id="memoryEntries"></tbody></table></div></section>
    <section><h2>标准答案反馈</h2><p class="section-note">有正确/错误标签才进入 Reflector；没有标签只归档。精确比较逐字判断，语义不同的审查文本请使用数据集提供的正确性标签。</p><form id="memoryFeedback" class="memory-feedback">
      <label>审查 Episode<select id="feedbackEpisode" required></select></label>
      <label>反馈 ID（重复提交使用同一 ID）<input id="feedbackId" required /></label>
      <label>Finding ID（可选）<input id="feedbackFinding" /></label>
      <label>比较方式<select id="feedbackComparison"><option value="exact_match">与标准答案精确比较</option><option value="dataset_label">数据集已提供正确/错误标签</option></select></label>
      <label>模型答案<textarea id="feedbackPrediction"></textarea></label>
      <label>标准答案<textarea id="feedbackReference"></textarea></label>
      <label>数据集标签<select id="feedbackLabel" disabled><option value="correct">正确</option><option value="incorrect">错误</option></select></label>
      <button type="submit">提交标签反馈</button><p id="feedbackStatus" role="status" aria-live="polite"></p>
    </form></section>
    <section><h2 id="detailTitle">Finding 详情</h2><div id="findings"><div class="empty">选择一条 PR 结果查看 Finding。</div></div></section>
    <div class="footer">运行状态每秒自动刷新。暂停保留恢复点，开始操作仅在点击按钮后执行。</div>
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
const memoryProposals=document.getElementById('memoryProposals');
const memoryEntries=document.getElementById('memoryEntries');
const memorySummary=document.getElementById('memorySummary');
const feedbackEpisode=document.getElementById('feedbackEpisode');
let activeRunId='';
let activeRun=null;
let allRuns=[];
let refreshTimer=null;
const NS='http://www.w3.org/2000/svg';
const COLORS={precision:'#167d9a',recall:'#47845a',balanced:'#c27b17',error:'#c84940',wait:'#d48a16',grid:'#e7edf3',axis:'#738198'};
const fmt=(v,d=3)=>typeof v==='number'&&Number.isFinite(v)?v.toFixed(d):'—';
const pct=v=>typeof v==='number'&&Number.isFinite(v)?(v*100).toFixed(1)+'%':'—';
const duration=v=>{if(typeof v!=='number'||!Number.isFinite(v)||v<0)return '—';if(v===0)return '0分钟';const minutes=Math.floor(v/60000);if(minutes===0)return '不足1分钟';const hours=Math.floor(minutes/60);return hours?hours+'小时'+minutes%60+'分钟':minutes+'分钟';};
const semantic=s=>s?.semantic??s?.semanticScore??null;
const scoreOf=r=>semantic(r?.score)?.balancedScore;
const safeNum=v=>typeof v==='number'&&Number.isFinite(v)?v:null;
function el(tag,attrs={},text){const node=document.createElement(tag);for(const [key,value] of Object.entries(attrs))node.setAttribute(key,String(value));if(text!==undefined)node.textContent=text;return node;}
function svg(tag,attrs={},text){const node=document.createElementNS(NS,tag);for(const [key,value] of Object.entries(attrs))node.setAttribute(key,String(value));if(text!==undefined)node.textContent=text;return node;}
function clear(node){while(node.firstChild)node.removeChild(node.firstChild);}
function svgText(parent,x,y,text,attrs={}){const node=svg('text',{x,y,fill:COLORS.axis,'font-size':12,...attrs},text);parent.append(node);return node;}
function armAxisLabel(parent,x,y,name){const label=svgText(parent,x,y,'',{'text-anchor':'middle','font-size':11,'aria-label':name,'data-arm-label':name});const noMethod=name.endsWith('-no-method');label.append(svg('tspan',{x,dy:0},noMethod?name.slice(0,-10):name));if(noMethod)label.append(svg('tspan',{x,dy:17},'-no-method'));addTitle(label,name);return label;}
function chartBase(id,width,height,margins={left:54,right:24,top:18,bottom:48}){const root=document.getElementById(id);clear(root);const plot={x:margins.left,y:margins.top,w:width-margins.left-margins.right,h:height-margins.top-margins.bottom};return {root,plot};}
function addTitle(node,text){node.append(svg('title',{},text));}
function drawYAxis(root,plot,max=1,format=v=>v.toFixed(1)){for(let i=0;i<=4;i++){const value=max*i/4,y=plot.y+plot.h-(value/max)*plot.h;root.append(svg('line',{x1:plot.x,y1:y,x2:plot.x+plot.w,y2:y,stroke:COLORS.grid}));svgText(root,plot.x-9,y+4,format(value),{'text-anchor':'end'});}root.append(svg('line',{x1:plot.x,y1:plot.y,x2:plot.x,y2:plot.y+plot.h,stroke:COLORS.axis}));root.append(svg('line',{x1:plot.x,y1:plot.y+plot.h,x2:plot.x+plot.w,y2:plot.y+plot.h,stroke:COLORS.axis}));}
function cell(row,value,cls=''){const td=el('td',{},value??'—');if(cls)td.className=cls;row.append(td);return td;}
function card(label,value){const box=el('div',{class:'card'});box.append(el('div',{class:'label'},label),el('div',{class:'value'},value));cards.append(box);}
async function json(url,options={}){const response=await fetch(url,{cache:'no-store',...options});if(!response.ok)throw new Error('请求失败: '+response.status);return response.json();}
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
    let run=await json('/api/runs/'+encodeURIComponent(activeRunId));
    if(controlTarget){try{const next=await json('/api/runs/'+encodeURIComponent(controlTarget.runId));activeRunId=next.runId;runSelect.append(el('option',{value:next.runId},next.runId));runSelect.value=next.runId;run=next;controlTarget=null;}catch{if(run.control?.startError)controlTarget=null;}}
    activeRun=run;const runIndex=allRuns.findIndex(item=>item.runId===run.runId);if(runIndex>=0)allRuns[runIndex]=run;else allRuns.push(run);
    renderRestart(run);renderControls(run);
    const stateClass=['running','starting','pausing','stalled'].includes(run.status)?'running':['interrupted','paused'].includes(run.status)?'interrupted':'completed';const stateLabel=({running:'运行中',starting:'启动中',pausing:'暂停中，等待请求完成',paused:'已暂停',interrupted:'已中断',stalled:'心跳未更新',completed:'已完成'})[run.status]??run.status??'状态未知';const badge=el('span',{class:'pill '+stateClass},stateLabel);clear(statusline);statusline.className='statusline';statusline.append(badge);
    statusline.append(el('span',{},(run.split??'未知 split')+' · 已完成 '+(run.completedPrCount??0)+' / '+(run.selectedPrCount??0)+' PR'+(run.updatedAt?' · 更新于 '+new Date(run.updatedAt).toLocaleString():'')));
    if(run.interruptionReason)statusline.append(el('span',{class:'error'},run.interruptionReason));
    clear(cards);card('实验臂',String(run.variants.length));card('已完成 PR',(run.completedPrCount??0)+' / '+(run.selectedPrCount??0));
    const ok=run.variants.reduce((n,v)=>n+(v.summary?.overall?.evaluatedPrCount??0),0);card('成功评测条目',String(ok));
    const best=run.variants.map(v=>({name:v.name,score:v.summary?.overall?.semantic?.balancedScore})).filter(x=>typeof x.score==='number').sort((a,b)=>b.score-a.score)[0];card('最佳语义分',best?best.name+' · '+fmt(best.score):'未启用');
    renderLiveReview(run);renderProgress(run);renderArms(run);renderVariants(run);renderPrs(run);renderTuning();
    if(refreshTimer)clearTimeout(refreshTimer);refreshTimer=setTimeout(()=>loadRun(),1000);
  }catch(error){statusline.textContent=error.message;statusline.className='statusline error';}
}
function updateFileProgress(bar,total,done,indeterminate){
  bar.classList.toggle('indeterminate',indeterminate);bar.setAttribute('aria-valuemin','0');bar.setAttribute('aria-valuemax',String(Math.max(1,total)));
  if(indeterminate)bar.removeAttribute('aria-valuenow');else bar.setAttribute('aria-valuenow',String(done));
  bar.firstElementChild.style.width=indeterminate?'':(total?Math.min(100,done/total*100):0)+'%';
}
function renderRestart(run){
  const select=document.getElementById('restartMode');select.querySelector('[value=resume]').disabled=!run?.resumeAvailable;if(!run?.resumeAvailable)select.value='fresh';
  const mode=select.value;document.getElementById('restartNote').textContent=(run?.resumeAvailable?'可从调用恢复点继续；配置、模型、代码和数据集必须一致。':'此旧运行未保存调用恢复点，尚未完成的 PR 无法续跑；新版本支持保存恢复点。')+(run?.recovery?' 本次启动已复用 '+run.recovery.replayedCalls+' 次调用，新保存 '+run.recovery.savedCalls+' 次调用。':'');
  document.getElementById('restartCommand').textContent=run?.runId?'pnpm benchmark:restart -- --run-id '+run.runId+' --mode '+mode:'';
}
let controlBusy=false,controlTarget=null,controlError=null;
function renderControls(run){
  const pending=run?.control?.requestedAt&&run.control.requestedAt!==run.control.acknowledgedAt;
  const pausing=run?.status==='pausing'||(pending&&run.control.requestedAction==='pause');
  const canResume=run?.workerAlive&&(['paused','pausing'].includes(run.status)||pending&&run?.control?.requestedAction==='pause');
  const stopped=run&&!run.workerAlive&&run.status!=='starting';
  const fresh=document.getElementById('restartMode').value==='fresh';
  document.getElementById('startRun').disabled=controlBusy||Boolean(controlTarget)||!(canResume||stopped&&(fresh||run.resumeAvailable&&run.status!=='completed'));
  document.getElementById('startRun').textContent=canResume?'继续':'开始 / 继续';
  document.getElementById('pauseRun').disabled=controlBusy||Boolean(controlTarget)||!run?.workerAlive||!run?.control?.supported||!['running','stalled'].includes(run.status)||pausing;
  document.getElementById('pauseRun').textContent=pausing?'暂停中…':'暂停';
  const error=controlError?.runId===run?.runId?controlError.message:run?.control?.startError;const status=document.getElementById('controlStatus');status.className=error?'error':'';
  status.textContent=controlBusy?'正在提交指令…':error??(controlTarget?'正在启动新运行…':pending?(run.control.requestedAction==='pause'?'暂停指令已提交，等待确认…':'继续指令已提交，等待确认…'):run?.status==='paused'?'已暂停，进度已保留':run?.status==='pausing'?'不再派发新请求，等待当前请求保存':run?.status==='starting'?'正在启动实验…':run?.status==='interrupted'?'已中断，可从恢复点继续':'');
}
async function controlRun(action){
  if(!activeRunId||controlBusy)return;const runId=activeRunId;controlBusy=true;controlError=null;renderControls(activeRun);
  try{
    const response=await fetch('/api/runs/'+encodeURIComponent(runId)+'/control',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,mode:document.getElementById('restartMode').value})});
    const result=await response.json();if(!response.ok)throw new Error(result.error??'控制实验失败');
    if(result.nextRunId&&result.nextRunId!==runId)controlTarget={runId:result.nextRunId,source:runId};
    await loadRun();
  }catch(error){controlError={runId,message:error.message};}
  finally{controlBusy=false;renderControls(activeRun);}
}
document.getElementById('startRun').addEventListener('click',()=>controlRun(activeRun?.workerAlive?'resume':'start'));
document.getElementById('pauseRun').addEventListener('click',()=>controlRun('pause'));
document.getElementById('restartMode').addEventListener('change',()=>renderControls(activeRun));
function renderLiveReview(run){
  const active=run?.activeReview;const bar=document.getElementById('fileProgress');const files=document.getElementById('liveFiles');const count=document.getElementById('liveCount');
  const concurrency=run?.modelConcurrency;const cooldown=concurrency?.cooldownUntil>Date.now()?' · 限流等待 '+Math.ceil((concurrency.cooldownUntil-Date.now())/1000)+' 秒':'';document.getElementById('liveConcurrency').textContent=concurrency?'模型总并发 '+concurrency.active+' / '+concurrency.max+' · 排队 '+concurrency.waiting+' · 峰值 '+concurrency.peak+cooldown:'';
  const arms=Array.isArray(run?.activeReviews)?run.activeReviews:[];const armsBox=document.getElementById('liveArms');const keys=new Set(arms.map(arm=>arm.variant));for(const box of [...armsBox.children])if(!keys.has(box.dataset.variant))box.remove();
  const paused=['pausing','paused','interrupted'].includes(run?.status);bar.classList.toggle('paused',paused);
  bar.hidden=files.hidden=count.hidden=arms.length>0;
  for(const arm of arms){let box=[...armsBox.children].find(node=>node.dataset.variant===arm.variant);if(!box){box=el('div',{class:'live-arm','data-variant':arm.variant});const progress=el('div',{class:'file-progress',role:'progressbar','aria-label':arm.variant+' 文件进度'});progress.append(el('span',{class:'file-progress-fill'}));box.append(el('strong'),el('div',{class:'arm-concurrency live-count'}),el('div',{class:'live-files'}),progress,el('div',{class:'live-count file-count'}));armsBox.append(box);}
    const agent=arm.agentConcurrency,judge=arm.judgeConcurrency;box.querySelector('.arm-concurrency').textContent=agent?'Agent 并发 '+agent.active+' · 排队 '+agent.waiting+' · 峰值 '+agent.peak+(judge?.active?' · 裁判 '+judge.active:''):'Agent 并发：暂无遥测';box.querySelector('.arm-concurrency').title='实际占用模型请求名额的审查任务数；等待名额或冷却的任务计入排队。';const total=Math.max(0,safeNum(arm.totalFiles)??0),done=Math.min(total,Math.max(0,safeNum(arm.completedFiles)??0));const paths=Array.isArray(arm.activeFiles)?arm.activeFiles:[];const labels={preparing:'准备中',reviewing:'审查中','awaiting-score':'等待评分',scoring:'评分中',completed:'已完成',failed:'失败'};box.querySelector('strong').textContent=arm.variant+' · '+(labels[arm.stage]??arm.stage);const line=box.querySelector('.live-files');line.title=paths.join(String.fromCharCode(10));line.textContent=paths.length?'当前审查：'+paths[0]+(paths.length>1?'（另 '+(paths.length-1)+' 个，悬停查看）':''):'当前阶段：'+(labels[arm.stage]??arm.stage);updateFileProgress(box.querySelector('.file-progress'),total,done,!total&&!['completed','failed'].includes(arm.stage));box.querySelector('.file-count').textContent='已处理 '+done+' / '+total+' 个文件 · '+(total?Math.floor(done/total*100):0)+'% · 失败 '+(arm.failedFiles??0)+' 个';}
  for(const progress of armsBox.querySelectorAll('.file-progress'))progress.classList.toggle('paused',paused);
  const current=arms[0]??active;const prUrl=current?.githubPrUrl??'';const prParts=prUrl.split('/');const prLabel=prUrl.startsWith('https://github.com/')&&prParts[5]==='pull'?prParts[3]+'/'+prParts[4]+' #'+prParts[6]:prUrl;
  document.getElementById('livePr').textContent=(current?'当前 PR：'+prLabel:'当前没有正在审查的 PR')+(run?.codeSource==='local-git-cache'?' · 代码来源：本地 Git 缓存':'');
  const total=Math.max(0,safeNum(active?.totalFiles)??0),done=Math.min(total,Math.max(0,safeNum(active?.completedFiles)??0));
  updateFileProgress(bar,total,done,Boolean(active)&&active.stage!=='reviewing');
  if(active?.stage==='reviewing'){const paths=Array.isArray(active.activeFiles)?active.activeFiles:[];files.textContent=paths.length?'当前审查文件（'+paths.length+' 个并行）：\\n'+paths.join('\\n'):'文件审查已结束，正在汇总';count.textContent='已处理 '+done+' / '+total+' 个文件 · '+(total?Math.floor(done/total*100):100)+'% · 失败 '+(active.failedFiles??0)+' 个';}
  else{files.textContent=active?.stage==='scoring'?'当前阶段：评分中':active?'正在准备 PR diff…':run?.status==='completed'?'本轮运行已结束':'暂无文件进度';count.textContent=active?.stage==='scoring'?'文件审查已结束，正在计算当前实验臂分数。':'';}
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
    const added=p.wait-priorWait;if(added>0){const barHeight=Math.max(6,added/maxWait*34);const bar=svg('rect',{x:cx-4,y:plot.y+plot.h-barHeight,width:8,height:barHeight,fill:COLORS.wait,opacity:.85});addTitle(bar,'本 checkpoint 新增 429 等待 '+duration(added));root.append(bar);}
    priorFailed=p.failed;priorWait=p.wait;
  });
  for(let i=0;i<=4;i++){const minute=maxX*i/4;const xx=plot.x+plot.w*i/4;svgText(root,xx,plot.y+plot.h+23,duration(minute*60000),{'text-anchor':'middle','font-size':11});}
  svgText(root,plot.x+plot.w/2,290,'运行耗时',{'text-anchor':'middle'});
}
function variantsFor(run){return Array.isArray(run?.variants)?run.variants:[];}
function metricsFor(variant){const overall=variant?.summary?.overall??{};const semanticScore=overall.semantic??null;const tokens=overall.totalPromptTokens==null||overall.totalCompletionTokens==null?null:overall.totalPromptTokens+overall.totalCompletionTokens+(semanticScore?.totalTokens??0);const cost=overall.totalEstimatedCostUsd==null||semanticScore&&semanticScore.estimatedCostUsd==null?null:overall.totalEstimatedCostUsd+(semanticScore?.estimatedCostUsd??0);return {precision:safeNum(semanticScore?.precision),recall:safeNum(semanticScore?.recall),balanced:safeNum(semanticScore?.balancedScore),tokens,cost,duration:safeNum(overall.totalDurationMs),overall};}
function runConfigLabel(run,variant){const settings=run.experimentSettings??{};const modelNames=Array.isArray(run.models)?run.models:[];const modelLabel=modelNames.length?(run.modelIdentitySource==='configured'?'记录模型 ':'模型 ')+modelNames.join(', '):'模型未知';const parts=[modelLabel,settings.thinking?'thinking '+settings.thinking:null,typeof settings.temperature==='number'?'T '+settings.temperature:null,typeof settings.maxTokens==='number'?'max '+settings.maxTokens:null,run.contextPolicy?'ctx '+run.contextPolicy:null,typeof run.findingConfidenceThreshold==='number'?'阈值 '+run.findingConfidenceThreshold:null,variant.name.endsWith('-no-method')?'无方法':'含方法'];return parts.filter(Boolean).join(' · ');}
function renderTuning(){
  const development=allRuns.filter(run=>run.split==='development').sort((a,b)=>String(a.startedAt??a.updatedAt??a.runId??'').localeCompare(String(b.startedAt??b.updatedAt??b.runId??'')));
  const modelNames=[...new Set(development.flatMap(run=>Array.isArray(run.models)?run.models:[]))].sort();const previousModel=tuningModelSelect.value;clear(tuningModelSelect);tuningModelSelect.append(el('option',{value:'bcilab-lite'},'bcilab-lite（默认）'));for(const model of modelNames){if(model!=='bcilab-lite')tuningModelSelect.append(el('option',{value:model},model));}tuningModelSelect.append(el('option',{value:'all'},'全部模型'));tuningModelSelect.value=[...tuningModelSelect.options].some(o=>o.value===previousModel)?previousModel:'bcilab-lite';
  const selectedModel=tuningModelSelect.value;const selectedStatus=tuningStatusSelect.value||'all';const selectedScoreMode=tuningScoreModeSelect.value||'all';
  const statusMatches=run=>selectedStatus==='all'||(selectedStatus==='legacy'?!run.status:run.status===selectedStatus);
  const modelMatches=run=>selectedModel==='all'||(Array.isArray(run.models)&&run.models.includes(selectedModel));
  const eligibleRuns=development.filter(run=>statusMatches(run)&&modelMatches(run));
  const variantNames=[...new Set(eligibleRuns.flatMap(run=>variantsFor(run).map(v=>v.name)))];const previous=tuningVariantSelect.value;clear(tuningVariantSelect);
  for(const name of variantNames)tuningVariantSelect.append(el('option',{value:name},name));
  if(!variantNames.length){const {root}=chartBase('tuningChart',900,300);root.append(svgText(root,450,150,'当前筛选条件下没有运行报告',{'text-anchor':'middle'}));clear(tuningRows);document.getElementById('tuningNote').textContent='筛选后 0 轮。可放宽模型或运行状态条件查看历史运行。';return;}
  tuningVariantSelect.value=variantNames.includes(previous)?previous:(variantNames.includes('specialized')?'specialized':variantNames[0]);
  const name=tuningVariantSelect.value;let points=eligibleRuns.map(run=>({run,variant:variantsFor(run).find(v=>v.name===name)})).filter(item=>item.variant).map(item=>({run:item.run,variant:item.variant,...metricsFor(item.variant)}));const matchingCount=points.length;if(selectedScoreMode==='scored')points=points.filter(point=>point.balanced!==null);
  document.getElementById('tuningNote').textContent='筛选后 '+matchingCount+' 轮；图表显示 '+points.length+' 轮报告，其中 '+points.filter(point=>point.balanced!==null).length+' 轮有语义分数。默认显示 development、bcilab-lite 的全部状态；当前报告每秒刷新，分数基于已完成的评测。此处仅对比结果，不会自动调优；不同 PR 子集不宜直接比较。';
  const {root,plot}=chartBase('tuningChart',900,300);if(!points.length){root.append(svgText(root,450,150,matchingCount?'筛选结果中没有语义分数':'当前实验臂暂无结果',{'text-anchor':'middle'}));clear(tuningRows);return;}
  drawYAxis(root,plot,1,v=>Math.round(v*100)+'%');if(!points.some(point=>point.balanced!==null))svgText(root,450,150,'等待语义评分，运行状态与进度持续更新',{'text-anchor':'middle'});const x=i=>points.length===1?plot.x+plot.w/2:plot.x+i/(points.length-1)*plot.w;const y=v=>plot.y+plot.h-v*plot.h;
  for(const [key,color] of [['precision',COLORS.precision],['recall',COLORS.recall],['balanced',COLORS.balanced]]){
    const valid=points.map((p,i)=>({p,i,value:p[key]})).filter(item=>item.value!==null);if(!valid.length)continue;
    if(valid.length>1)root.append(svg('polyline',{points:valid.map(item=>x(item.i)+','+y(item.value)).join(' '),fill:'none',stroke:color,'stroke-width':2}));
    for(const item of valid){const dot=svg('circle',{cx:x(item.i),cy:y(item.value),r:5,fill:color});addTitle(dot,item.p.run.runId+' · '+key+' '+pct(item.value));root.append(dot);}
  }
  points.forEach((point,index)=>svgText(root,x(index),plot.y+plot.h+22,String(index+1),{'text-anchor':'middle'}));svgText(root,plot.x+plot.w/2,290,'development run 顺序',{'text-anchor':'middle'});
  clear(tuningRows);for(const point of points){const row=el('tr');const config=cell(row,'');config.append(el('strong',{},point.run.runId),el('div',{class:'muted'},runConfigLabel(point.run,point.variant)));const state=({running:'运行中',starting:'启动中',pausing:'暂停中',paused:'已暂停',interrupted:'已中断',stalled:'心跳未更新',completed:'已完成'})[point.run.status]??point.run.status??'未知';cell(row,state);const overall=point.overall??{};cell(row,(overall.evaluatedPrCount??0)+' / '+(overall.prCount??0));cell(row,(point.run.completedPrCount??0)+' / '+(point.run.selectedPrCount??0)+' PR');cell(row,pct(point.precision));cell(row,pct(point.recall));cell(row,pct(point.balanced));cell(row,point.tokens==null?'—':point.tokens.toLocaleString());cell(row,point.cost==null?'—':'$'+point.cost.toFixed(4));cell(row,duration(point.duration));cell(row,point.run.updatedAt?new Date(point.run.updatedAt).toLocaleString():'—');tuningRows.append(row);}
}
function renderArms(run){
  const variants=variantsFor(run);const armChart=chartBase('armChart',900,370,{left:54,right:24,top:18,bottom:82});const scored=variants.map(variant=>({variant,...metricsFor(variant)}));
  if(!scored.some(item=>item.balanced!==null)){armChart.root.append(svgText(armChart.root,450,165,'没有语义分数；运行时未启用语义裁判或尚无已评分 PR',{'text-anchor':'middle'}));}else{
    const {root,plot}=armChart;drawYAxis(root,plot,1,v=>Math.round(v*100)+'%');const groupWidth=plot.w/Math.max(1,scored.length);const barWidth=Math.min(18,groupWidth*.18);const series=[['precision',COLORS.precision],['recall',COLORS.recall],['balanced',COLORS.balanced]];
    scored.forEach((item,index)=>{const center=plot.x+groupWidth*(index+.5);series.forEach(([key,color],seriesIndex)=>{const value=item[key];if(value===null)return;const h=value*plot.h;const bar=svg('rect',{x:center+(seriesIndex-1)*barWidth-barWidth/2,y:plot.y+plot.h-h,width:barWidth-2,height:h,fill:color});addTitle(bar,item.variant.name+' · '+key+' '+pct(value));root.append(bar);});armAxisLabel(root,center,plot.y+plot.h+25,item.variant.name);});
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
  const {root,plot}=chartBase('pairedChart',900,370,{left:80,right:80,top:18,bottom:95});if(variants.length<2){root.append(svgText(root,450,165,'至少需要两个实验臂',{'text-anchor':'middle'}));return;}
  const byPr=new Map();for(const [variantIndex,variant] of variants.entries())for(const pr of variant.pullRequests??[]){const score=scoreOf(pr);if(score===null||score===undefined)continue;const key=pr.githubPrUrl??pr.prId??String(pr.index??'');if(!key)continue;if(!byPr.has(key))byPr.set(key,{index:byPr.size+1,values:Array(variants.length).fill(null)});byPr.get(key).values[variantIndex]=score;}
  const pairs=[...byPr.values()].filter(item=>item.values.filter(value=>value!==null).length>=2);if(!pairs.length){root.append(svgText(root,450,165,'没有可配对的语义 PR 分数',{'text-anchor':'middle'}));return;}
  drawYAxis(root,plot,1,v=>Math.round(v*100)+'%');const x=i=>plot.x+(i/(variants.length-1))*plot.w,y=value=>plot.y+plot.h-value*plot.h;
  pairs.forEach(item=>{const values=item.values.map((value,index)=>({value,index})).filter(entry=>entry.value!==null);if(values.length>1){const line=svg('polyline',{points:values.map(entry=>x(entry.index)+','+y(entry.value)).join(' '),fill:'none',stroke:'#167d9a','stroke-width':1.2,opacity:.2});addTitle(line,'PR '+item.index+' 配对分数');root.append(line);}values.forEach(entry=>{const dot=svg('circle',{cx:x(entry.index),cy:y(entry.value),r:2.6,fill:'#167d9a',opacity:.48});addTitle(dot,'PR '+item.index+' · '+variants[entry.index].name+' · '+pct(entry.value));root.append(dot);});});
  variants.forEach((variant,index)=>armAxisLabel(root,x(index),plot.y+plot.h+25,variant.name));svgText(root,plot.x+plot.w/2,355,pairs.length+' 个 PR 的 Balanced 配对变化',{'text-anchor':'middle'});
}
function renderVariants(run){clear(variantsBody);for(const variant of variantsFor(run)){const s=variant.summary?.overall??{};const semanticScore=s.semantic??null;const row=el('tr');cell(row,variant.name);cell(row,semanticScore?pct(semanticScore.balancedScore):'位置 '+pct(s.categoryAndLocationPrecision));cell(row,semanticScore?pct(semanticScore.precision):pct(s.categoryAndLocationPrecision));cell(row,semanticScore?pct(semanticScore.recall):pct(s.categoryAndLocationRecall));cell(row,(s.evaluatedPrCount??0)+' / '+(s.prCount??0));cell(row,String(s.generatedFindings??'—'));cell(row,duration(s.totalDurationMs));cell(row,duration(s.totalRateLimitWaitMs));variantsBody.append(row);}}
function renderPrs(run){
  clear(prsBody);const headers=document.getElementById('prHeaders');clear(headers);headers.append(el('th',{scope:'col'},'PR'));const variants=variantsFor(run);for(const variant of variants)headers.append(el('th',{scope:'col'},variant.name));
  const byPr=new Map();for(const variant of variants)for(const [index,pr] of (variant.pullRequests??[]).entries()){const key=pr.githubPrUrl??pr.prId??variant.name+':'+index;if(!byPr.has(key))byPr.set(key,{url:pr.githubPrUrl,label:pr.prId,results:new Map()});byPr.get(key).results.set(variant.name,pr);}
  for(const arm of run?.activeReviews??[])if(arm.githubPrUrl&&!byPr.has(arm.githubPrUrl))byPr.set(arm.githubPrUrl,{url:arm.githubPrUrl,results:new Map()});
  document.getElementById('prResultsNote').textContent='共 '+byPr.size+' 个 PR，每个 PR 一行，横向对比 '+variants.length+' 个实验臂；点击“查看发现”查看对应结果。';
  for(const [key,item] of byPr){const row=el('tr',{'data-pr':key});const identity=el('th',{scope:'row'});const parts=item.url?.split('/')??[];const label=parts[2]==='github.com'&&parts[5]==='pull'&&parts[6]?parts[3]+'/'+parts[4]+' #'+parts[6]:item.url??String(item.label??'PR 地址缺失');const link=item.url?.startsWith('https://')?el('a',{class:'pr-identity',href:item.url,target:'_blank',rel:'noopener noreferrer'},label):el('span',{class:'pr-identity'},label);identity.append(link,el('div',{class:'pr-metric'},item.results.size+' / '+variants.length+' 臂已有结果'));row.append(identity);
    for(const variant of variants){const td=cell(row,'');const box=el('div',{class:'pr-cell','data-variant':variant.name});const pr=item.results.get(variant.name);const active=(run?.activeReviews??[]).find(arm=>arm.variant===variant.name&&arm.githubPrUrl===item.url);if(!pr){const state=({preparing:'准备中',reviewing:'审查中','awaiting-score':'等待评分',scoring:'评分中',failed:'失败'})[active?.stage]??(run?.status==='completed'?'无结果':'等待结果');box.append(el('span',{class:active?.stage==='failed'?'error':'muted'},state));}else{const sem=semantic(pr.score);box.append(el('span',{class:pr.success?'':'error'},pr.success?'成功':'失败'),el('span',{class:'pr-score'},sem?pct(sem.balancedScore):pct(pr.score?.categoryAndLocationRecall)),el('span',{class:'pr-metric'},'Findings '+(pr.findingCount??pr.findings?.length??0)),el('span',{class:'pr-metric'},'耗时 '+duration(pr.durationMs)));if(item.url){const button=el('button',{class:'pr-button',title:variant.name+' · '+label},'查看发现');button.addEventListener('click',()=>loadPr(variant.name,item.url));box.append(button);}}td.append(box);}prsBody.append(row);
  }
  if(!byPr.size){const row=el('tr');const td=cell(row,'暂无 PR 结果','empty');td.colSpan=variants.length+1;prsBody.append(row);}
}
async function loadPr(variant,prUrl){
  if(!activeRunId||!prUrl)return;detailTitle.textContent='Finding 详情 · '+variant+' · '+prUrl;clear(findingsBox);
  try{const path='/api/runs/'+encodeURIComponent(activeRunId)+'/pr?variant='+encodeURIComponent(variant)+'&pr='+encodeURIComponent(prUrl);const result=await json(path);const findings=result.findings??[];if(!findings.length){const empty=el('div',{class:'empty'},result.success?'该 PR 没有生成 Finding。':(result.errors??[]).map(e=>e.error).join('; ')||'该 PR 运行失败。');findingsBox.append(empty);return;}
    for(const finding of findings){const box=el('article',{class:'finding '+(finding.severity??'')});box.append(el('h3',{},'['+(finding.severity??'unknown')+'] '+(finding.category??finding.type??'未分类')+' · '+(finding.file??'')+':'+(finding.startLine??finding.line??'?')),el('p',{},finding.message??''));if(finding.description)box.append(el('p',{},finding.description));if(finding.code)box.append(el('code',{},finding.code));if(finding.suggestion)box.append(el('p',{},'建议：'+finding.suggestion));findingsBox.append(box);}
  }catch(error){findingsBox.append(el('div',{class:'empty error'},error.message));}
}
async function memoryAction(body){await json('/api/memory/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});await loadMemory();}
async function loadMemory(){
  try{
    const data=await json('/api/memory');clear(memoryProposals);clear(memoryEntries);
    const labels=data.episodes.flatMap(item=>item.feedback).filter(item=>item.source==='label');
    memorySummary.textContent='Playbook '+data.version+' · '+data.entries.length+' 条记忆 · '+data.proposals.filter(item=>item.status==='pending').length+' 个待处理提案 · 正确标签 '+labels.filter(item=>item.label==='correct').length+' / 错误标签 '+labels.filter(item=>item.label==='incorrect').length;
    const selectedEpisode=feedbackEpisode.value;clear(feedbackEpisode);for(const episode of data.episodes){feedbackEpisode.append(el('option',{value:episode.id},episode.id+' · '+episode.repository));}if(data.episodes.some(item=>item.id===selectedEpisode))feedbackEpisode.value=selectedEpisode;
    for(const item of data.proposals){const row=el('tr');cell(row,item.id);cell(row,item.status);cell(row,item.delta.operations.map(op=>op.type).join(', '));const actions=cell(row,'');if(item.status==='pending'){for(const [label,action] of [['应用','apply'],['拒绝','reject']]){const button=el('button',{class:'pr-button',type:'button'},label);button.addEventListener('click',()=>memoryAction({action,id:item.id}).catch(error=>{memorySummary.textContent=error.message;}));actions.append(button,document.createTextNode(' '));}}memoryProposals.append(row);}
    for(const entry of data.entries){const row=el('tr');cell(row,entry.id);cell(row,entry.category);cell(row,entry.status);cell(row,String(entry.revision));cell(row,String(entry.provenance.length));const actions=cell(row,'');if(entry.status!=='active'){const button=el('button',{class:'pr-button',type:'button'},'启用');button.addEventListener('click',()=>memoryAction({action:'activate',id:entry.id}).catch(error=>{memorySummary.textContent=error.message;}));actions.append(button);}else{const button=el('button',{class:'pr-button',type:'button'},'停用');button.addEventListener('click',()=>memoryAction({action:'deactivate',id:entry.id}).catch(error=>{memorySummary.textContent=error.message;}));actions.append(button);}memoryEntries.append(row);}
  }catch(error){memorySummary.textContent=error.message;}
}
document.getElementById('refreshMemory').addEventListener('click',()=>loadMemory());
document.getElementById('feedbackComparison').addEventListener('change',event=>{document.getElementById('feedbackLabel').disabled=event.target.value!=='dataset_label';});
document.getElementById('memoryFeedback').addEventListener('submit',async event=>{
  event.preventDefault();const form=event.currentTarget;const button=form.querySelector('button');const status=document.getElementById('feedbackStatus');button.disabled=true;status.textContent='正在比较答案并处理标签…';
  const comparison=document.getElementById('feedbackComparison').value;const findingId=document.getElementById('feedbackFinding').value.trim();
  const input={action:'feedback',episodeId:feedbackEpisode.value,id:document.getElementById('feedbackId').value.trim(),comparison,prediction:document.getElementById('feedbackPrediction').value,reference:document.getElementById('feedbackReference').value};
  if(findingId)input.findingId=findingId;if(comparison==='dataset_label')input.label=document.getElementById('feedbackLabel').value;
  try{await memoryAction(input);status.textContent='标签反馈已保存；可复用经验将生成待处理提案。';}catch(error){status.textContent=error.message;}finally{button.disabled=false;}
});
loadMemory();
runSelect.addEventListener('change',()=>loadRun());
document.getElementById('restartMode').addEventListener('change',()=>renderRestart(activeRun));
tuningVariantSelect.addEventListener('change',renderTuning);
tuningModelSelect.addEventListener('change',renderTuning);
tuningStatusSelect.addEventListener('change',renderTuning);
tuningScoreModeSelect.addEventListener('change',renderTuning);
loadRuns(false);setInterval(()=>loadRuns(true),15000);
</script>
</body>
</html>`;

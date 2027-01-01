const assert=require("node:assert/strict"),fs=require("node:fs"),p=require("node:path"),crypto=require("node:crypto");
const {chromium}=require("playwright-core"),root=p.join(__dirname,process.env.GTL_PROFILE),n=+process.env.LIB_COUNT;
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const vault=p.join(root,'vault/GlossTrail');
const hash=()=>fs.readdirSync(vault,{recursive:true}).sort().filter(f=>fs.statSync(p.join(vault,f)).isFile()).map(f=>[f,sha(fs.readFileSync(p.join(vault,f)))]);
(async()=>{
 const before=hash(),browser=await chromium.connectOverCDP('http://127.0.0.1:'+fs.readFileSync(p.join(root,'port'),'utf8').trim());
 const ctx=browser.contexts()[0],page=ctx.pages().find(x=>x.url().startsWith('app://obsidian.md'))||ctx.pages()[0],cdp=await ctx.newCDPSession(page);
 const rep={build:JSON.parse(fs.readFileSync(p.join(root,'build.json'))),host:await cdp.send('Browser.getVersion'),n,panels:[]};
 const model=JSON.parse(fs.readFileSync(p.join(__dirname,'lib1000/vault/GlossTrail/workspace/books/a7ae6e8c-5a08-5557-953a-53df4036156c.json'),'utf8'));
 const expected=model.annotations.slice().sort((a,b)=>a.locator.href.localeCompare(b.locator.href)||a.locator.range.start-b.locator.range.start||a.locator.range.end-b.locator.range.end||a.annotationId.localeCompare(b.annotationId)).map(a=>a.annotationId);
 const noteCount=(fs.readFileSync(p.join(__dirname,'lib1000/vault/GlossTrail/notes/a7ae6e8c-5a08-5557-953a-53df4036156c.md'),'utf8').match(/ob-ebook:note:start/g)||[]).length;
 let savedScroll=null;
 const paint=()=>page.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok))));
 const mem=async()=>{
   const info=await (await browser.newBrowserCDPSession()).send('SystemInfo.getProcessInfo');
   return info.processInfo.filter(x=>x.type==='renderer').map(x=>{const s=fs.readFileSync('/proc/'+x.id+'/status','utf8');return ['VmRSS','VmHWM'].map(k=>Number(s.match(new RegExp(k+':\\s+(\\d+)'))[1])/1024)});
 };
 try{
 const card=page.locator('.obe-home-library-read-target:visible').first(),trust=page.getByRole('button',{name:/trust author|trust the author/i}).first();
 if(await Promise.race([trust.waitFor({timeout:40000}).then(()=>true),card.waitFor({timeout:40000}).then(()=>false)]))await trust.click();
 await card.waitFor();await page.waitForTimeout(500);
 const t=performance.now();await card.click();
 await page.waitForFunction(n=>{window.v=app.workspace.getLeavesOfType('ob-ebook-reader')[0]?.view;return v?._v3PresentationReady&&v._v3PaintedAnnotationIds?.size===n},n,{timeout:75000,polling:100});
 await paint();rep.open=performance.now()-t;rep.openMem=await mem();
 console.log("opened",rep.open);
 await page.evaluate(()=>(v.togglePanel||v._togglePanel).call(v,"collections"));
 await cdp.send('Performance.enable');
 const metrics=async()=>Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(x=>[x.name,x.value]));
 const tab=name=>page.getByRole("tab",{name,exact:true}).first();
 for(let i=0;i<2;i++){
   await page.waitForFunction(()=>!v._v3BookmarkMenuLoading&&v.panelOpen==='bookmarks',null,{timeout:7000});
   await page.evaluate(()=>document.addEventListener('pointerdown',()=>window.t=performance.now(),{once:true,capture:true}));
   const a=await metrics();
   await tab('Notes and exports').click({timeout:12000});
   await page.waitForFunction(n=>v.panelOpen==='highlights'&&v.hlPan.querySelectorAll('.obe-hl-item').length===n,n,{timeout:30000});
   await paint();const ms=await page.evaluate(()=>performance.now()-window.t);const b=await metrics();
   const list=await page.evaluate(()=>Array.from(v.hlPan.querySelectorAll('.obe-hl-item[data-record-id]'),el=>[el.dataset.recordId,el.textContent]));
   assert.equal(new Set(list.map(i=>i[0])).size,n);
   assert.deepEqual(list.map(i=>i[0]),expected,'highlight panel source order');
   const annotations=new Map(model.annotations.map(a=>[a.annotationId,a]));
   assert.ok(list.every(([id,text])=>text.includes(annotations.get(id).excerpt.slice(0,Math.min(160,annotations.get(id).excerpt.length)))),'all visible excerpts preserved');
   const renderedNotes=await page.evaluate(()=>v.hlPan.querySelectorAll('.obe-hl-comment').length);
   assert.equal(renderedNotes,noteCount,'note previews preserved');
   const pageLabels=await page.evaluate(()=>[...v.hlPan.querySelectorAll('.obe-hl-page')].filter(x=>x.getAttribute('aria-label')).length);
   const focusedTab=await page.evaluate(()=>document.activeElement?.id===document.querySelector('button[id$=\"-tab-highlights\"]')?.id);
   const rec={ms,mem:await mem(),signature:sha(JSON.stringify(list)),layouts:b.LayoutCount-a.LayoutCount,styles:b.RecalcStyleCount-a.RecalcStyleCount,orderVerified:true,notes:renderedNotes,pageLabels,focusedTab};
   if(i===0) savedScroll=await page.evaluate(()=>{const p=v.hlPan,all=[p,...p.querySelectorAll('*')],x=all.filter(e=>e.clientHeight>30&&e.scrollHeight>e.clientHeight+40&&['auto','scroll'].includes(getComputedStyle(e).overflowY)).sort((a,b)=>b.clientHeight-a.clientHeight)[0]||p;x.scrollTop=Math.min(400,Math.max(0,x.scrollHeight-x.clientHeight));x.dispatchEvent(new Event('scroll',{bubbles:true}));return x.scrollTop});
   else rec.scrollAfterTabSwitch=await page.evaluate(()=>{const p=v.hlPan,all=[p,...p.querySelectorAll('*')],x=all.filter(e=>e.clientHeight>30&&e.scrollHeight>e.clientHeight+40&&['auto','scroll'].includes(getComputedStyle(e).overflowY)).sort((a,b)=>b.clientHeight-a.clientHeight)[0]||p;return x.scrollTop});
   rec.scrollSet=savedScroll;
   rep.panels.push(rec);console.log(rec);
   await tab("Bookmarks").click({timeout:5000});
 }
 const c=performance.now();await page.evaluate(()=>v.leaf.detach());await page.waitForFunction(()=>!app.workspace.getLeavesOfType('ob-ebook-reader').length);
 await paint();rep.close=performance.now()-c;await page.waitForTimeout(550);rep.endMem=await mem();
 assert.deepEqual(hash(),before);
 fs.writeFileSync(p.join(root,'samples.json'),JSON.stringify(rep,null,2));
 }catch(e){console.error(await page.evaluate(()=>[window.v?.panelOpen,Array.from(document.querySelectorAll('[aria-label]')).filter(e=>e.closest('.obe-view')).map(e=>e.getAttribute('aria-label')).slice(0,38)]));throw e}
 finally{await cdp.send('Browser.close').catch(()=>{});await browser.close().catch(()=>{});}
})().catch(e=>{console.error(e);process.exitCode=1});

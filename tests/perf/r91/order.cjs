const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright-core');
const root=path.join(__dirname,process.env.GTL_PROFILE);
const vault=path.join(root,"vault/GlossTrail");
function single(dir){return path.join(vault,dir,fs.readdirSync(path.join(vault,dir))[0]);}
const md=single("notes"),book=single("workspace/books");
const source=fs.readFileSync(single("library"));
const append=process.env.FREE_AREA==="1";
const seq=append?["kLast","zLast"]:["kLast","zLast","aMiddle","zFirst","zMiddle"];
const expected=append?seq:["zFirst","zMiddle","zLast","aMiddle","kLast"];let before;
let page;
const log={build:JSON.parse(fs.readFileSync(path.join(root,"build.json"))),actions:[]};
const seen=new Map(),notes=new Map();
const inspect=(what)=>{
 const b=JSON.parse(fs.readFileSync(book)),s=fs.readFileSync(md,"utf8");
 const blocks=[...s.matchAll(/<!-- ob-ebook:annotation:start annotationId="([^"]+)" -->([\s\S]*?)<!-- ob-ebook:annotation:end annotationId="\1" -->/g)];
 const positions=blocks.map(([raw,id])=>{
   const item=b.annotations.find(x=>x.annotationId===id);
   assert.equal(item.projectionState,'consistent');
   const key=item.locator.quote.exact;
   assert.ok(raw.includes(key)&&raw.includes('[↩︎](')&&raw.includes('annotation='+id));
   assert.equal(item.locator.href,key[0]+'.xhtml');
   if(notes.has(key))assert.ok(raw.includes(notes.get(key))&&raw.includes('note:start annotationId="'+id+'"')&&raw.includes('note:end annotationId="'+id+'"'));
   return key;
 });
 if(before&&seen.size===2)assert.ok(s.startsWith(before));
 assert.deepEqual(positions,expected.filter(x=>seen.has(x)));
 assert.equal(b.annotations.length,seen.size);
 assert.equal((s.match(/ob-ebook:note:start/g)||[]).length,notes.size);
 assert.ok(s.includes('Keep this untouched.'));
 assert.ok(fs.readFileSync(single('library')).equals(source));
 console.log(what,positions.join(','),notes.size);
 return positions;
};
async function ready(n){
 await page.waitForFunction(n=>{const v=app.workspace.getLeavesOfType('ob-ebook-reader')[0]?.view;
 return v?._v3PresentationReady && v._v3ActionsEnabled && !v._v3QueryError && (!n||
 (v._v3HighlightPaintProof?.complete && v._v3HighlightPaintProof.projection===v._v3Projection && v._v3PaintedAnnotationIds?.size===n && !v._v3PendingNoteSaves?.size && !v._v3NeedsHighlightPaint && !v._v3PendingMarkClear&&!v.pager.flow.querySelector('[data-obe-v3-pending-highlight]')))},n,{timeout:20000});
}
async function run(){
 const browser=await chromium.connectOverCDP('http://127.0.0.1:'+fs.readFileSync(path.join(root,'port'),'utf8').trim());
 const ctx=browser.contexts()[0];page=ctx.pages().find(p=>p.url().startsWith('app://obsidian.md'))||ctx.pages()[0];
 const cdp=await ctx.newCDPSession(page);
 try{
 const card=page.locator('.obe-home-library-read-target:visible').first();
 const trust=page.getByRole('button',{name:/trust author|trust the author/i}).first();
 if(await Promise.race([trust.waitFor({timeout:40000}).then(()=>true),card.waitFor({timeout:40000}).then(()=>false)]))await trust.click();
 await card.click({timeout:30000});await ready(0);
 console.log(await page.evaluate(()=>{window.v=app.workspace.getLeavesOfType('ob-ebook-reader')[0].view;window.statuses=[];window.popups=[];
 new MutationObserver(ms=>{for(const m of ms)for(const e of m.addedNodes) if(e.nodeType===1&&e.matches('.notice'))popups.push(e.textContent)}).observe(document.body,{childList:true,subtree:true});
 const st=v._v3Status;
 new MutationObserver(()=>{const row=[v._v3StatusKey,st.textContent,st.hidden,st.getAttribute('role'),st.getAttribute('aria-live'),st.getAttribute('aria-atomic')];if(JSON.stringify(statuses.at(-1))!==JSON.stringify(row))statuses.push(row)}).observe(st,{childList:true,attributes:true,subtree:true});
 return [v.pager.total,v.pager.flow.innerText.slice(0,220)];}));
 async function saveStep(what){const order=inspect(what);const state=await page.evaluate(()=>({statuses:statuses.splice(0),popups:popups.splice(0)}));console.log(what,JSON.stringify(state));log.actions.push({what,order,...state});}
 for(const key of seq){
 if(append&&key==="zLast"){
   fs.appendFileSync(md,"\n## Personal\nPreserve this section.\n");before=fs.readFileSync(md,'utf8');
   await page.waitForTimeout(1000);
 }
 await page.evaluate(key=>{
 const walker=document.createTreeWalker(v.pager.flow,NodeFilter.SHOW_TEXT);
 let t;while((t=walker.nextNode())&&!t.data.includes(key)){}
 if(!t)throw Error('missing '+key);
 const r=document.createRange(),s=t.data.indexOf(key);r.setStart(t,s);r.setEnd(t,s+key.length);
 v.pager.jumpToTextRange(r);getSelection().removeAllRanges();getSelection().addRange(r);
 },key);
 await page.waitForTimeout(550);
 const btn=page.locator('.obe-hl-sw[aria-label="Yellow"]:visible,.obe-hl-mobile-color-option:visible').first();
 await btn.click({timeout:5500});await ready(seen.size+1);
 const rec=JSON.parse(fs.readFileSync(book)).annotations.find(a=>a.locator.quote.exact===key);
 seen.set(key,rec.annotationId);await saveStep('add '+key);
 for(const edit of (key==='zLast'?[1,2,3]:[1])){
 const mark=page.locator('[data-obe-v3-highlight="'+rec.annotationId+'"]').first();
 await mark.evaluate(m=>m.focus({preventScroll:true}));await page.keyboard.press("Enter");
 await page.locator('.obe-hl-popup-on .obe-hl-note[role=button],.obe-hl-popup-on [aria-label="Note"],.obe-hl-popup-on [aria-label="Add note"],.obe-hl-popup-on [aria-label="Edit note"]').first().click({timeout:5000});
 const editor=page.locator('textarea.obe-cmt-input:visible').first();
 assert.equal(await editor.inputValue({timeout:5000}),notes.get(key)||'');
 const text='札记 '+key+' 🍀 '+edit;
 await editor.fill(text);await editor.press('Control+Enter');
 await editor.waitFor({state:'hidden',timeout:7000});
 await page.waitForFunction(([id,text])=>v._v3Projection?.entries?.some(e=>e.annotationId===id&&e.noteMarkdown===text),[rec.annotationId,text],{timeout:10000});
 await ready(seen.size);notes.set(key,text);await saveStep('note '+key+' '+edit);
 }
 }
 await page.evaluate(()=>v.leaf.detach());
 await page.waitForFunction(()=>!app.workspace.getLeavesOfType('ob-ebook-reader').length);
 await page.evaluate(()=>app.workspace.setActiveLeaf(app.workspace.getLeavesOfType('ob-ebook-library')[0],{focus:true}));
 await card.click({timeout:12000});await ready(seen.size);log.reopen=inspect('reopen');
 if(append){
 const id=seen.get('zLast');
 const mark=page.locator('[data-obe-v3-highlight="'+id+'"]').first();
 await mark.evaluate(m=>m.focus({preventScroll:true}));await page.keyboard.press('Enter');
 await page.locator('.obe-hl-popup-on .obe-hl-note[role=button],.obe-hl-popup-on [aria-label="Note"],.obe-hl-popup-on [aria-label="Edit note"]').first().click({timeout:5500});
 const editor=page.locator('textarea.obe-cmt-input:visible').first();
 await editor.fill('local pending draft');
 const external=fs.readFileSync(md,'utf8').replace(notes.get('zLast'),'external note 🌿');assert.ok(external.includes('external note 🌿'));
 fs.writeFileSync(md,external);
 await editor.press('Control+Enter');
 await page.waitForFunction(()=>document.body.innerText.includes('Shared note changed')||document.body.innerText.includes('Could not save the note'),null,{timeout:9000});
 assert.equal(fs.readFileSync(md,'utf8'),external);
 log.conflict=await page.evaluate(()=>({messages:document.body.innerText.split('\n').filter(s=>/Shared note changed|Could not save the note|changed externally|Save my edited text instead/.test(s)),draft:[...document.querySelectorAll('textarea')].some(e=>e.value==='local pending draft')||document.body.innerText.includes('local pending draft')}));
 console.log(log.conflict);
 assert.ok(log.conflict.draft);
 }
 fs.writeFileSync(path.join(root,'samples.json'),JSON.stringify(log,null,2));
 }catch(e){console.error(await page.evaluate(()=>[document.body.innerText.slice(-650),window.statuses,window.popups]));throw e;}
 finally{await cdp.send('Browser.close').catch(()=>{});await browser.close().catch(()=>{});}
}
run().catch(e=>{console.error(e);process.exitCode=1});

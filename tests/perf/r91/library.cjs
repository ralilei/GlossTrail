const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");

const root = path.join(__dirname, process.env.GTL_PROFILE);
const vault = path.join(root, "vault");
const noteName = "GlossTrail/notes/G4 Renderer Smoke Book.md";
const appURL = "http://127.0.0.1:" + readFileSync(path.join(root, "port"), "utf8").trim();
const dpr = Number(process.env.GTL_DPR || "2");
const turns = Number(process.env.GTL_TURNS || "3");
assert.ok([1, 2].includes(dpr) && Number.isSafeInteger(turns) && turns > 0 && turns <= 20);

async function businessFiles(parent, relative = "") {
  const output = {};
  for (const entry of await fs.readdir(path.join(parent, relative), { withFileTypes: true })) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) Object.assign(output, await businessFiles(parent, name));
    else if (entry.isFile()) output[name] = createHash("sha256").update(await fs.readFile(path.join(parent, name))).digest("hex");
  }
  return output;
}

async function main() {
  const browser = await chromium.connectOverCDP(appURL);
  const context = browser.contexts()[0];
  const page = context.pages().find(p => p.url().startsWith("app://obsidian.md")) || context.pages()[0];
  const cdp = await context.newCDPSession(page);
  const environment = await cdp.send("Browser.getVersion");
  const version = await page.title();
  console.log({ environment, version, dpr, turns });
  const results = { environment, version, dpr, turns, build: JSON.parse(await fs.readFile(path.join(root, "build.json"), "utf8")), samples: [] };
  const writeSummary = () => fs.writeFile(path.join(root, "samples.json"), JSON.stringify(results, null, 2) + "\n");
  page.on("pageerror", error => console.error("renderer", error));
  try {
    await page.bringToFront();
    const n=Number(process.env.LIB_COUNT||1000), target="a7ae6e8c-5a08-5557-953a-53df4036156c";
    const ready=()=>!!window.app?.workspace?.getLeavesOfType("ob-ebook-library")[0]?.view._g2HomeHost;
    const trust=page.getByRole("button",{name:/trust author|trust the author/i});
    if(await Promise.race([page.waitForFunction(ready,null,{timeout:65000}).then(()=>"lib"),trust.first().waitFor({timeout:65000}).then(()=>"trust")])==="trust") await trust.first().click();
    await page.waitForFunction(ready,null,{timeout:65000});
    await page.evaluate(()=>{window.lib=app.workspace.getLeavesOfType("ob-ebook-library")[0].view;});
    await page.waitForFunction(n=>lib._g2HomeSnapshot?.books.length===n && lib._g2HomeSnapshot.books.every(b=>b.source.status==="ready"),n,{polling:250,timeout:160000});
    const info=await page.evaluate(()=>{
      const rows=lib._g2HomeSnapshot.books;
      console.log(rows[0]);
      lib._g2HomeUi.restoreSession({...lib._g2HomeUi.captureSession(),mode:"grid",sort:"title"},false);lib._g2HomeUi.showLibrary();
      return [rows.length,rows.filter(b=>b.notes.status==="unknown").length,lib._g2HomeUi.captureSession().sort,lib._g2HomeUi.captureSession().mode];
    });
    console.log("start",info);
    assert.equal(info[1],n);
    if(info[2]!=="title"){
      await page.locator('[data-action="display-menu"]').click({timeout:4000});
      await page.locator('[data-menu-id="sort:title"]').click({timeout:4000});
    }
    await page.waitForTimeout(500);
    await page.locator('[data-action="filter-menu"]').click({timeout:5000});
    console.log(await page.evaluate(()=>[lib._g2HomeUi.captureSession().sort,document.querySelector(".obe-home-library-results .obe-home-library-book-title")?.textContent]));
    console.log(await page.evaluate(()=>document.body.innerText.slice(-320)));
    await page.evaluate(({n,target})=>{
      const s=lib._g2Service, calls=[],subs=[],reads={total:0,bytes:0,marker:0,books:0,notes:0,source:0};
      if(lib._g2HomeUi.captureSession().sort!=="title"||lib._g2HomeUi.captureSession().mode!=="grid")throw Error('sort');
      for(const [k,arr] of [["queryBook",calls],["subscribeBook",subs]]){
        const orig=s[k];
        s[k]=function(id,...rest){arr.push(id);return orig.call(this,id,...rest)};
        if(s[k]===orig)throw Error("sealed service");
      }
      const v=app.vault.adapter;
      for(const k of ["read","readBinary"]){
        const orig=v[k];reads[k]=0;
        v[k]=function(path,...args){
          const ret=orig.call(this,path,...args);
          if(path.startsWith("GlossTrail/")){reads[k]++;reads.total++;reads[path.endsWith("/workspace.json")?"marker":path.includes("/workspace/books/")?"books":path.endsWith(".md")?"notes":"source"]++;ret.then(txt=>{reads.bytes+=k==="readBinary"?txt.byteLength:new TextEncoder().encode(txt).length},()=>{});}
          return ret;
        };
      }
      let start=0, first=0, updates=0, last, partial=false, countChanges=0, prevNode;
      const notices=[];
      const capture=()=>{
        const node=document.querySelector("[data-library-count]");
        if (prevNode!==node) countChanges++;
        prevNode=node;
        const frame=[node?.title,node?.getAttribute('aria-label'),node?.getAttribute('aria-live'),...Array.from(document.querySelectorAll('.obe-home-library-panel [role=status],.obe-home-library-notice,.obe-home-library-state'),el=>el.innerText)];
        if (JSON.stringify(frame)!==JSON.stringify(notices.at(-1))) notices.push(frame);
      };
      window.diag=()=>({queries:calls.length,sub:subs.length,first,partial,updates,reads,title:document.querySelector("[data-library-count]")?.title,row:lib._g2HomeSnapshot.books.find(b=>b.bookId===target)?.notes,errors:lib._g2HomeSnapshot.books.filter(b=>b.notes.status!=="ready").slice(0,1).map(b=>b.notes)});
      const obs=new MutationObserver(()=>{
        if(!start||window.done||last===lib._g2HomeSnapshot)return;
        last=lib._g2HomeSnapshot; updates++;capture();
        const cards=document.querySelectorAll(".obe-home-library-results [data-book-id]");
        if(cards.length>1||cards.length&&cards[0].dataset.bookId!==target){window.done={wrong:true};return;}
        if(!first&&cards.length){first=performance.now()-start;partial=document.querySelector("[data-library-count]")?.title.includes("partial results");}
        if(!first||!last.books.every(b=>b.notes.status==="ready"))return;
        const end=performance.now()-start;
        window.done={end,notices,countChanges,...diag(),rank:calls.indexOf(target)+1,unique:new Set(calls).size,uniqueSubs:new Set(subs).size};
        obs.disconnect();
      });
      obs.observe(lib.contentEl,{childList:true,subtree:true,attributes:true});
      document.addEventListener("click",e=>{if(e.isTrusted&&!start) start=performance.now()},true);
    },{n,target});
    await cdp.send("Performance.enable");
    const metrics=async()=>Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(x=>[x.name,x.value]));
    const before=await metrics();
    await page.getByText("With notes",{exact:true}).last().click({timeout:5000});
    await page.waitForTimeout(250);
    console.log("progress",await page.evaluate(()=>diag()));
    await page.waitForFunction(()=>window.done,null,{timeout:120000,polling:250});
    const sample=await page.evaluate(()=>window.done);
    const after=await metrics();
    sample.perf=Object.fromEntries(["LayoutCount","RecalcStyleCount","LayoutDuration","RecalcStyleDuration","ScriptDuration","TaskDuration"].map(k=>[k,after[k]-before[k]]));
    console.log("done",sample);
    assert.equal(sample.title,"With notes · 1 book");
    for(const key of ["unique","uniqueSubs","queries","sub"])assert.equal(sample[key],n,key);
    assert.deepEqual(sample.row.value,{highlights:100,withNotes:30});
    assert.ok(sample.first>0&&sample.end>=sample.first);
    assert.equal(sample.rank,n);
    assert.equal(sample.partial,false);
    await page.waitForTimeout(500);
    sample.settled=await page.evaluate(()=>diag().reads);
    if(process.env.EDIT==="1"){
    const file=path.join(vault,'GlossTrail','notes',target+'.md'), original=await fs.readFile(file,'utf8');
    assert.ok(vault.startsWith(__dirname+'/l') && /^l\d+-[a-z0-9]+$/.test(process.env.GTL_PROFILE));
    const empty=original.replace(/<!-- ob-ebook:note:start [^>]*-->[\s\S]*?<!-- ob-ebook:note:end [^>]*-->\n\n/g,'');
    assert.equal((original.match(/ob-ebook:note:start/g)||[]).length,30);
    assert.equal((empty.match(/ob-ebook:note:start/g)||[]).length,0);
    const check=async tag=>{
      const d=await page.evaluate(()=>{const x=diag();return {title:x.title,row:x.row,queries:x.queries,sub:x.sub,reads:x.reads,cards:[...document.querySelectorAll(".obe-home-library-results [data-book-id]")].map(c=>c.dataset.bookId)}});
      (sample.actions??={})[tag]=d;console.log(tag,JSON.stringify(d).slice(0,420));return d;
    };
    for(const action of ['off','on']){
      await page.locator('[data-action="filter-menu"]').click({timeout:5000});
      await page.getByText('With notes',{exact:true}).last().click({timeout:5000});
      await page.waitForTimeout(350);
      const d=await check(action);assert.equal(d.queries,n);assert.equal(d.sub,n);
      if(action==='on'){assert.equal(d.title,sample.title);assert.deepEqual(d.cards,[target]);}else assert.ok(d.cards.length>1);
    }
    const wait=async (tag,bytes,count)=>{
      await fs.writeFile(file,bytes);
      await page.waitForFunction(count=>{const d=diag();return count<0 ? d.row.status==='error' : d.row.status==='ready' && d.row.value.withNotes===count && !d.title.includes('partial results')},count,{timeout:15000,polling:100});
      await page.waitForTimeout(250);
      const d=await check(tag);
      assert.deepEqual(d.cards,count===30?[target]:[]);
      if(count>=0)assert.deepEqual(d.row.value,{highlights:100,withNotes:count});
    };
    try{
      await wait('no-notes',empty,0);
      await wait('restored',original,30);
      await wait('broken',original.slice(0,original.lastIndexOf('<!-- ob-ebook:annotation:end')),-1);
      await wait('recovered',original,30);
    }finally{await fs.writeFile(file,original);}
    }
    assert.deepEqual(await businessFiles(path.join(vault,"GlossTrail")),await businessFiles(path.join(__dirname,"lib"+n+"/vault/GlossTrail")));
    console.log("verified",n*4+1,"files");
    const list=await (await browser.newBrowserCDPSession()).send('SystemInfo.getProcessInfo');
    for(const {id,type} of list.processInfo)if(type==='renderer'){
      const status=await fs.readFile('/proc/'+id+'/status','utf8');
      (sample.renderer??=[]).push(Number(status.match(/VmHWM:\s+(\d+)/)[1])/1024);
    }
    results.samples.push(sample);
    await writeSummary();
  } catch(error) { console.error(error); throw error; }
  finally { await cdp.send("Browser.close").catch(()=>{}); await browser.close().catch(()=>{}); }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

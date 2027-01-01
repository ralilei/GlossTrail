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
    const probes=await page.evaluate(()=>{
      const plugin=app.plugins.plugins.glosstrail;
      const vis=plugin._v3WorkspaceExplorerVisibility;
      const style=document.querySelector("style[data-obe-workspace-visibility]");
      if(!vis||!style||!document.body.classList.contains("obe-v3-hide-workspace"))throw Error("visibility");
      const leaves=[];app.workspace.iterateAllLeaves(l=>{leaves.push(l)});
      const obs=new MutationObserver(()=>{});
      const run=()=>{
        const t=performance.now();
        for(let i=0;i<20;i++){vis.refresh();void lib.contentEl.offsetWidth;}
        const ms=performance.now()-t;
        const m=obs.takeRecords();
        return {ms,style:m.filter(e=>e.target===style).length,root:m.filter(e=>e.attributeName==="data-obe-v3-workspace-root").length};
      };
      obs.observe(document.body,{attributes:true,attributeFilter:["data-obe-v3-workspace-root","class"]});
      obs.observe(style,{childList:true});
      run();
      const rows=Array.from({length:5},run);
      obs.disconnect();
      const pluginRoot=document.body.getAttribute("data-obe-v3-workspace-root");
      const rule=style.textContent;
      const prev=plugin.settings.showTechnicalWorkspace;
      plugin.settings.showTechnicalWorkspace=true;vis.refresh();
      const visible=!document.body.classList.contains("obe-v3-hide-workspace")&&!document.body.hasAttribute("data-obe-v3-workspace-root");
      plugin.settings.showTechnicalWorkspace=prev;vis.refresh();
      if (!visible||pluginRoot!=="GlossTrail"||style.textContent!==rule||document.body.getAttribute("data-obe-v3-workspace-root")!==pluginRoot)throw Error("bad toggle");
      return {leaves:leaves.length,rows,visible,pluginRoot};
    });
    console.log("probe",JSON.stringify(probes));results.samples.push(probes);await writeSummary();
    assert.deepEqual(await businessFiles(path.join(vault,"GlossTrail")),await businessFiles(path.join(__dirname,"lib1000/vault/GlossTrail")));
  } catch(error) { console.error(error); throw error; }
  finally { await cdp.send("Browser.close").catch(()=>{}); await browser.close().catch(()=>{}); }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

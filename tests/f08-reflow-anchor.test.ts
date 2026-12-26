import { reflowDestination } from "../src/reader-continuation";
// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
// @ts-ignore Node-only fixtures; this project intentionally has no Node ambient types.
import { readFile, mkdtemp, rm } from "node:fs/promises";
// @ts-ignore Node-only fixture path resolution.
import { fileURLToPath } from "node:url";
// @ts-ignore Node-only fixture path resolution.
import path from "node:path";
import ts from "typescript";
import { build } from "esbuild";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { JSDOM } from "jsdom";
import { combinedRuntimeSource } from "./helpers/runtime-sources";
import { visibleReaderTextPoint } from "../src/reader-ui";
import { captureV3Selection, renderG2Content } from "../src/data/g2-content-renderer";
import { buildSectionTextMap, rangeForEpubTextLocation } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION } from "../src/data/contracts";
import { READER_STYLE_KEYS } from "../src/reader-settings";
import { createReaderSettingsUi } from "../src/reader-settings-ui";

const root = fileURLToPath(new URL("../", import.meta.url));
const browserTemporary = (globalThis as any).process?.env?.F08_TEST_TMP as string | undefined;
const chromiumSandbox = (globalThis as any).process?.env?.G4_RENDERER_ALLOW_NO_SANDBOX !== "1";
let context: BrowserContext, page: Page | undefined, profile = "", browserCode = "";
const errors: string[] = [];

function actualSource(source: string): string {
  const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const functions = ["v3ReaderTextViewport", "captureV3ReflowPoint", "getV3ReflowAnchor", "applyV3ReflowPoint", "reflowV3OriginalReader", "openV3ReaderSettings",
    "buildV3ReaderPages", "v3SelectionFromRange", "v3LocatorRangeRect", "applyV3LocatorResolution",
    "suppressV3ProgrammaticScroll", "isV3ReaderMode", "readerContentReady", "v3HostIsCurrent",
    "v3CurrentResumeSelection", "v3SectionHasText", "v3SectionHasImage"];
  const variables = ["V3_PROGRAMMATIC_SCROLL_SUPPRESSION_MS"];
  return [...functions.map(name => {
    const node = file.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
    if (!node) throw new Error(`Missing actual F08 function ${name}`);
    return node.getText(file);
  }), ...variables.map(name => {
    for (const item of file.statements) if (ts.isVariableStatement(item)) {
      const node = item.declarationList.declarations.find(value => value.name.getText(file) === name);
      if (node) return `const ${node.getText(file)};`;
    }
    throw new Error(`Missing actual F08 variable ${name}`);
  })].join("\n");
}

// Explicit opt-in only: these hooks must not run for the default algorithm suite.
describe.skipIf(!browserTemporary)("F08 actual Chromium / production paginator reflow anchor", () => {
beforeAll(async () => {
  const temporary = browserTemporary;
  if (!temporary) throw new Error("Set F08_TEST_TMP to this job's existing private tmp directory");
  const source = combinedRuntimeSource;
  const entry = `
import { reflowDestination } from './src/reader-continuation';
import { visibleReaderTextPoint } from './src/reader-ui';
import { Paginator } from './src/reader-layout/paginator';
import { resolveReaderTheme } from './src/reader-layout/preferences';
import { observeVisibleEpubPlates } from './src/reader-plate-paint';
import { captureV3Selection } from './src/data/g2-content-renderer';
import { buildSectionTextMap, rangeForEpubTextLocation } from './src/anchor';
import { EPUB_TEXT_NORMALIZATION } from './src/data/contracts';
import { READER_STYLE_KEYS } from './src/reader-settings';
const V3_VIEW_TYPE = 'ob-ebook-reader';
const uiText = value => value;
const v3ReaderIcon = () => {};
const clearFoundIn = () => {}, markFoundIn = () => {};
const buildV3ReaderTocPanel = () => {}, rebuildV3ChapterProgress = () => {}, renderV3SemanticReturn = () => {};
const updateV3ReaderPageUI = () => {};
const jumpV3ReaderSection = () => { throw Error('F08 fixture does not model chapter navigation'); };
const renderV3HighlightMarks = async () => new Set(), refreshV3BookmarksPanel = async () => {}, buildV3ContentsHighlights = () => {};
const beginV3ReaderReflowVeil = () => () => {};
const recordV3OpeningException = (_reader,error) => { throw error; };
const prepareV3ReaderOverlay = () => true, claimV3ReaderOverlay = () => true, releaseV3ReaderOverlay = () => {};
const applyReaderOverlayTheme = () => {};
let settingsOptions, reader, baseline, activeBuilds = 0, maxBuilds = 0, builds = [], metricSamples = [], holdBuild = false, enteredBuild, releaseBuild;
const createReaderSettingsUi = options => {
  settingsOptions = options;
  const element = document.createElement('div'); element.style.position='absolute'; options.root.append(element);
  return { element, show:()=>true, refresh:()=>{}, dispose:()=>element.remove(), requestClose:()=>true };
};
${actualSource(source)}
function sdkDom() {
  HTMLElement.prototype.empty = function() { this.replaceChildren(); };
  HTMLElement.prototype.createDiv = function(className='') { const el=document.createElement('div');el.className=className;this.append(el);return el; };
  HTMLElement.prototype.addClass = function(...names) { this.classList.add(...names); };
  HTMLElement.prototype.removeClass = function(...names) { this.classList.remove(...names); };
  HTMLElement.prototype.toggleClass = function(name,value) { this.classList.toggle(name,value); };
}
const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
async function settle() { await frame(); await frame(); }
function resolution(sectionIndex, paragraph) {
  const href=reader._v3Sections[sectionIndex].sourceHref;
  const section=reader.pager.flow.querySelector('section[data-section-index="'+sectionIndex+'"]');
  const map=buildSectionTextMap(section,href,undefined,EPUB_TEXT_NORMALIZATION);
  const marker='F08-CH'+(sectionIndex+1)+'-P'+String(paragraph).padStart(2,'0');
  const offset=map.text.indexOf(marker);if(offset<0)throw Error('Missing disposable marker '+marker);
  return {status:'exact',payload:{sectionIndex,href,start:offset,end:offset}};
}
function pointVisible(point) {
  const section=reader.pager.flow.querySelector('section[data-section-index="'+point.payload.sectionIndex+'"]');
  if(!section)return false;
  const map=buildSectionTextMap(section,point.payload.href,undefined,EPUB_TEXT_NORMALIZATION);
  const range=rangeForEpubTextLocation(map,point.payload.start,point.payload.end), rect=v3LocatorRangeRect(range), clip=reader.pager.clip.getBoundingClientRect();
  return !!rect && rect.right>clip.left+.5 && rect.left<clip.right-.5 && rect.bottom>clip.top+.5 && rect.top<clip.bottom-.5;
}
function snapshot() {
  const point=captureV3ReflowPoint(reader), map=point&&buildSectionTextMap(reader.pager.flow.querySelector('section[data-section-index="'+point.payload.sectionIndex+'"]'),point.payload.href,undefined,EPUB_TEXT_NORMALIZATION);
  return {font:reader.plugin.settings.fontSize,line:reader.plugin.settings.lineHeight,mode:reader.plugin.settings.readMode,
    spread:reader.pager.spread,total:reader.pager.total,point,neighborhood:point?map.text.slice(point.payload.start,point.payload.start+96):null,
    anchorVisible:pointVisible(baseline),baseline,builds:builds.slice(),maxBuilds,metricSamples:metricSamples.slice(),
    intent:reader._v3IntentToken,token:reader._v3Token,closing:!!reader._v3Closing,writes:reader.plugin.writes,
    assets:JSON.stringify(reader.plugin.assets)};
}
async function init({width=390,height=644,mode='pages'}={}) {
  sdkDom();
  const root=document.createElement('div');root.className='obe-reader-v2';root.style.cssText='width:'+width+'px;height:'+(height+104)+'px;position:relative;display:flex;flex-direction:column;';
  const area=document.createElement('div');area.className='obe-area';area.style.cssText='width:'+width+'px;height:'+height+'px;min-height:0;flex:none;display:flex;';root.append(area);document.body.append(root);
  const settings={fontSize:18,lineHeight:1.8,fontFamily:'georgia',readMode:mode,columns:'1',maxLineCh:0,textAlign:'left',vAlign:'top',firstLineIndent:'legacy',theme:'light',einkMode:false,v3DataEnabled:true,pageTurnAnimation:false};
  const sections=[1,2].map(chapter=>({sourceHref:'OPS/c'+chapter+'.xhtml',label:'F08 Chapter '+chapter,nodes:[{kind:'element',tag:'h1',children:[{kind:'text',text:'F08 CHAPTER '+chapter}]},...Array.from({length:40},(_,index)=>({kind:'element',tag:'p',children:[{kind:'text',text:'F08-CH'+chapter+'-P'+String(index+1).padStart(2,'0')+' 自制回归原文，用于验证字号、行距与排版变化后保留同一原文邻域。'}]}))]}));
  const plugin={settings,writes:{settings:0,state:0,book:0,note:0},assets:{readingState:'rev7:c2:491',book:'original',notes:'original',source:'disposable-original'},saveAll:async()=>{plugin.writes.settings++;},_getV3LocalReadingStats:()=>null};
  const unexpected=()=>{plugin.writes.state++;throw Error('Presentation attempted a reading-state write');};
  const session={currentGeneration:1,currentBookId:'f08-disposable-book',isCurrent:g=>g===session.currentGeneration,markReadingStateDirty:unexpected,saveReadingState:unexpected,resolveLocator:unexpected};
  reader={plugin,contentEl:root,containerEl:root,areaEl:area,pager:new Paginator(),_v3Token:1,_v3BookId:session.currentBookId,_v3Session:session,_v3Sections:sections,_v3IntentToken:1,_v3LayoutNavigation:null,_hideHlPopup:()=>{},applyVars:()=>{metricSamples.push({setting:settings.fontSize,dom:reader.pager.flow?getComputedStyle(reader.pager.flow).fontSize:null});}};
  reader.leaf={view:reader};
  const actualBuild=reader.pager.build.bind(reader.pager);
  reader.pager.build=async(...args)=>{
    activeBuilds++;maxBuilds=Math.max(maxBuilds,activeBuilds);
    const input={font:args[2].fontSize,line:args[2].lineHeight,intent:reader._v3IntentToken};builds.push(input);
    try { const result=await actualBuild(...args); if(holdBuild){holdBuild=false;enteredBuild();await new Promise(resolve=>{releaseBuild=resolve;});}return result; }
    finally {activeBuilds--;}
  };
  await buildV3ReaderPages(reader,reader._v3Token,sections);
  const target=resolution(1,12); if(!applyV3ReflowPoint(reader,target))throw Error('Fixture target unavailable');
  await settle();baseline=captureV3ReflowPoint(reader);if(!baseline||baseline.payload.sectionIndex!==1)throw Error('Fixture must start in chapter two');
  openV3ReaderSettings(reader);return snapshot();
}
async function apply(patch) { await settingsOptions.applyPreferences(patch);await settle();return snapshot(); }
async function sequence(patches,pause=0) { const samples=[];for(const patch of patches){samples.push(await apply(patch));if(pause)await new Promise(resolve=>setTimeout(resolve,pause));}return {samples,final:snapshot()}; }
window.__f08={init,apply,sequence,snapshot,
  closeSettings:()=>settingsOptions.onClosed(),
  openSettings:()=>openV3ReaderSettings(reader),
  resize:async(width)=>{
    reader.contentEl.style.width=reader.areaEl.style.width=width+'px';
    await reflowV3OriginalReader(reader);await settle();return snapshot();
  },
  holdNext:()=>{holdBuild=true;return new Promise(resolve=>{enteredBuild=resolve;});},release:()=>releaseBuild?.(),
  newNavigation:async(sectionIndex,paragraph)=>{reader._v3IntentToken++;const target=resolution(sectionIndex,paragraph);reader._v3LayoutNavigation={hostToken:reader._v3Token,session:reader._v3Session,generation:reader._v3Session.currentGeneration,intentToken:reader._v3IntentToken,kind:'locator',resolution:target};applyV3ReflowPoint(reader,target);await settle();baseline=target;return snapshot();},
  retire:kind=>{if(kind==='close')reader._v3Closing=true;else if(kind==='owner')reader._v3Token++;else reader._v3Session.currentGeneration++;},
};
`;
  const bundled = await build({ stdin: { contents: entry, resolveDir: root, sourcefile: "f08-browser-fixture.js" }, bundle: true, write: false,
    alias: { obsidian: path.join(root, "tests/helpers/obsidian-vitest-stub.ts") },
    platform: "browser", format: "iife", target: "chrome120", logLevel: "silent" });
  browserCode = bundled.outputFiles[0].text;
  profile = await mkdtemp(path.join(temporary, "f08-chromium-"));
  context = await chromium.launchPersistentContext(profile, { headless: true, chromiumSandbox, viewport: { width: 1000, height: 1000 } });
}, 30_000);
afterEach(async () => { await page?.close(); page = undefined; });
afterAll(async () => { await context?.close(); if (profile) await rm(profile, { recursive: true, force: true }); });
async function fixture(options = {}) {
  errors.length = 0; page = await context.newPage();page.on("pageerror", error => errors.push(error.message));
  await page.setContent("<!doctype html><html><head><meta charset='utf-8'></head><body style='margin:0'></body></html>");
  await page.addStyleTag({ content: await readFile(path.join(root, "styles.css"), "utf8") });
  await page.addScriptTag({ content: browserCode });
  const before = await page.evaluate(options => (window as any).__f08.init(options), options);
  expect(before.anchorVisible).toBe(true); expect(before.point.payload.sectionIndex).toBe(1); return before;
}

  it("preserves the original passage through strictly serial single 18→19 and consecutive 19→12 settings", async () => {
    const before = await fixture();
    const result = await page!.evaluate(() => (window as any).__f08.sequence([{fontSize:19},...Array.from({length:7},(_,i)=>({fontSize:18-i}))]));
    expect(result.samples[0].anchorVisible, JSON.stringify(result)).toBe(true);
    expect(result.samples.every((sample: any) => sample.anchorVisible), JSON.stringify(result)).toBe(true);
    expect(result.final.font).toBe(12); expect(result.final.maxBuilds).toBe(1);
    expect(result.final.assets).toBe(before.assets); expect(result.final.writes).toMatchObject({state:0,book:0,note:0});
    expect(errors).toEqual([]);
  }, 30_000);

  it("preserves the original character after text-width changes and narrower/wider reader surfaces", async () => {
    const before = await fixture({ width: 960 });
    const result = await page!.evaluate(async () => {
      const f = (window as any).__f08;
      const { samples } = await f.sequence([60, 90, 70].map(maxLineCh => ({ maxLineCh })));
      f.closeSettings();
      for (const width of [740, 590, 780, 960, 1000, 650, 960]) samples.push(await f.resize(width));
      f.openSettings();
      samples.push(await f.apply({ maxLineCh: 80 }));
      return samples;
    });
    for (const [index, sample] of result.entries()) {
      expect(sample.anchorVisible, `layout ${index}: ${sample.neighborhood}`).toBe(true);
      expect(sample.assets).toBe(before.assets);
      expect(sample.writes).toMatchObject({state:0,book:0,note:0});
    }
    expect(errors).toEqual([]);
  }, 30_000);
});

// Algorithm evidence only, NOT browser layout or Native evidence. Each UTF-16
// character occupies a deterministic slot; smaller fonts increase page capacity.
// Geometry is derived from current layout and DOM Range boundaries, never from
// the expected anchor/result. The real capture, restoration, build queue and
// settings callback choose the resulting page.
const modelWindows: JSDOM[] = [];
let modelFunctions = new Map<string, string>();
function productionFunction(name: string, bindings: Record<string, unknown> = {}): any {
  const text = modelFunctions.get(name);
  if (!text) throw Error(`Missing production function ${name}`);
  return new Function(...Object.keys(bindings), `return (${text});`)(...Object.values(bindings));
}

async function paginationModel(realSettingsUi = false, initialAnchor = 1500) {
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true }); modelWindows.push(dom);
  const win = dom.window, doc = win.document;
  const root = doc.createElement("div"), area = doc.createElement("div");root.append(area);doc.body.append(root);
  let hostWidth = 100;
  Object.defineProperty(area, "clientWidth", { get: () => hostWidth });
  (area as any).empty = () => area.replaceChildren();
  const text = "0123456789".repeat(100);
  const sections = [1, 2, 3].map(index => ({sourceHref:`OPS/c${index}.xhtml`,text,nodes:[{kind:"element" as const,tag:"p" as const,children:[{kind:"text" as const,text}]}]}));
  let capacity = 100, activeBuilds = 0, maxBuilds = 0, settingsOptions: any;
  let paintedSpread: number | null = null, canMeasureText = true;
  let hold: null | { entered: () => void; promise: Promise<void>; release: () => void } = null;
  const builds: any[] = [], captures: any[] = [], jumps: number[] = [], metrics: any[] = [];
  const tripwire = () => { throw Error("Presentation attempted a knowledge/position write"); };
  const writes = {settings:0};
  const settings = {fontSize:18,lineHeight:1.8,fontFamily:"georgia",readMode:"pages",columns:"1",maxLineCh:0,textAlign:"left",vAlign:"top",firstLineIndent:"legacy",theme:"light",einkMode:false};
  const session = {currentGeneration:1,currentBookId:"f08-model-book",isCurrent:(generation:number)=>generation===session.currentGeneration,
    resolveLocator:tripwire,saveReadingState:tripwire,markReadingStateDirty:tripwire};
  const pager: any = {spread:0,total:30,sw:100,cols:1,scrollMode:false,builtWidth:100,
    _spreadOffset:()=>pager.spread*pager.sw,
    currentBlockIndex:()=>Math.floor(pager.spread*capacity/1000),spreadForBlock:(block:number)=>Math.floor(block*1000/capacity),
    jumpTo:(spread:number)=>{pager.spread=Math.max(0,Math.min(spread,pager.total-1));if(pager.scrollMode)pager.clip.scrollTop=pager.spread*100;jumps.push(pager.spread);return [pager.spread,pager.total];},
    get currentPct(){return pager.spread/Math.max(1,pager.total-1);},
  };
  const reader: any = {contentEl:root,areaEl:area,pager,_v3Sections:sections,_v3BookId:session.currentBookId,_v3Session:session,
    _v3Token:1,_v3IntentToken:1,_v3LayoutNavigation:null,_hideHlPopup:()=>{},
    plugin:{settings,saveAll:async()=>{writes.settings++;},_getV3LocalReadingStats:()=>null},
    applyVars:()=>metrics.push({setting:settings.fontSize,layoutFont:pager.layoutFont,capacity}),
  };
  const rect = (left:number,top=10,width=98,height=20) => ({left,right:left+width,top,bottom:top+height,width,height,x:left,y:top,toJSON:()=>({})});
  function rangeRects(range: Range) {
    const node=range.startContainer;
    if(!canMeasureText || node.nodeType!==3)return [];
    const ordinal=Number(node.parentElement?.closest("section")?.getAttribute("data-section-index"));
    if(!Number.isSafeInteger(ordinal))return [];
    const start=ordinal*1000+range.startOffset, end=ordinal*1000+range.endOffset;
    if(end<=start)return [];
    if(pager.scrollMode)return [rect(1,start/capacity*100-pager.clip.scrollTop,98,Math.max(1,(end-start)/capacity*100))];
    const first=Math.floor(start/capacity),last=Math.floor((end-1)/capacity);
    return Array.from({length:last-first+1},(_,index)=>rect((first+index-(paintedSpread ?? pager.spread)*pager.cols)*100+1));
  }
  Object.defineProperty(win.Range.prototype,"getClientRects",{configurable:true,value:function(this:Range){return rangeRects(this);}});
  Object.defineProperty(win.Range.prototype,"getBoundingClientRect",{configurable:true,value:function(this:Range){return rangeRects(this)[0]||rect(0,0,0,0);}});
  pager.build = async () => {
    activeBuilds++;maxBuilds=Math.max(maxBuilds,activeBuilds);
    try {
      capacity=Math.round(hostWidth*(18/settings.fontSize)**2*(1.8/settings.lineHeight)*(settings.maxLineCh?settings.maxLineCh/60:1));
      pager.builtWidth=hostWidth;
      pager.layoutFont=settings.fontSize;pager.cols=settings.columns==="2"?2:1;pager.sw=100*pager.cols;
      pager.scrollMode=settings.readMode==="scroll";
      pager.clip=doc.createElement("div");pager.flow=doc.createElement("div");pager.clip.append(pager.flow);area.append(pager.clip);
      pager.clip.getBoundingClientRect=()=>rect(0,0,100*pager.cols,100);
      paintedSpread=null;
      pager.flow.getBoundingClientRect=()=>rect(pager.scrollMode?0:-(paintedSpread ?? pager.spread)*pager.sw,0);
      Object.defineProperty(pager.clip,"clientHeight",{value:100});
      Object.defineProperty(pager.clip,"scrollHeight",{value:Math.ceil(3000/capacity*100)});
      pager.clip.scrollTo=({top,behavior}:ScrollToOptions)=>{
        expect(behavior).toBe("instant");pager.clip.scrollTop=top ?? pager.clip.scrollTop;
      };
      renderG2Content(pager.flow,sections);pager.total=Math.ceil(3000/capacity/pager.cols);pager.spread=0;
      builds.push({font:settings.fontSize,capacity,intent:reader._v3IntentToken});
      const waiting=hold;hold=null;if(waiting){waiting.entered();await waiting.promise;}
      return [0,pager.total];
    } finally {activeBuilds--;}
  };
  const noop=()=>{};
  const suppress=productionFunction("suppressV3ProgrammaticScroll",{window:win,V3_PROGRAMMATIC_SCROLL_SUPPRESSION_MS:0});
  const selection=productionFunction("v3SelectionFromRange",{captureV3Selection});
  const capture=productionFunction("captureV3ReflowPoint",{
    v3ReaderTextViewport:productionFunction("v3ReaderTextViewport"),v3CurrentResumeSelection:()=>null,
    visibleReaderTextPoint:(flow:HTMLElement,clip:HTMLElement)=>{const result=visibleReaderTextPoint(flow,clip);captures.push({font:settings.fontSize,layoutFont:pager.layoutFont,capacity});return result;},v3SelectionFromRange:selection});
  const getAnchor=productionFunction("getV3ReflowAnchor",{captureV3ReflowPoint:capture});
  const geometry=productionFunction("v3LocatorRangeRect");
  const common={buildSectionTextMap,rangeForEpubTextLocation,EPUB_TEXT_NORMALIZATION,v3LocatorRangeRect:geometry,
    suppressV3ProgrammaticScroll:suppress,updateV3ReaderPageUI:noop,jumpV3ReaderSection:tripwire};
  const applyLocator=productionFunction("applyV3LocatorResolution",common);
  const applyPoint=productionFunction("applyV3ReflowPoint",{...common,applyV3LocatorResolution:applyLocator});
  const hostCurrent=productionFunction("v3HostIsCurrent");
  const buildPages=productionFunction("buildV3ReaderPages",{suppressV3ProgrammaticScroll:suppress,recordV3OpeningException:(_reader:any,error:unknown)=>{throw error;},
    v3HostIsCurrent:hostCurrent,rebuildV3ChapterProgress:noop,renderV3SemanticReturn:noop,applyV3LocatorResolution:applyLocator,
    jumpV3ReaderSection:tripwire,updateV3ReaderPageUI:noop});
  const reflow=productionFunction("reflowV3OriginalReader",{reflowDestination,
    readerContentReady:productionFunction("readerContentReady",{isV3ReaderMode:productionFunction("isV3ReaderMode",{V3_VIEW_TYPE:"ob-ebook-reader"})}),
    getV3ReflowAnchor:getAnchor,v3HostIsCurrent:hostCurrent,clearFoundIn:noop,beginV3ReaderReflowVeil:()=>noop,
    buildV3ReaderPages:buildPages,applyV3LocatorResolution:applyLocator,applyV3ReflowPoint:applyPoint,
    suppressV3ProgrammaticScroll:suppress,updateV3ReaderPageUI:noop,buildV3ReaderTocPanel:noop,markFoundIn:noop,
    renderV3HighlightMarks:async()=>{},refreshV3BookmarksPanel:noop,buildV3ContentsHighlights:noop});
  const openSettings=productionFunction("openV3ReaderSettings",{
    prepareV3ReaderOverlay:()=>true,v3HostIsCurrent:hostCurrent,releaseV3ReaderOverlay:noop,claimV3ReaderOverlay:()=>true,
    createReaderSettingsUi:(options:any)=>{settingsOptions=options;return realSettingsUi?createReaderSettingsUi(options):{element:root,show:()=>true,refresh:noop,dispose:noop};},
    READER_STYLE_KEYS,uiText:(value:string)=>value,v3ReaderIcon:noop,applyReaderOverlayTheme:noop,resolveReaderTheme:()=>({}),reflowV3OriginalReader:reflow,getV3ReflowAnchor:getAnchor});
  const point=(global:number)=>({status:"exact",payload:{sectionIndex:Math.floor(global/1000),href:`OPS/c${Math.floor(global/1000)+1}.xhtml`,start:global%1000,end:global%1000}});
  const globalOf=(value:any)=>value.payload.sectionIndex*1000+value.payload.start;
  function snapshot(anchor=initialAnchor) {
    const current=capture(reader),first=pager.scrollMode?pager.clip.scrollTop/100*capacity:pager.spread*pager.cols*capacity;
    // Round-trip scroll pixels/UTF-16 units may differ by machine epsilon,
    // e.g. 1500 becomes 1500.0000000000002; this is far below one character.
    return {point:current,global:current&&globalOf(current),anchorVisible:anchor+1e-9>=first&&anchor<first+capacity*pager.cols,
      first,capacity,font:settings.fontSize,maxBuilds,builds:builds.slice(),captures:captures.slice(),metrics:metrics.slice(),jumps:jumps.slice(),settingsWrites:writes.settings};
  }
  await buildPages(reader,1,sections);expect(applyPoint(reader,point(initialAnchor))).toBe(true);openSettings(reader);
  return {reader,pager,session,settings,sections,capture,applyPoint,openSettings,reflow,snapshot,point,globalOf,
    paintSpread:(spread:number)=>{paintedSpread=spread;},
    hideTextGeometry:()=>{canMeasureText=false;},
    closeSettings:()=>settingsOptions.onClosed(),
    buildWithCurrentPreferences:()=>buildPages(reader,reader._v3Token,sections),
    resize:async(width:number)=>{hostWidth=width;await reflow(reader);return snapshot();},
    apply:async(patch:Record<string,unknown>)=>{await settingsOptions.applyPreferences(patch);return snapshot();},
    holdNext:()=>{let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(resolve=>{entered=resolve;}),promise=new Promise<void>(resolve=>{release=resolve;});hold={entered,promise,release};return {ready,release};},
    navigate:(global:number,sameIntent=false)=>{if(!sameIntent)reader._v3IntentToken++;const resolution=point(global);reader._v3LayoutNavigation={hostToken:reader._v3Token,session,generation:session.currentGeneration,intentToken:reader._v3IntentToken,kind:"locator",resolution};expect(applyPoint(reader,resolution)).toBe(true);},
  };
}

describe("F08 deterministic pagination ports / actual production anchor algorithm",()=>{
  beforeAll(async()=>{
    const source=combinedRuntimeSource;
    const file=ts.createSourceFile("main.js",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    modelFunctions=new Map(file.statements.filter(ts.isFunctionDeclaration).filter(node=>node.name).map(node=>[node.name!.text,node.getText(file)]));
  });
  afterEach(()=>{for(const dom of modelWindows.splice(0))dom.window.close();});
  it("captures the old paged viewport when the native clip resizes first", () => {
    const viewport = productionFunction("v3ReaderTextViewport");
    const clip = { getBoundingClientRect: () => ({left:0,right:820,top:0,bottom:390,width:820,height:390}) };
    const flow = { style: { left: "26px" }, scrollLeft: 12,
      getBoundingClientRect: () => ({ left: 26 + 12 - 1_170_000 }) };
    const pager = { clip, flow, sw: 390, builtHeight: 680, total: 3200, spread: 3000,
      _spreadOffset: () => 1_170_000 };
    expect(viewport(pager).getBoundingClientRect()).toMatchObject({ left: 0, right: 390, width: 390, height: 680 });
  });

  it("settles the accepted layout when the settings presentation retires during the rebuild", async () => {
    const f = await paginationModel();
    let presentation = true;
    const held = f.holdNext();
    const reflow = f.reflow(f.reader, () => presentation);
    await held.ready;
    presentation = false;
    held.release();
    await reflow;
    expect(f.snapshot().anchorVisible).toBe(true);
  });

  it("does not apply an old anchor after the publication changes during layout", async () => {
    const f = await paginationModel(), held = f.holdNext(), pending = f.apply({fontSize:19});
    await held.ready;
    const jumped = f.snapshot().jumps.length;
    f.reader._v3Sections = f.sections.slice();
    held.release();
    await pending;
    expect(f.snapshot().jumps).toHaveLength(jumped);
  });

  it("keeps the original UTF-16 passage through strictly serial 18→19 and 19→12",async()=>{
    const f=await paginationModel();expect(f.snapshot().global).toBe(1500);
    const samples=[];
    for(const fontSize of [19,18,17,16,15,14,13,12])samples.push(await f.apply({fontSize}));
    expect(samples[0].anchorVisible).toBe(true);
    expect(f.snapshot().maxBuilds).toBe(1);
    expect(samples.every(sample=>sample.anchorVisible),JSON.stringify(samples.map(({font,global,capacity,anchorVisible})=>({font,global,capacity,anchorVisible})))).toBe(true);
    // The port's font metrics change only during build, not when preferences are
    // assigned. This red/green case isolates ratcheting from style-before-capture.
    expect(samples[0].metrics[0]).toMatchObject({setting:19,layoutFont:18,capacity:100});
    expect(f.snapshot().settingsWrites).toBe(8);
  });

  it.each([0, 2])("keeps the same passage in reverse and at serial pause=%ims",async pause=>{
    const f=await paginationModel();
    for(const fontSize of [12,13,14,15,16,17,18,19,24,30,36,30,24,19,12]){
      const current=await f.apply({fontSize});expect(current.anchorVisible,JSON.stringify(current)).toBe(true);
      if(pause)await new Promise(resolve=>setTimeout(resolve,pause));
    }
    expect(f.snapshot().maxBuilds).toBe(1);
  });

  it("uses the real settings pump to coalesce queued clicks without changing the origin",async()=>{
    const f=await paginationModel(true),ui=f.reader._v3SettingsUi;
    const plus=ui.element.querySelector('[aria-label="Increase font size"]') as HTMLButtonElement;
    const minus=ui.element.querySelector('[aria-label="Decrease font size"]') as HTMLButtonElement;
    plus.click();await ui.whenSettled();expect(f.settings.fontSize).toBe(19);expect(f.snapshot().anchorVisible).toBe(true);
    const held=f.holdNext();minus.click();await held.ready;
    for(let index=0;index<6;index++)minus.click();
    held.release();await ui.whenSettled();
    expect(f.settings.fontSize).toBe(12);expect(f.snapshot().anchorVisible).toBe(true);
    expect(f.snapshot().builds.map(item=>item.font)).toEqual([18,19,18,12]);
    expect(f.snapshot().maxBuilds).toBe(1);expect(ui.element.querySelector('[role="alert"]')).toBeNull();
    ui.dispose();
  });

  it("retains canonical text across line height, text width, columns and scroll/page changes",async()=>{
    const f=await paginationModel();
    for(const patch of [{fontSize:19},{lineHeight:1.4},{lineHeight:2.1},{maxLineCh:70},{maxLineCh:90},
      {columns:"2"},{columns:"1"},{readMode:"scroll"},{fontSize:12},{lineHeight:1.8},{readMode:"pages"}]){
      const current=await f.apply(patch);expect(current.anchorVisible,JSON.stringify(current)).toBe(true);
    }
    expect(f.snapshot().maxBuilds).toBe(1);
  });

  it.each([[1000, 936], [1500, 1404]])("keeps source point %i across sidebar open, drag and window resizing",async(initialAnchor, pageEdge)=>{
    const f=await paginationModel(false, initialAnchor);
    for (const maxLineCh of [90, 80, 70]) {
      expect((await f.apply({maxLineCh})).anchorVisible).toBe(true);
    }
    expect(f.snapshot().global).toBe(pageEdge); // The leading edge can be in the preceding chapter.
    f.closeSettings();
    for (const width of [86, 72, 82, 100, 132, 76, 100]) {
      const current=await f.resize(width);
      expect(current.anchorVisible,`width=${width}, first=${current.first}, capacity=${current.capacity}`).toBe(true);
    }
    expect(f.snapshot().settingsWrites).toBe(3);

    f.navigate(2500);
    const newPassage=f.snapshot().global;
    expect(newPassage).toBeGreaterThan(2000);
    await f.resize(80);
    expect(f.snapshot(newPassage).anchorVisible).toBe(true);
    expect(f.snapshot().anchorVisible).toBe(false);
  });

  it("reuses the point if a second resize queues against a partly rebuilt clip",async()=>{
    const f=await paginationModel();
    await f.apply({maxLineCh:70}); f.closeSettings();
    const held=f.holdNext(), first=f.resize(72);
    await held.ready;
    expect(f.snapshot().global).toBe(0); // build() has reset the spread before restoring the point.
    const second=f.resize(86);
    held.release(); await Promise.all([first,second]);
    expect(f.snapshot().anchorVisible).toBe(true);
    expect(f.snapshot().maxBuilds).toBe(1);
  });

  it("captures the accepted next chapter before the page-turn transform paints it",async()=>{
    const f=await paginationModel();
    await f.apply({maxLineCh:0}); f.closeSettings();
    f.reader._v3IntentToken++;
    f.pager.jumpTo(20); f.paintSpread(19);
    f.reader._v3LayoutNavigation={kind:"spread",spread:20,intentToken:f.reader._v3IntentToken};
    // Logical page 20 starts at chapter 3; the old transform still paints page 19 in chapter 2.
    expect(f.globalOf(f.capture(f.reader))).toBe(2000);
    await f.resize(90);
    expect(f.snapshot(2000).anchorVisible).toBe(true);
    expect(f.snapshot(1900).anchorVisible).toBe(false);
  });

  it.each([0, 1, -1])("preserves the accepted proportion when no glyph or page-start block is proven (%i)",async block=>{
    const f=await paginationModel(); f.closeSettings();
    f.hideTextGeometry();
    f.pager.currentBlockIndex=()=>f.pager.spread ? block : 0;
    const initial=f.snapshot();
    expect(initial.point).toBeNull();
    const held=f.holdNext(), first=f.resize(72);
    await held.ready;
    expect(f.pager.spread).toBe(0); // The in-flight body cannot provide a valid fallback.
    const second=f.resize(86);
    held.release(); await Promise.all([first,second]);
    expect(f.snapshot().jumps.slice(initial.jumps.length)).toEqual([21, 18]);
    expect(f.snapshot().maxBuilds).toBe(1);
  });

  it("carries a proven page-start block through overlapping resizes", async () => {
    const f = await paginationModel();
    f.closeSettings(); f.hideTextGeometry();
    // Old column 10 contains the first fragment of the second chapter.
    f.pager.jumpTo(10);
    expect(f.pager.currentBlockIndex()).toBe(1);
    const initial = f.snapshot();
    const held = f.holdNext(), first = f.resize(72);
    await held.ready;
    const next = f.resize(86);
    held.release(); await Promise.all([first, next]);
    expect(f.snapshot().jumps.slice(initial.jumps.length)).toEqual([13, 11]);
    expect(f.snapshot().maxBuilds).toBe(1);
  });

  it("keeps single-spread fallback at page zero as available columns change", async () => {
    const f = await paginationModel();
    f.closeSettings(); f.hideTextGeometry();
    await f.resize(3100);
    expect(f.pager.total).toBe(1); expect(f.pager.spread).toBe(0);
    f.settings.columns = "2";
    await f.resize(89);
    expect(f.pager.cols).toBe(2); expect(f.pager.total).toBeGreaterThan(1);
    expect(f.pager.spread).toBe(0);
  });

  it("keeps the scroll fallback near its known block when glyph geometry is unavailable", async () => {
    const f = await paginationModel();
    await f.apply({readMode:"scroll"});
    f.closeSettings(); f.hideTextGeometry(); f.reader._v3ReflowAnchor = null;
    f.pager.currentBlockIndex = () => 1;
    await f.resize(86);
    expect(f.pager.scrollMode).toBe(true);
    expect(f.pager.spread).toBe(11); expect(f.pager.clip.scrollTop).toBe(1100);
  });

  it("replays a later search occurrence on queued layout without a second position write", async () => {
    const f = await paginationModel();
    f.settings.lineHeight = 2.1;
    const rebuild = f.buildWithCurrentPreferences();
    f.navigate(2783);
    const before = f.snapshot(2783);
    expect(before.anchorVisible).toBe(true);
    await rebuild;
    const after = f.snapshot(2783);
    expect(after.anchorVisible).toBe(true);
    expect(after.first).not.toBe(before.first);
    expect(after.settingsWrites).toBe(0);
  });

  it("does not capture provisional page zero after newer navigation invalidates a queued resize's point",async()=>{
    const f=await paginationModel();
    await f.apply({maxLineCh:70}); f.closeSettings();
    const held=f.holdNext(), first=f.resize(72);
    await held.ready;
    f.navigate(2440);
    f.pager.spread=0; // Model the pending build initializing the spread before reapplying navigation.
    const second=f.resize(86);
    held.release(); await Promise.all([first,second]);
    expect(f.snapshot(2440).anchorVisible).toBe(true);
    expect(f.snapshot().anchorVisible).toBe(false);
  });

  it("uses the current text after a free scroll within the same spread",async()=>{
    const f=await paginationModel();
    await f.apply({readMode:"scroll"}); f.closeSettings();
    const spread=f.pager.spread, intent=f.reader._v3IntentToken;
    f.pager.clip.scrollTop+=25;
    const newPassage=f.snapshot().global;
    expect(newPassage).toBe(1525);
    expect(f.pager.spread).toBe(spread);
    await f.resize(80);
    expect(f.snapshot(newPassage).anchorVisible).toBe(true);
    expect(f.snapshot().anchorVisible).toBe(false);
    expect(f.reader._v3IntentToken).toBe(intent);
  });

  it.each([false,true])("discards the owner-local origin after locator navigation (same intent=%s)",async sameIntent=>{
    const f=await paginationModel();await f.apply({fontSize:19});f.navigate(2500,sameIntent);
    const target=f.snapshot().global;expect(target).toBe(2430);
    for(const fontSize of [18,17,16,15,14,13,12]){
      await f.apply({fontSize});expect(f.snapshot(target).anchorVisible).toBe(true);
    }
    expect(f.snapshot().global).toBeGreaterThan(2000);
  });

  it.each([false,true])("lets locator completion during layout beat the origin (same intent=%s)",async sameIntent=>{
    const f=await paginationModel(),held=f.holdNext();
    const applying=f.apply({fontSize:19});await held.ready;f.navigate(2500,sameIntent);held.release();await applying;
    expect(f.snapshot(2500).anchorVisible).toBe(true);expect(f.snapshot().global).toBe(2430);
    await f.apply({fontSize:18});expect(f.snapshot(2430).anchorVisible).toBe(true);
  });

  it.each(["closing","host","generation","session","settings-owner"])("does not apply a captured origin after %s retires during layout",async kind=>{
    const f=await paginationModel(),held=f.holdNext(),applying=f.apply({fontSize:19});await held.ready;
    const before=f.snapshot().jumps.length;
    if(kind==="closing")f.reader._v3Closing=true;
    else if(kind==="host")f.reader._v3Token++;
    else if(kind==="generation")f.session.currentGeneration++;
    else if(kind==="session")f.reader._v3Session={...f.session};
    else f.reader._v3SettingsUi={refresh:()=>{}};
    held.release();await applying;expect(f.snapshot().jumps).toHaveLength(before);
  });

  it("keeps the same original passage across distinct settings sessions, including after a resize",async()=>{
    const f=await paginationModel();await f.apply({fontSize:19});
    expect(f.snapshot().global).toBe(1440);
    f.closeSettings();f.openSettings(f.reader);
    expect((await f.apply({fontSize:18})).anchorVisible).toBe(true);
    f.closeSettings();
    expect((await f.resize(86)).global).toBe(1462);
    f.openSettings(f.reader);
    const restored=await f.apply({maxLineCh:70});
    expect(restored.anchorVisible).toBe(true);
    expect(restored.global).toBe(1500);
  });

  it("invalidates the owner-local origin when the publication sections identity changes",async()=>{
    const f=await paginationModel();await f.apply({fontSize:19});
    f.reader._v3Sections=f.sections.slice();
    await f.apply({fontSize:18});
    expect(f.snapshot(1440).anchorVisible).toBe(true);expect(f.snapshot().global).toBe(1400);
  });

  it("does not rebuild for theme preferences and retains the existing origin",async()=>{
    const f=await paginationModel();await f.apply({fontSize:19});
    const count=f.snapshot().builds.length;
    await f.apply({theme:"dark",einkMode:false});
    expect(f.snapshot().builds).toHaveLength(count);
    await f.apply({fontSize:12});expect(f.snapshot().anchorVisible).toBe(true);
  });

  it("retains the original origin across a failed settings save and retry",async()=>{
    const f=await paginationModel(),save=f.reader.plugin.saveAll;
    f.reader.plugin.saveAll=async()=>{throw Error("fixture-save-failure");};
    await expect(f.apply({fontSize:19})).rejects.toThrow("fixture-save-failure");
    expect(f.snapshot().anchorVisible).toBe(true);
    f.reader.plugin.saveAll=save;await f.apply({fontSize:19});await f.apply({fontSize:12});
    expect(f.snapshot().anchorVisible).toBe(true);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as mainSource } from "./helpers/runtime-sources";
import { Paginator } from "../src/reader-layout/paginator";
import { visibleReaderTextPoint } from "../src/reader-ui";
import { captureV3Selection, renderG2Content } from "../src/data/g2-content-renderer";
import { buildSectionTextMap, rangeForEpubTextLocation } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION, epubImagePointHints, okResult } from "../src/data/contracts";
import { visibleEpubImagePoint } from "../src/reader-image-position";
import type { PublicationContentSection } from "../src/data/publication-contracts";

const file=ts.createSourceFile("main.js",mainSource,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
function declaration(name:string){const node=file.statements.find((item):item is ts.FunctionDeclaration=>ts.isFunctionDeclaration(item)&&item.name?.text===name);if(!node)throw Error(`Missing ${name}`);return node.getText(file);}
function paginatorSource(){for(const statement of file.statements)if(ts.isVariableStatement(statement)){const node=statement.declarationList.declarations.find(item=>item.name.getText(file)==="Paginator");if(node)return `const ${node.getText(file)};`;}throw Error("Missing Paginator");}
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
const fixtureCleanup:Array<()=>void>=[],geometryCleanup:Array<()=>void>=[];
afterEach(()=>{for(const cleanup of fixtureCleanup.splice(0))cleanup();for(const restore of geometryCleanup.splice(0))restore();document.body.replaceChildren();vi.restoreAllMocks();});

function fixture(origin=7,imageOnly=false){
  const root=document.createElement("main"),area=document.createElement("div"),clip=document.createElement("div"),flow=document.createElement("div");
  clip.append(flow);area.append(clip);root.append(area);document.body.append(root);
  (flow as any).removeClass=(...names:string[])=>flow.classList.remove(...names);
  (flow as any).toggleClass=(name:string,enabled:boolean)=>flow.classList.toggle(name,enabled);
  const longText=Array.from({length:120},(_,index)=>`LONG-${String(index+1).padStart(3,"0")} `+"自制唯一原文邻域".repeat(4)).map(value=>value.padEnd(45,"。")).join("");
  const sections:PublicationContentSection[]=[{sourceHref:"OPS/first.xhtml",text:longText,nodes:[
    {kind:"element" as const,tag:"h1" as const,children:[{kind:"text" as const,text:"START"}]},
    {kind:"element" as const,tag:"p" as const,children:[{kind:"text" as const,text:longText}]},
    {kind:"element" as const,tag:"p" as const,children:[{kind:"text" as const,text:"EN-ANCHOR after the long paragraph"}]},
    {kind:"element" as const,tag:"table" as const,children:[{kind:"element" as const,tag:"tbody" as const,children:Array.from({length:40},(_,index)=>({kind:"element" as const,tag:"tr" as const,children:[{kind:"element" as const,tag:"td" as const,children:[{kind:"text" as const,text:`ROW-${index+1}`}]}]}))}]},
    {kind:"element" as const,tag:"p" as const,children:[{kind:"text" as const,text:"MIXED-END"}]},
  ]},{sourceHref:"OPS/second.xhtml",text:"SECOND-END",nodes:[{kind:"element" as const,tag:"h1" as const,children:[{kind:"text" as const,text:"SECOND-END"}]}]}];
  if(imageOnly)sections[0]={sourceHref:"OPS/first.xhtml",text:"",nodes:[{kind:"element",tag:"p",children:[{kind:"image",alt:"",src:"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/R0cAAAAASUVORK5CYII=",imageCfiPath:"/6/2!/4/2/2",...{epubPresentation:{image:"illustration"}}}]}]};
  renderG2Content(flow,sections);
  const saves:any[]=[],actions:Promise<unknown>[]=[],statuses:any[]=[],captureInputs:any[]=[];
  let reader:any;
  const stateSaves=vi.fn((target:any,reason:string,navigationToken:number)=>saves.push({reason,navigationToken,spread:target.pager.spread,selection:api.v3CurrentResumeSelection(target)}));
  const bindings={visibleReaderTextPoint,captureV3Selection,buildSectionTextMap,rangeForEpubTextLocation,EPUB_TEXT_NORMALIZATION,visibleEpubImagePoint,epubImagePointHints,
    g2Context:()=>({operationId:"return-lifecycle",generation:1,signal:new AbortController().signal}),
    scheduleV3ReadingPositionSave:stateSaves,setV3ReaderStatus:(...args:any[])=>statuses.push(args),
    hideFootnoteReturn:()=>{},showFootnoteReturn:()=>{},showV3NavigationChrome:()=>{},updateV3ReaderPageUI:()=>{},
    invokeV3UiAction:(action:()=>Promise<unknown>)=>{actions.push(Promise.resolve(action()));},
    uiText:(key:string,...args:unknown[])=>key.replace(/\{(\d+)\}/g,(_all,index)=>String(args[Number(index)])),
  };
  const names=["v3SectionHasText","v3SectionHasImage","v3SelectionFromRange","v3ReaderTextViewport","v3CurrentResumeSelection","captureV3SemanticOrigin",
    "v3SemanticNavigationTarget","v3SameSelector","v3HostIsCurrent","v3IntentIsCurrent","makeV3IntentToken",
    "stopV3SemanticReturnTimer","clearV3SemanticReturn","currentV3SemanticReturn","pauseV3SemanticReturnBudget","resumeV3SemanticReturnBudget",
    "scheduleV3SemanticReturnExpiry","cancelV3SemanticReturnRequest","finishV3SemanticReturnRequest","v3SemanticReturnLabel","renderV3SemanticReturn",
    "commitV3SemanticReturn","popV3SemanticReturn","canActivateV3SemanticReturn","returnV3ReaderNavigation","v3NavigationRecord","v3NavigationRecordIsCurrent",
    "jumpV3ReaderSection","navigateV3ReaderLocator","v3NavigationFeedbackKey","applyV3LocatorResolution","v3LocatorRangeRect","saveV3ReadingPosition"];
  // Only Range/element geometry and Session publication I/O are ports. Capture,
  // block search, semantic history, locator application and navigation are real
  // source. This is deterministic algorithm evidence, not a browser/Native run.
  const api:any=Function(...Object.keys(bindings),"Paginator",`${names.map(declaration).join("\n")}\nfunction suppressV3ProgrammaticScroll(_reader,action){return action();}\nreturn {Paginator,${names.join(",")}};`)(...Object.values(bindings),Paginator);
  const pager=new api.Paginator();Object.assign(pager,{flow,clip,spread:origin,total:25,sw:100,cols:1,scrollMode:false,_vAlign:"top"});
  const session:any={currentGeneration:1,currentBookId:"return-fixture",navigation:0,isCurrent:(generation:number)=>generation===session.currentGeneration,
    recordNavigation:vi.fn(()=>++session.navigation),isNavigationCurrent:()=>true,
    captureLocator:vi.fn(async(selected:any)=>{captureInputs.push(structuredClone(selected));const {sourceId:_source,generation:_generation,purpose:_purpose,...payload}=selected.payload;return okResult("return-lifecycle",{kind:"epub-text",payload});}),
    resolveLocator:vi.fn(async(locator:any)=>okResult("return-lifecycle",{status:"exact",payload:{sectionIndex:sections.findIndex(section=>section.sourceHref===locator.payload.href),href:locator.payload.href,start:locator.payload.range.start,end:locator.payload.range.end}})),
  };
  reader={pager,areaEl:area,contentEl:root,_v3Sections:sections,_v3Session:session,_v3BookId:session.currentBookId,_v3BookDocument:{source:{sha256:"a".repeat(64)}},_v3Token:1,_v3IntentToken:0,_v3ReturnLayoutVersion:1,plugin:{settings:{}},_v3Closing:false};
  let paintedSpread:number|null=null,geometryEnabled=true;
  const rect=(column:number,width=98)=>({left:(column-(paintedSpread??pager.spread))*100+1,right:(column-(paintedSpread??pager.spread))*100+1+width,top:10,bottom:30,width,height:20,x:(column-(paintedSpread??pager.spread))*100+1,y:10,toJSON:()=>({})});
  clip.getBoundingClientRect=()=>({left:0,right:100,top:0,bottom:100,width:100,height:100,x:0,y:0,toJSON:()=>({})});
  flow.getBoundingClientRect=()=>({left:-(paintedSpread??pager.spread)*100,right:(25-(paintedSpread??pager.spread))*100,top:0,bottom:100,width:2500,height:100,x:-(paintedSpread??pager.spread)*100,y:0,toJSON:()=>({})});
  Object.defineProperties(area,{clientWidth:{value:100},clientHeight:{value:100}});area.getBoundingClientRect=()=>clip.getBoundingClientRect();
  const long=flow.querySelector("p")!,longNode=long.firstChild!,capacity=Math.ceil(longText.length/14);
  const position=new Map<Node,number>();
  for(const text of Array.from(flow.querySelectorAll("h1,p,td"))){
    const content=text.textContent||"";position.set(text.firstChild!,content==="SECOND-END"?24:content==="MIXED-END"?23:content.startsWith("EN-ANCHOR")?13:content.startsWith("ROW-")?16+Math.floor((Number(content.slice(4))-1)/5):0);
    const column=position.get(text.firstChild!)!;
    text.getBoundingClientRect=()=>rect(column,text===long&&!imageOnly?14*100-2:98);
  }
  for(const section of Array.from(flow.querySelectorAll("section")))section.getBoundingClientRect=()=>rect(section.getAttribute("data-section-index")==="1"?24:0);
  // Image resume now requires actual image fragments, not the section's union box.
  // Supply that geometry port without weakening the Return/forward assertions.
  const image=flow.querySelector("img");
  if(image)Object.defineProperties(image,{complete:{value:true},naturalWidth:{value:1},naturalHeight:{value:1},
    getClientRects:{value:()=>[rect(0)] as unknown as DOMRectList}});
  const rangeRects=function(this:Range){
    if(!geometryEnabled)return [];
    const column=position.get(this.startContainer);if(column===undefined||this.endContainer!==this.startContainer||this.endOffset<=this.startOffset)return [];
    const first=column+(this.startContainer===longNode?Math.floor(this.startOffset/capacity):0),last=column+(this.startContainer===longNode?Math.floor((this.endOffset-1)/capacity):0);
    return Array.from({length:last-first+1},(_,index)=>rect(first+index));
  };
  for(const [name,implementation]of [["getClientRects",rangeRects],["getBoundingClientRect",function(this:Range){return rangeRects.call(this)[0]||rect(-100,0);}]] as const){
    const previous=Object.getOwnPropertyDescriptor(Range.prototype,name);
    Object.defineProperty(Range.prototype,name,{configurable:true,value:implementation});
    geometryCleanup.push(()=>{if(previous)Object.defineProperty(Range.prototype,name,previous);else Reflect.deleteProperty(Range.prototype,name);});
  }
  const f={api,reader,pager,session,flow,sections,long,longNode,capacity,stateSaves,saves,captureInputs,statuses,
    settle:async()=>{while(actions.length)await Promise.all(actions.splice(0));await Promise.resolve();},
    visible:()=>visibleReaderTextPoint(flow,clip),paintAs:(spread:number|null)=>{paintedSpread=spread;},geometry:(enabled:boolean)=>{geometryEnabled=enabled;},
  };fixtureCleanup.push(()=>api.clearV3SemanticReturn(reader));return f;
}

describe("RETURN-3244 actual capture and semantic Return lifecycle",()=>{
  it.each([7,21])("captures visible text rather than the next legacy block at spread %i",async spread=>{
    const f=fixture(spread),point=f.visible()!,expected=f.api.v3SelectionFromRange(f.reader,point,"resume");
    expect(expected).not.toBeNull();expect(f.pager.currentBlockIndex()).toBeGreaterThanOrEqual(1);
    const before=f.pager.spread,origin=await f.api.captureV3SemanticOrigin(f.reader);
    expect(origin.originalPage).toBe(before+1);
    expect(origin.locator.payload.range).toEqual(expected.payload.range);
    expect(origin.locator.payload.quote).toEqual(expected.payload.quote);
    expect(f.pager.spread).toBe(before);expect(f.stateSaves).not.toHaveBeenCalled();expect(f.session.resolveLocator).not.toHaveBeenCalled();
  });

  it.each([7,21])("A(%i)→TOC1→TOC25 returns to A and forward to the actual departure without reflow",async spread=>{
    const f=fixture(spread),initial=f.api.v3SelectionFromRange(f.reader,f.visible(),"resume");
    expect(f.api.jumpV3ReaderSection(f.reader,0,null)).toBe(true);await f.settle();
    const entry=f.api.currentV3SemanticReturn(f.reader);expect(entry.originalPage).toBe(spread+1);
    expect(f.api.jumpV3ReaderSection(f.reader,1,null)).toBe(true);await f.settle();
    expect(f.api.currentV3SemanticReturn(f.reader)).toBe(entry);expect(f.api.v3SemanticReturnLabel(f.reader,entry).text).toBe(String(spread+1));expect(f.pager.spread).toBe(24);
    expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:true});
    expect(f.pager.spread).toBe(spread);expect(f.reader._v3ReturnPhase).toBe("forward");
    expect(f.saves.at(-1).selection.payload.range).toEqual(initial.payload.range);
    expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:true});expect(f.pager.spread).toBe(24);
    expect(f.reader._v3ReturnPhase).toBe("back");expect(f.api.currentV3SemanticReturn(f.reader)).toBe(entry);
    expect(f.saves.map(save=>save.reason)).toEqual(["toc","toc","return","return"]);expect(f.reader._v3ReturnLayoutVersion).toBe(1);
  });

  it("samples the accepted logical page rather than an older transform animation frame",()=>{
    const f=fixture(13),expected=f.api.v3SelectionFromRange(f.reader,f.visible(),"resume");
    // Independently observe the settled target before exposing an old paint
    // frame. The next legacy block is NOT the expected point on this page either.
    f.paintAs(7);const oldFrame=f.api.v3SelectionFromRange(f.reader,f.visible(),"resume");
    expect(oldFrame.payload.range).not.toEqual(expected.payload.range);
    const selected=f.api.v3CurrentResumeSelection(f.reader);
    expect(selected.payload.range).toEqual(expected.payload.range);expect(selected.payload.quote).toEqual(expected.payload.quote);
    expect(f.pager.spread).toBe(13);expect(f.stateSaves).not.toHaveBeenCalled();
  });

  it("lets a newer accepted navigation beat a late Return resolution without consuming history or saving the stale target",async()=>{
    const f=fixture();f.api.jumpV3ReaderSection(f.reader,0,null);await f.settle();f.api.jumpV3ReaderSection(f.reader,1,null);await f.settle();
    const entry=f.api.currentV3SemanticReturn(f.reader),resolve=f.session.resolveLocator.getMockImplementation()!,held=deferred<any>();
    f.session.resolveLocator.mockImplementationOnce(()=>held.promise);
    const returning=f.api.returnV3ReaderNavigation(f.reader);
    await vi.waitFor(()=>expect(f.session.resolveLocator).toHaveBeenCalledOnce());
    expect(f.api.jumpV3ReaderSection(f.reader,0,null)).toBe(true);await f.settle();
    held.resolve(await resolve(entry.locator));expect(await returning).toMatchObject({ok:false,reason:"stale"});
    expect(f.pager.spread).toBe(0);expect(f.api.currentV3SemanticReturn(f.reader)).toBe(entry);
    expect(f.reader._v3ReturnPhase).toBe("back");expect(f.reader._v3ReturnForward).toBeNull();expect(f.saves.map(save=>save.reason)).toEqual(["toc","toc","toc"]);
  });

  it.each(["closing","host-token","session","generation","book"])("rejects Return completion after %s retirement",async change=>{
    const f=fixture();f.api.jumpV3ReaderSection(f.reader,0,null);await f.settle();f.api.jumpV3ReaderSection(f.reader,1,null);await f.settle();
    const entry=f.api.currentV3SemanticReturn(f.reader),resolve=f.session.resolveLocator.getMockImplementation()!,held=deferred<any>();
    f.session.resolveLocator.mockImplementationOnce(()=>held.promise);const returning=f.api.returnV3ReaderNavigation(f.reader);
    await vi.waitFor(()=>expect(f.session.resolveLocator).toHaveBeenCalledOnce());
    if(change==="closing")f.reader._v3Closing=true;
    else if(change==="host-token")f.reader._v3Token++;
    else if(change==="session")f.reader._v3Session={...f.session};
    else if(change==="generation")f.session.currentGeneration++;
    else f.reader._v3BookId="new-book";
    held.resolve(await resolve(entry.locator));expect(await returning).toMatchObject({ok:false,reason:"stale"});
    expect(f.pager.spread).toBe(24);expect(f.saves.map(save=>save.reason)).toEqual(["toc","toc"]);
    expect(f.api.currentV3SemanticReturn(f.reader)).toBeNull();
  });

  it("does not let an older asynchronous origin overwrite the newer intent's committed history",async()=>{
    const f=fixture(),capture=f.session.captureLocator.getMockImplementation()!,held=deferred<any>();
    f.session.captureLocator.mockImplementationOnce(()=>held.promise);
    f.api.jumpV3ReaderSection(f.reader,0,null);const oldSelection=f.api.v3SelectionFromRange(f.reader,f.visible(),"resume");
    // The first capture froze page8 before this jump, but has not committed yet.
    const captured=f.session.captureLocator.mock.calls[0][0];expect(captured.payload.range.start).not.toBe(oldSelection.payload.range.start);
    f.api.jumpV3ReaderSection(f.reader,1,null);
    await vi.waitFor(()=>expect(f.api.currentV3SemanticReturn(f.reader)?.originalPage).toBe(1));
    const latest=f.api.currentV3SemanticReturn(f.reader);
    held.resolve(await capture(captured));await f.settle();
    expect(f.api.currentV3SemanticReturn(f.reader)).toBe(latest);expect(latest.originalPage).toBe(1);expect(f.pager.spread).toBe(24);
    expect(f.saves.map(save=>save.reason)).toEqual(["toc","toc"]);
  });

  it("retains Return when departure capture is unavailable without resolving or writing",async()=>{
    const f=fixture();f.api.jumpV3ReaderSection(f.reader,0,null);await f.settle();f.api.jumpV3ReaderSection(f.reader,1,null);await f.settle();
    const entry=f.api.currentV3SemanticReturn(f.reader),sections=f.reader._v3Sections;f.reader._v3Sections=[];
    expect(await f.api.captureV3SemanticOrigin(f.reader)).toBeNull();expect(f.saves).toHaveLength(2);
    expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:false,reason:"capture-failed"});
    expect(f.session.resolveLocator).not.toHaveBeenCalled();expect(f.pager.spread).toBe(24);expect(f.api.currentV3SemanticReturn(f.reader)).toBe(entry);expect(f.saves).toHaveLength(2);
    f.reader._v3Sections=sections;expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:true});expect(f.pager.spread).toBe(7);
  });

  it("keeps the no-Range fallback read-only and retains history if target geometry cannot be applied",async()=>{
    const f=fixture();f.api.jumpV3ReaderSection(f.reader,0,null);await f.settle();f.api.jumpV3ReaderSection(f.reader,1,null);await f.settle();
    const entry=f.api.currentV3SemanticReturn(f.reader);f.geometry(false);
    const previous = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects")!;
    Object.defineProperty(Range.prototype, "getClientRects", {configurable:true, value:undefined});
    try {
      const selected=f.api.v3CurrentResumeSelection(f.reader);
      expect(selected).toMatchObject({format:"epub",payload:{href:"OPS/second.xhtml",purpose:"resume",range:{unit:"utf16"}}});expect(f.saves).toHaveLength(2);
      expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:false});
      expect(f.pager.spread).toBe(24);expect(f.api.currentV3SemanticReturn(f.reader)).toBe(entry);expect(f.reader._v3ReturnPhase).toBe("back");expect(f.saves).toHaveLength(2);
    } finally {
      Object.defineProperty(Range.prototype, "getClientRects", previous);
    }
    f.geometry(true);expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:true});expect(f.pager.spread).toBe(7);
  });

  it("does not substitute an arbitrary approximate text location for a semantic Return",async()=>{
    const f=fixture();f.api.jumpV3ReaderSection(f.reader,0,null);await f.settle();f.api.jumpV3ReaderSection(f.reader,1,null);await f.settle();
    const entry=f.api.currentV3SemanticReturn(f.reader);
    f.session.resolveLocator.mockResolvedValueOnce(okResult("return-lifecycle",{status:"approximate",reason:"anchor-context-not-found",
      payload:{href:entry.locator.payload.href,sectionIndex:0,start:entry.locator.payload.range.start,end:entry.locator.payload.range.end}}));
    expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:false,reason:"approximate"});
    expect(f.pager.spread).toBe(24);expect(f.api.currentV3SemanticReturn(f.reader)).toBe(entry);expect(f.reader._v3ReturnPhase).toBe("back");expect(f.saves).toHaveLength(2);
  });

  it.each(["unproven glyph", "provisional flow", "detached flow"])("does not submit a resume snapshot for %s", async cause => {
    const f = fixture(24);
    expect(f.api.v3CurrentResumeSelection(f.reader)?.payload.href).toBe("OPS/second.xhtml");
    if (cause === "unproven glyph") f.geometry(false);
    else if (cause === "provisional flow") f.reader._v3LayoutInProgress = true;
    else f.flow.remove();
    const record = f.api.v3NavigationRecord(f.reader, "page");
    f.reader._v3PositionAttempt = { record };
    f.session.captureLocator.mockResolvedValueOnce({ ok: false, error: { code: "unexpected-capture" } });
    expect(await f.api.saveV3ReadingPosition(f.reader, record, Promise.resolve())).toBe(false);
    expect(f.session.captureLocator).not.toHaveBeenCalled();
    expect(f.reader._v3PositionAttempt.selection).toBeUndefined();
    expect(f.statuses.map(args => args[1])).toEqual(["Could not capture reading position"]);
  });

  it("preserves the existing explicit image-only chapter approximate fallback and forward return",async()=>{
    const f=fixture(0,true);
    expect((await f.api.captureV3SemanticOrigin(f.reader))?.locator.payload.cfi).toBe("epubcfi(/6/2!/4/2/2@50:0)");
    expect(f.saves).toHaveLength(0);
    f.api.jumpV3ReaderSection(f.reader,1,null);await f.settle();const entry=f.api.currentV3SemanticReturn(f.reader);
    expect(entry.originalPage).toBe(1);expect(entry.locator.payload.quote).toMatchObject({exact:"",prefix:"",suffix:""});
    const {cfi:_cfi,sectionFingerprint:_fingerprint,...legacyPayload}=entry.locator.payload;
    f.reader._v3ReturnHistory=[{...entry,locator:{kind:"epub-text",payload:legacyPayload}}];
    f.session.resolveLocator.mockResolvedValueOnce(okResult("return-lifecycle",{status:"approximate",reason:"image-only-chapter-resume",payload:{href:"OPS/first.xhtml",sectionIndex:0,scope:"chapter"}}));
    expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:true});expect(f.pager.spread).toBe(0);expect(f.reader._v3ReturnPhase).toBe("forward");
    expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:true});expect(f.pager.spread).toBe(24);expect(f.saves.map(save=>save.reason)).toEqual(["toc","return"]);
  });

  it("retains Return on a failed locator result and permits a later successful retry",async()=>{
    const f=fixture();f.api.jumpV3ReaderSection(f.reader,0,null);await f.settle();f.api.jumpV3ReaderSection(f.reader,1,null);await f.settle();
    const entry=f.api.currentV3SemanticReturn(f.reader);
    f.session.resolveLocator.mockResolvedValueOnce(okResult("return-lifecycle",{status:"missing"}));
    expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:false,reason:"missing"});
    expect(f.pager.spread).toBe(24);expect(f.api.currentV3SemanticReturn(f.reader)).toBe(entry);expect(f.saves).toHaveLength(2);
    expect(await f.api.returnV3ReaderNavigation(f.reader)).toMatchObject({ok:true});expect(f.pager.spread).toBe(7);expect(f.saves.at(-1).reason).toBe("return");
  });
});

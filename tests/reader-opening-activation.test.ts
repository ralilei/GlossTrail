import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as mainSource, extractRuntimeClassMethod } from "./helpers/runtime-sources";
import { isStableId, okResult } from "../src/data/contracts";
import { createWorkspacePaths } from "../src/data/v3-paths";

const file=ts.createSourceFile("main.js",mainSource,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
function declaration(name:string){const node=file.statements.find((item):item is ts.FunctionDeclaration=>ts.isFunctionDeclaration(item)&&item.name?.text===name);if(!node)throw Error(`Missing ${name}`);return node.getText(file);}
function method(className:string,name:string){return extractRuntimeClassMethod(file,className,name);}
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
const microtasks=async()=>{for(let index=0;index<12;index++)await Promise.resolve();};
afterEach(()=>{document.body.replaceChildren();vi.restoreAllMocks();});

const routeFunctions=["beginV3OrdinaryLeafRoute","settleV3OrdinaryLeafRoute","publishV3ReaderRoute","retireV3ReaderRoute","captureV3ReaderSource"];
function ordinary(){
  const pending=deferred<void>(),layout=deferred<any>(),notices:string[]=[];
  const markdown={view:{containerEl:document.createElement("div")}},leaf:any={containerEl:document.createElement("div")};
  const session:any={currentBookId:"book-1",currentGeneration:1,isCurrent:(generation:number):boolean=>generation===session.currentGeneration};
  const workspace:any={containerEl:document.createElement("div"),activeLeaf:markdown,getLeavesOfType:()=>[],getLeaf:()=>leaf};
  const plugin:any={settings:{v3DataEnabled:true},_v3RuntimeState:{enabled:true},_readerUiRoute:0,_g2Readers:new Set(),app:{workspace}};
  const reader:any={plugin,leaf,_v3BookId:"book-1",_v3Token:1,_v3Session:session,_v3LayoutReady:layout.promise,getViewType:()=>"v3-reader",_v3Closing:false};
  leaf.view=reader;
  workspace.setActiveLeaf=vi.fn((selected:any)=>{workspace.activeLeaf=selected;});
  workspace.revealLeaf=vi.fn(async(selected:any)=>{workspace.activeLeaf=selected;});
  leaf.loadIfDeferred=vi.fn(async()=>{});
  // Model the SDK's activation request explicitly, separately from plugin
  // revealLeaf. An async active:true request may apply when its hook settles.
  leaf.setViewState=vi.fn(async(state:any)=>{
    if(state.active)workspace.activeLeaf=leaf;
    await pending.promise;
    if(state.active)workspace.activeLeaf=leaf;
  });
  const bindings={isMobileHost:()=>false,V3_VIEW_TYPE:"v3-reader",recordV3Diagnostic:()=>{},beginV3ReaderLoading:()=>{},disposeV3ReaderLoading:()=>{},
    v3ReaderLoadingIsCurrent:()=>true,failV3ReaderLoading:()=>{},failV3ReaderOpening:()=>{},resolveV3ReaderLayout:()=>{},
    Notice:class{constructor(text:string){notices.push(text);}},uiText:(text:string)=>text};
  const open=Function(...Object.keys(bindings),`${routeFunctions.map(declaration).join("\n")}return ({${method("ReadingLibraryPlugin","openReaderForBook")}}).openReaderForBook;`)(...Object.values(bindings));
  const finish=()=>{pending.resolve();layout.resolve({bookId:reader._v3BookId,session:reader._v3Session,hostToken:reader._v3Token,generation:reader._v3Session.currentGeneration});};
  return {plugin,workspace,markdown,leaf,reader,session,pending,layout,notices,finish,open:()=>open.call(plugin,"book-1")};
}

class SourceFile{extension="epub";constructor(public path:string){}}
function fileRoute(){
  const path="ob-ebook/library/disposable.epub",source=new SourceFile(path),lookup=deferred<any>(),notices:string[]=[],hostStarts:any[]=[];
  const markdown={view:{containerEl:document.createElement("div")}},workspace:any={layoutReady:true,activeLeaf:markdown,containerEl:document.createElement("div")};
  const leaf:any={containerEl:document.createElement("div")};
  const service={resolveBookIdBySourcePath:vi.fn(()=>lookup.promise)},runtime={readerDataService:service};
  const plugin:any={settings:{v3DataEnabled:true},_v3RuntimeState:{enabled:true,application:runtime},_v3WorkspaceId:"workspace-1",_v3ExpectedWorkspaceId:"workspace-1",_readerUiRoute:0,
    app:{workspace,vault:{getAbstractFileByPath:(selected:string)=>selected===path?source:null}}};
  const previousSession={currentBookId:"previous-book"};
  const reader:any={plugin,app:plugin.app,leaf,areaEl:document.createElement("div"),_v3SwitchRequest:0,_v3Session:previousSession,_v3BookId:"previous-book"};leaf.view=reader;
  const start=vi.fn(async(target:any,bookId:string)=>{hostStarts.push(bookId);target._v3SwitchRequest++;target._v3BookId=bookId;target._v3Session={currentBookId:bookId};target._v3Token=(target._v3Token||0)+1;
    target._v3LayoutReady=Promise.resolve({bookId,session:target._v3Session,hostToken:target._v3Token});});
  const bindings={Platform:{isAndroidApp:false},TFile:SourceFile,isStableId,createWorkspacePaths,startV3ReaderHost:start,g2Context:()=>({operationId:"opening-activation",generation:0,signal:new AbortController().signal}),
    beginV3ReaderLoading:()=>{},disposeV3ReaderLoading:()=>{},Notice:class{constructor(text:string){notices.push(text);}},uiText:(text:string)=>text};
  const names=[...routeFunctions,"v3SourceFileRequestIsCurrent","openV3SourceFile","v3OrdinaryOpeningIsCancelled"];
  const api=Function(...Object.keys(bindings),`${names.map(declaration).join("\n")}return {setState:({${method("V3ReaderView","setState")}}).setState};`)(...Object.values(bindings));reader.setState=api.setState;
  // This is a declared SDK completion port, not a claim that Native trace
  // established the host's exact activation implementation.
  const sdkOpen=()=>Promise.resolve(reader.setState({file:path})).then(()=>{workspace.activeLeaf=leaf;});
  return {path,source,lookup,notices,hostStarts,markdown,workspace,leaf,plugin,reader,previousSession,service,sdkOpen};
}

describe("F18 ordinary open activation intent",()=>{
  it("requests activation once at acceptance, not on async view/layout completion",async()=>{
    const f=ordinary();expect(f.open()).toBe(f.leaf);
    const activeAtAcceptance=f.workspace.activeLeaf;
    f.finish();expect(await f.leaf._v3RouteReady).toBe(f.reader);
    expect(activeAtAcceptance).toBe(f.leaf);
    expect(f.leaf.setViewState.mock.calls[0][0].active).toBe(false);
    expect(f.workspace.setActiveLeaf).toHaveBeenCalledExactlyOnceWith(f.leaf,{focus:true});
    expect(f.workspace.revealLeaf).not.toHaveBeenCalled();expect(f.notices).toEqual([]);
  });
  it("does not reactivate the pending Reader after a later Markdown selection",async()=>{
    const f=ordinary();f.open();f.workspace.activeLeaf=f.markdown;f.finish();
    expect(await f.leaf._v3RouteReady).toBe(f.reader);
    expect(f.workspace.activeLeaf).toBe(f.markdown);expect(f.workspace.revealLeaf).not.toHaveBeenCalled();
    expect(f.leaf.loadIfDeferred).toHaveBeenCalledOnce();expect(f.notices).toEqual([]);
  });
  it("does not reactivate after a choice made while DeferredView loading is pending",async()=>{
    const f=ordinary(),held=deferred<void>();f.leaf.loadIfDeferred.mockImplementation(()=>held.promise);
    f.open();const ready=f.leaf._v3RouteReady;f.pending.resolve();
    await vi.waitFor(()=>expect(f.leaf.loadIfDeferred).toHaveBeenCalledOnce());
    f.workspace.activeLeaf=f.markdown;held.resolve();f.layout.resolve({bookId:"book-1",session:f.session,hostToken:1,generation:1});
    expect(await ready).toBe(f.reader);expect(f.workspace.activeLeaf).toBe(f.markdown);expect(f.workspace.revealLeaf).not.toHaveBeenCalled();
    expect(f.workspace.setActiveLeaf).toHaveBeenCalledOnce();
  });
  it("deduplicates a same-book pending open without a second activation or route",async()=>{
    const f=ordinary();f.open();const ready=f.leaf._v3RouteReady;
    expect(f.open()).toBe(f.leaf);expect(f.leaf._v3RouteReady).toBe(ready);expect(f.leaf.setViewState).toHaveBeenCalledOnce();
    expect(f.workspace.setActiveLeaf).toHaveBeenCalledOnce();f.finish();expect(await ready).toBe(f.reader);
  });
  it.each(["cancelled","unload","view","closing","host-close","token","session","generation","route-owner","route-intent"])("does not publish readiness or reactivate after %s retirement",async change=>{
    const f=ordinary();f.open();const ready=f.leaf._v3RouteReady,proof={bookId:"book-1",session:f.session,hostToken:1,generation:1};
    f.workspace.activeLeaf=f.markdown;
    if(change==="cancelled")f.plugin._v3OrdinaryOpening.cancelled=true;
    else if(change==="unload")f.plugin._dataDisposed=true;
    else if(change==="view")f.leaf.view={plugin:{}};
    else if(change==="closing")f.reader._v3Closing=true;
    else if(change==="host-close")f.reader._v3HostClosePromise=Promise.resolve();
    else if(change==="token")f.reader._v3Token++;
    else if(change==="session")f.reader._v3Session={...f.session};
    else if(change==="generation")f.session.currentGeneration++;
    else if(change==="route-owner")f.leaf._v3RouteOwner.retired=true;
    else f.plugin._readerUiRoute++;
    f.pending.resolve();f.layout.resolve(proof);
    expect(await ready).toBeNull();expect(f.workspace.activeLeaf).toBe(f.markdown);expect(f.workspace.revealLeaf).not.toHaveBeenCalled();
    expect(f.workspace.setActiveLeaf).toHaveBeenCalledOnce();expect(f.notices).toEqual([]);
  });
  it("does not activate an old route after a synchronous SDK hook has accepted a newer intent",async()=>{
    const f=ordinary();f.leaf.setViewState.mockImplementation(async()=>{
      f.plugin._readerUiRoute++;f.leaf._v3RouteOwner.retired=true;f.workspace.activeLeaf=f.markdown;
    });
    f.open();f.finish();expect(await f.leaf._v3RouteReady).toBeNull();expect(f.workspace.activeLeaf).toBe(f.markdown);
    expect(f.workspace.setActiveLeaf).not.toHaveBeenCalled();expect(f.workspace.revealLeaf).not.toHaveBeenCalled();
  });
});

describe("F18 source-file SDK hook versus owned background route",()=>{
  it("settles the SDK hook before lookup and keeps background readiness without late activation",async()=>{
    const f=fileRoute(),sdk=f.sdkOpen();let hookSettled=false;void sdk.then(()=>{hookSettled=true;});await microtasks();
    const settledBeforeLookup=hookSettled;
    expect(f.reader._v3Session).toBe(f.previousSession);expect(f.hostStarts).toEqual([]);
    f.workspace.activeLeaf=f.markdown;f.lookup.resolve(okResult("opening-activation","book-1"));
    expect(await f.leaf._v3RouteReady).toBe(f.reader);await sdk;
    expect(settledBeforeLookup).toBe(true);expect(f.workspace.activeLeaf).toBe(f.markdown);
    expect(f.hostStarts).toEqual(["book-1"]);expect(f.notices).toEqual([]);
  });
  it("normally opens the requested file and retains its initial active leaf when no newer choice exists",async()=>{
    const f=fileRoute(),sdk=f.sdkOpen();await microtasks();expect(f.workspace.activeLeaf).toBe(f.leaf);
    f.lookup.resolve(okResult("opening-activation","book-1"));expect(await f.leaf._v3RouteReady).toBe(f.reader);await sdk;
    expect(f.workspace.activeLeaf).toBe(f.leaf);expect(f.hostStarts).toEqual(["book-1"]);expect(f.notices).toEqual([]);
  });
  it.each(["host-close","close-request","unload","runtime","route","view"])("ignores a late file lookup after %s without reclaiming focus",async change=>{
    const f=fileRoute(),sdk=f.sdkOpen();await microtasks();const ready=f.leaf._v3RouteReady;f.workspace.activeLeaf=f.markdown;
    if(change==="host-close")f.reader._v3HostClosePromise=Promise.resolve();
    else if(change==="close-request")f.reader._readerUiCloseRequest={};
    else if(change==="unload")f.plugin._dataDisposed=true;
    else if(change==="runtime")f.plugin._v3RuntimeState={...f.plugin._v3RuntimeState};
    else if(change==="route")f.plugin._readerUiRoute++;
    else f.leaf.view={};
    f.lookup.resolve(okResult("opening-activation","book-1"));expect(await ready).toBeNull();await sdk;
    expect(f.workspace.activeLeaf).toBe(f.markdown);expect(f.hostStarts).toEqual([]);expect(f.notices).toEqual([]);
  });
  it("lets a newer same-file request complete while retiring the older delayed lookup",async()=>{
    const f=fileRoute(),first=f.sdkOpen();await microtasks();const oldReady=f.leaf._v3RouteReady,next=deferred<any>();
    f.service.resolveBookIdBySourcePath.mockImplementation(()=>next.promise);
    const second=f.sdkOpen();await microtasks();const newReady=f.leaf._v3RouteReady;f.workspace.activeLeaf=f.markdown;
    next.resolve(okResult("opening-activation","book-1"));expect(await newReady).toBe(f.reader);
    f.lookup.resolve(okResult("opening-activation","book-1"));expect(await oldReady).toBeNull();await Promise.all([first,second]);
    expect(f.hostStarts).toEqual(["book-1"]);expect(f.workspace.activeLeaf).toBe(f.markdown);expect(f.leaf._v3RouteReady).toBe(newReady);expect(f.notices).toEqual([]);
  });
});

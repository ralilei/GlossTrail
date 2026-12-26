// @vitest-environment node
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import type { BackupDirectoryAdapter } from "../src/data/backup-directory-import";
import type { BackupManifest, BackupProfile } from "../src/data/reader-data-contracts";
import { okResult, type OperationContext, type Result } from "../src/data/contracts";
import { patchSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { listAssetImportBooks, readAssetImportSourceNote } from "../src/data/asset-import";
import {
  holdBackupSource, openBackupArchiveSource, openBackupDirectorySource, openBackupVaultSource, releaseBackupSource,
} from "../src/data/backup-source";
import { previewBackupSourceNew } from "../src/data/backup-restore";
import { BACKUP_STREAM_LIMITS } from "../src/data/backup-transfer";
import { listBackupSourceNotes, readBackupSourceNote, type ReadBackupSourceNoteRequest } from "../src/data/backup-note-preview";
import { V3_DIRECTORIES } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder(), decoder = new TextDecoder();
const stamp = "2026-11-12T00:00:00.000Z", bookIds = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const context = (signal = new AbortController().signal): OperationContext => ({operationId:crypto.randomUUID(),generation:0,signal});
const bytes = (input: unknown) => encoder.encode(JSON.stringify(input));
const hash = async (input: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256",input))].map(byte=>byte.toString(16).padStart(2,"0")).join("");
function value<T>(result:Result<T>):T { if(!result.ok)throw Error(JSON.stringify(result.error));return result.value; }
const owners: object[] = [];
afterEach(()=>{for(const owner of owners.splice(0))releaseBackupSource(owner);});

async function fixture(profile:BackupProfile="knowledge") {
  const members=new Map<string,Uint8Array>();
  const manifest:BackupManifest={format:"ob-ebook-backup",formatVersion:1,backupId:"55555555-5555-4555-8555-555555555555",createdAt:stamp,
    workspaceId:"source-workspace",profile,dataModel:"ob-ebook-v3",sourceIncluded:profile==="full",files:[]};
  const put=async(path:string,kind:BackupManifest["files"][number]["kind"],raw:Uint8Array)=>{
    members.set(path,raw);manifest.files.push({path,kind,bytes:raw.length,sha256:await hash(raw)});
  };
  if(profile!=="knowledge")await put("workspace/workspace.json","marker",bytes({kind:"ob-ebook-workspace",schemaVersion:1,dataModel:"ob-ebook-v3",workspaceId:manifest.workspaceId,createdAt:stamp}));
  for(const [index,bookId]of bookIds.entries()){
    const annotationId=`${index+3}3333333-3333-4333-8333-333333333333`,path=`notes/${index===0?"原文笔记":"second"}.md`;
    const note=await patchSemanticBookNoteV3(null,bookId,manifest.workspaceId,{bookId,annotationId,precondition:{kind:"create"},payload:{operation:"create-unit",
      annotationCreatedAt:stamp,excerpt:"quote",noteMarkdown:`Disposable Markdown ${index} 中文😀\r\n<script>do not execute</script>\r\n![no fetch](https://invalid.example/image.png)\r\n`,eol:"\r\n"}});
    if(!note.ok)throw Error(note.reason);await put(path,"note",note.value.bytes);
    if(profile!=="knowledge"){
      const source=encoder.encode(`Synthetic original EPUB ${bookId}`),sourcePath=`library/book-${index}.epub`;
      await put(`workspace/books/${bookId}.json`,"workspace",bytes({kind:"ob-ebook-book",schemaVersion:1,bookId,revision:1,
        metadata:{title:`Book ${index}`,authors:[],format:"epub"},source:{path:sourcePath,sha256:await hash(source),byteSize:source.length},note:{path,format:"reading-notes-v3"},
        annotations:[{annotationId,type:"highlight",color:"yellow",locator:{kind:"epub-text",href:"chapter.xhtml",range:{start:0,end:5},quote:{exact:"quote"}},excerpt:"quote",sectionPath:[],projectionState:"consistent",createdAt:stamp,updatedAt:stamp}],createdAt:stamp,updatedAt:stamp}));
      await put(`workspace/states/${bookId}.json`,"state",bytes({kind:"ob-ebook-reading-state",schemaVersion:1,bookId,revision:1}));
      if(profile==="full")await put(sourcePath,"source",source);
    }
  }
  const refresh=()=>members.set("backup-manifest.json",encoder.encode(`\n${JSON.stringify(manifest,null,2)}\r\n`));refresh();
  const vault=new G3MemoryVault(),root=`ob-ebook-backup-${manifest.backupId}`;
  vault.dirs.add(root);
  for(const path of V3_DIRECTORIES)if(profile==="full"||(profile==="knowledge"?path==="notes":path!=="library"))vault.dirs.add(`${root}/${path}`);
  for(const [path,raw]of members)vault.files.set(`${root}/${path}`,raw.slice());
  // The selected external directory has no write API. All reads remain confined
  // to it by the real backupDirectoryReader, not by a fake preview implementation.
  const directory="User backups/Original",directoryCalls:string[]=[];
  const adapter:BackupDirectoryAdapter={
    async stat(path){directoryCalls.push(`stat:${path}`);const raw=members.get(path.slice(directory.length+1));return raw?{type:"file",size:raw.length,mtime:0,ctime:0}:{type:"folder",size:0,mtime:0,ctime:0};},
    async list(path){directoryCalls.push(`list:${path}`);const prefix=path===directory?"":path.slice(directory.length+1)+"/",files:string[]=[],folders=new Set<string>();
      for(const member of members.keys())if(member.startsWith(prefix)){const relative=member.slice(prefix.length),slash=relative.indexOf("/");if(slash<0)files.push(`${path}/${relative}`);else folders.add(`${path}/${relative.slice(0,slash)}`);}return {files,folders:[...folders]};},
    async readBinary(path){directoryCalls.push(`read:${path}`);return members.get(path.slice(directory.length+1))!.slice().buffer;},
  };
  const archive=async()=>{
    const zip=new JSZip();for(const [path,raw]of members)zip.file(path,raw,{createFolders:false});
    const raw=await zip.generateAsync({type:"uint8array",compression:"STORE"});
    return {raw,source:{size:raw.length,read:async(offset:number,length:number,operation:OperationContext)=>okResult(operation.operationId,raw.slice(offset,offset+length))}};
  };
  const mutationAttempts:string[]=[];
  // Every Vault method other than the two source-reader ports is a tripwire,
  // including publication witnesses, activation and cleanup, not just write().
  const readonly=new Proxy(vault,{get(target,key){const member=Reflect.get(target,key);if(typeof member!=="function")return member;
    if(key==="read"||key==="list")return member.bind(target);
    return ()=>{mutationAttempts.push(String(key));throw Error(`Preview called non-read Vault port ${String(key)}`);};}}) as VaultAdapter;
  const snapshot=()=>({dirs:[...vault.dirs].sort(),files:[...vault.files].map(([path,raw])=>[path,[...raw]]).sort(),members:[...members].map(([path,raw])=>[path,[...raw]]).sort()});
  const select=async(kind:"archive"|"directory"|"vault-source")=>{
    const zipped=kind==="archive"?await archive():undefined;
    const source=value(kind==="archive"?await openBackupArchiveSource(zipped!.source,"disposable.zip",context()):kind==="directory"?await openBackupDirectorySource(adapter,directory,context()):await openBackupVaultSource(readonly,root,context()));
    const owner={};owners.push(owner);holdBackupSource(owner,source);return {root:source.id,source,owner,zipped};
  };
  return {manifest,members,refresh,vault,root,readonly,adapter,directory,directoryCalls,archive,select,snapshot,mutationAttempts};
}
function request(root:string,manifestSha256:string,path="notes/原文笔记.md"):ReadBackupSourceNoteRequest{return {root,manifestSha256,path};}

const matrix=(["knowledge","workspace","full"]as const).flatMap(profile=>(["canonical","archive","directory","vault-source"]as const).map(kind=>({profile,kind})));
describe("manifest-selected backup notes / real read-only source ports",()=>{
  it.each(matrix)("lists and reads $profile/$kind notes without mutation or target workspace",async({profile,kind})=>{
    const f=await fixture(profile),selected=kind==="canonical"?undefined:await f.select(kind),root=selected?.root??f.root,before=f.snapshot();
    const listed=value(await listBackupSourceNotes(f.readonly,root,context()));
    expect(listed).toEqual({root,profile,manifestSha256:await hash(f.members.get("backup-manifest.json")!),notes:f.manifest.files.filter(file=>file.kind==="note")});
    for(const note of listed.notes){const read=value(await readBackupSourceNote(f.readonly,request(root,listed.manifestSha256,note.path),context()));
      expect(read).toEqual({path:note.path,markdown:decoder.decode(f.members.get(note.path)),sha256:note.sha256});expect(read.markdown).toContain("<script>do not execute</script>");}
    expect(f.snapshot()).toEqual(before);expect(f.mutationAttempts).toEqual([]);
    expect(f.vault.calls.every(call=>call.method==="read"||call.method==="list")).toBe(true);
    if(kind==="archive"||kind==="directory")expect(f.vault.calls).toEqual([]);
    if(kind==="directory")expect(f.directoryCalls.every(path=>path.split(":").slice(1).join(":").startsWith(f.directory))).toBe(true);
    if(profile==="knowledge")expect(listed.notes).toHaveLength(2);
  });

  it("adds an independent knowledge preview without relaxing legacy whole-book/workspace eligibility",async()=>{
    const f=await fixture(),selected=await f.select("archive"),before=f.snapshot();
    // Baseline capability gap: the existing book-derived API deliberately cannot
    // preview knowledge. The new path must work without weakening that guard.
    expect(await readAssetImportSourceNote(f.readonly,{root:selected.root,manifestSha256:selected.source.report.manifestSha256,bookId:bookIds[0]},context())).toMatchObject({ok:false,error:{code:"stale"}});
    expect(await listAssetImportBooks(f.readonly,selected.root,context())).toMatchObject({ok:false,error:{code:"unsupported"}});
    expect(value(await previewBackupSourceNew(selected.source,context())).canStage).toBe(false);
    const list=value(await listBackupSourceNotes(f.readonly,selected.root,context()));
    expect(value(await readBackupSourceNote(f.readonly,request(selected.root,list.manifestSha256),context())).markdown).toContain("Disposable Markdown 0");
    expect(f.snapshot()).toEqual(before);expect(f.mutationAttempts).toEqual([]);
  });

  it.each(["workspace","full"]as const)("keeps existing %s per-book note reads compatible",async profile=>{
    const f=await fixture(profile),selected=await f.select("archive");
    const legacy=value(await readAssetImportSourceNote(f.readonly,{root:selected.root,manifestSha256:selected.source.report.manifestSha256,bookId:bookIds[0]},context()));
    expect(value(await readBackupSourceNote(f.readonly,request(selected.root,selected.source.report.manifestSha256),context())).markdown).toBe(legacy.markdown);
    expect(f.mutationAttempts).toEqual([]);
  });

  it.each(["../notes/原文笔记.md","notes/../outside.md","/notes/原文笔记.md","notes\\outside.md","notes/a:b.md","notes/nested/note.md","workspace/workspace.json","backup-manifest.json","notes/empty\u0000.md"])("rejects unsafe or non-note request %s before I/O",async path=>{
    const f=await fixture();expect(await readBackupSourceNote(f.readonly,request(f.root,"a".repeat(64),path),context())).toMatchObject({ok:false,error:{code:"security-rejected"}});
    expect(f.vault.calls).toEqual([]);expect(f.mutationAttempts).toEqual([]);
  });

  it.each(["ob-ebook","Private notes","../backups","ob-ebook-staging-restore-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"])("rejects arbitrary/unselected root %s without reading it",async root=>{
    const f=await fixture();expect(await listBackupSourceNotes(f.readonly,root,context())).toMatchObject({ok:false,error:{code:"security-rejected"}});
    expect(await readBackupSourceNote(f.readonly,request(root,"a".repeat(64)),context())).toMatchObject({ok:false,error:{code:"security-rejected"}});expect(f.vault.calls).toEqual([]);
  });

  it("rejects notes not listed by the verified manifest and never attempts the requested path",async()=>{
    const f=await fixture(),digest=await hash(f.members.get("backup-manifest.json")!);
    expect(await readBackupSourceNote(f.readonly,request(f.root,digest,"notes/unlisted.md"),context())).toMatchObject({ok:false,error:{code:"security-rejected"}});
    expect(f.vault.calls.some(call=>call.path.endsWith("unlisted.md"))).toBe(false);expect(f.mutationAttempts).toEqual([]);
  });

  it("captures request descriptors without invoking getters or accepting hidden authority",async()=>{
    const f=await fixture();let getter=0;
    const input={root:f.root,manifestSha256:"a".repeat(64),get path(){getter++;return "notes/原文笔记.md";}};
    expect(await readBackupSourceNote(f.readonly,input,context())).toMatchObject({ok:false,error:{code:"security-rejected"}});
    for(const invalid of [Object.create(request(f.root,"a".repeat(64))),{...request(f.root,"a".repeat(64)),extra:true},Object.defineProperty(request(f.root,"a".repeat(64)),"path",{value:"notes/原文笔记.md",enumerable:false}),{...request(f.root,"a".repeat(64)),[Symbol("extra")]:1}]){
      expect(await readBackupSourceNote(f.readonly,invalid,context())).toMatchObject({ok:false,error:{code:"security-rejected"}});
    }
    expect(getter).toBe(0);expect(f.vault.calls).toEqual([]);
  });

  it("returns owned metadata and captures mutable request data before awaits",async()=>{
    const f=await fixture(),list=value(await listBackupSourceNotes(f.readonly,f.root,context())),digest=list.manifestSha256;
    list.notes[0].path="notes/forged.md";list.notes[0].sha256="b".repeat(64);list.notes.length=0;
    const input=request(f.root,digest),reading=readBackupSourceNote(f.readonly,input,context());
    input.path="notes/second.md";input.root="Private notes";input.manifestSha256="c".repeat(64);
    expect(value(await reading).path).toBe("notes/原文笔记.md");expect(value(await listBackupSourceNotes(f.readonly,f.root,context())).notes).toHaveLength(2);
    expect(f.mutationAttempts).toEqual([]);
  });

  it.each(["canonical","archive","directory","vault-source"]as const)("rejects a stale caller manifest digest for %s",async kind=>{
    const f=await fixture(),selected=kind==="canonical"?undefined:await f.select(kind),root=selected?.root??f.root;
    expect(await readBackupSourceNote(f.readonly,request(root,"f".repeat(64)),context())).toMatchObject({ok:false,error:{code:"stale"}});expect(f.mutationAttempts).toEqual([]);
  });

  it.each(["list","read"]as const)("rejects %s on a released source and never falls back to Vault",async operation=>{
    const f=await fixture(),selected=await f.select("archive"),digest=selected.source.report.manifestSha256;releaseBackupSource(selected.owner);
    const result=operation==="list"?await listBackupSourceNotes(f.readonly,selected.root,context()):await readBackupSourceNote(f.readonly,request(selected.root,digest),context());
    expect(result).toMatchObject({ok:false,error:{code:"stale"}});expect(f.vault.calls).toEqual([]);
  });

  it.each(["list","read"]as const)("retires in-flight %s if the selected source is released during a read",async operation=>{
    const f=await fixture(),selected=await f.select("directory"),read=f.adapter.readBinary;
    f.adapter.readBinary=async path=>{const raw=await read(path);releaseBackupSource(selected.owner);return raw;};
    const result=operation==="list"?await listBackupSourceNotes(f.readonly,selected.root,context()):await readBackupSourceNote(f.readonly,request(selected.root,selected.source.report.manifestSha256),context());
    expect(result).toMatchObject({ok:false,error:{code:"stale"}});expect(f.vault.calls).toEqual([]);expect(f.mutationAttempts).toEqual([]);
  });

  it.each(["canonical","directory","archive"]as const)("freshly rejects changed members/layout for %s instead of trusting a cached catalog",async kind=>{
    const f=await fixture(),selected=kind==="canonical"?undefined:await f.select(kind),root=selected?.root??f.root;
    const catalog=value(await listBackupSourceNotes(f.readonly,root,context()));
    if(kind==="archive")selected!.zipped!.raw[selected!.zipped!.raw.length-1]^=1;
    else{const changed=f.members.get("notes/原文笔记.md")!.slice();changed[changed.length-3]^=1;f.members.set("notes/原文笔记.md",changed);f.vault.files.set(`${f.root}/notes/原文笔记.md`,changed.slice());}
    expect((await listBackupSourceNotes(f.readonly,root,context())).ok).toBe(false);
    expect((await readBackupSourceNote(f.readonly,request(root,catalog.manifestSha256),context())).ok).toBe(false);expect(f.mutationAttempts).toEqual([]);
  });

  it("retires a source released after verification while the actual preview member is returned",async()=>{
    const f=await fixture(),selected=await f.select("directory"),read=f.adapter.readBinary;let noteReads=0;
    f.adapter.readBinary=async path=>{const raw=await read(path);if(path.endsWith("/notes/原文笔记.md")&&++noteReads===3)releaseBackupSource(selected.owner);return raw;};
    expect(await readBackupSourceNote(f.readonly,request(selected.root,selected.source.report.manifestSha256),context())).toMatchObject({ok:false,error:{code:"stale"}});
    expect(noteReads).toBe(3);expect(f.vault.calls).toEqual([]);expect(f.mutationAttempts).toEqual([]);
  });

  it.each(["../outside.md","library/book.epub","notes/a:b.md"])("rejects manifest note-role/path forgery %s before traversing it",async path=>{
    const f=await fixture();f.manifest.files[0].path=path;f.refresh();f.vault.files.set(`${f.root}/backup-manifest.json`,f.members.get("backup-manifest.json")!);
    expect(await listBackupSourceNotes(f.readonly,f.root,context())).toMatchObject({ok:false,error:{code:"security-rejected"}});
    expect(f.vault.calls.every(call=>call.path===`${f.root}/backup-manifest.json`)).toBe(true);expect(f.mutationAttempts).toEqual([]);
  });

  it("rejects a changed manifest between enumeration and reading",async()=>{
    const f=await fixture(),catalog=value(await listBackupSourceNotes(f.readonly,f.root,context()));
    f.manifest.createdAt="2026-11-13T00:00:00.000Z";f.refresh();f.vault.files.set(`${f.root}/backup-manifest.json`,f.members.get("backup-manifest.json")!.slice());
    expect(await readBackupSourceNote(f.readonly,request(f.root,catalog.manifestSha256),context())).toMatchObject({ok:false,error:{code:"stale"}});expect(f.mutationAttempts).toEqual([]);
  });

  it("rejects a manifest changed after the verified member read",async()=>{
    const f=await fixture(),digest=await hash(f.members.get("backup-manifest.json")!),read=f.vault.read.bind(f.vault);let noteReads=0;
    f.vault.read=async(path,operation)=>{const result=await read(path,operation);if(path.endsWith("/notes/原文笔记.md")&&++noteReads===3)f.vault.files.set(`${f.root}/backup-manifest.json`,encoder.encode(decoder.decode(f.members.get("backup-manifest.json"))+" "));return result;};
    expect(await readBackupSourceNote(f.readonly,request(f.root,digest),context())).toMatchObject({ok:false,error:{code:"stale"}});expect(noteReads).toBe(3);expect(f.mutationAttempts).toEqual([]);
  });

  it("rehashes the actual preview member after both verification passes",async()=>{
    const f=await fixture(),digest=await hash(f.members.get("backup-manifest.json")!),read=f.vault.read.bind(f.vault);let noteReads=0;
    f.vault.read=async(path,operation)=>{const result=await read(path,operation);if(result.ok&&path.endsWith("/notes/原文笔记.md")&&++noteReads===3){const changed=result.value.slice();changed[changed.length-3]^=1;return okResult(operation.operationId,changed);}return result;};
    expect(await readBackupSourceNote(f.readonly,request(f.root,digest),context())).toMatchObject({ok:false,error:{code:"stale"}});expect(noteReads).toBe(3);expect(f.mutationAttempts).toEqual([]);
  });

  it("rejects malformed UTF-8 even with matching manifest size and digest",async()=>{
    const f=await fixture(),path="notes/原文笔记.md",invalid=Uint8Array.from([0xc3,0x28]),member=f.manifest.files.find(file=>file.path===path)!;
    member.bytes=invalid.length;member.sha256=await hash(invalid);f.members.set(path,invalid);f.refresh();f.vault.files.set(`${f.root}/${path}`,invalid);f.vault.files.set(`${f.root}/backup-manifest.json`,f.members.get("backup-manifest.json")!);
    expect((await listBackupSourceNotes(f.readonly,f.root,context())).ok).toBe(false);
    expect((await readBackupSourceNote(f.readonly,request(f.root,await hash(f.members.get("backup-manifest.json")!)),context())).ok).toBe(false);expect(f.mutationAttempts).toEqual([]);
  });

  it.each((["list","read"] as const).flatMap(operation =>
    (["added-member","oversized-member","oversized-total","same-length-manifest"] as const).map(change => ({operation,change}))))(
    "pins canonical preflight A before $operation verifier can traverse replacement B ($change)",async({operation,change})=>{
      const f=await fixture(),original=f.members.get("backup-manifest.json")!.slice(),replacement=structuredClone(f.manifest);
      if(change==="added-member"){
        const bookId="77777777-7777-4777-8777-777777777777",annotationId="88888888-8888-4888-8888-888888888888";
        const added=await patchSemanticBookNoteV3(null,bookId,f.manifest.workspaceId,{bookId,annotationId,precondition:{kind:"create"},
          payload:{operation:"create-unit",annotationCreatedAt:stamp,excerpt:"extra",noteMarkdown:"Disposable extra member after the budget observation",eol:"\n"}});
        if(!added.ok)throw Error(added.reason);
        const path="notes/added-after-budget.md";f.vault.files.set(`${f.root}/${path}`,added.value.bytes);
        replacement.files.push({path,kind:"note",bytes:added.value.bytes.length,sha256:await hash(added.value.bytes)});
      }else if(change==="oversized-member"){
        replacement.files[0].bytes=BACKUP_STREAM_LIMITS.maxMemberBytes+1;
      }else if(change==="oversized-total"){
        // No large allocation: declared lengths drive the vulnerable verifier's
        // I/O authority. The tiny backing bytes expose the forbidden read attempt.
        for(let index=0;index<17;index++){
          const path=`notes/budget-${String(index).padStart(2,"0")}.md`,raw=f.members.get("notes/原文笔记.md")!.slice();
          f.vault.files.set(`${f.root}/${path}`,raw);
          replacement.files.push({path,kind:"note",bytes:BACKUP_STREAM_LIMITS.maxMemberBytes,sha256:await hash(raw)});
        }
        expect(replacement.files.every(file=>file.bytes<=BACKUP_STREAM_LIMITS.maxMemberBytes)).toBe(true);
        expect(replacement.files.reduce((sum,file)=>sum+file.bytes,0)).toBeGreaterThan(BACKUP_STREAM_LIMITS.maxExpandedBytes);
      }
      let swapped=bytes(replacement);
      if(change==="same-length-manifest"){
        swapped=original.slice();expect(swapped[0]).toBe(10);swapped[0]=32;
        expect(swapped.length).toBe(original.length);
        expect(JSON.parse(decoder.decode(swapped))).toEqual(JSON.parse(decoder.decode(original)));
      }
      const manifestFile=`${f.root}/backup-manifest.json`;
      f.vault.files.set(manifestFile,swapped);
      const before=f.snapshot(),read=f.vault.read.bind(f.vault),memberReads:string[]=[];let manifestReads=0;
      // Only the first manifest observation is A. Every subsequent actual read
      // observes B; do not mock the verifier or mutate persistent fixture bytes.
      f.vault.read=async(path,ctx)=>{
        const result=await read(path,ctx);
        if(path===manifestFile)return okResult(ctx.operationId,++manifestReads===1?original.slice():swapped.slice());
        memberReads.push(path);return result;
      };
      const result=operation==="list"?await listBackupSourceNotes(f.readonly,f.root,context())
        :await readBackupSourceNote(f.readonly,request(f.root,await hash(original)),context());
      expect(result.ok).toBe(false);expect(f.snapshot()).toEqual(before);expect(f.mutationAttempts).toEqual([]);
      expect(memberReads,`Replacement ${change} caused member I/O before manifest binding: ${JSON.stringify(memberReads)}`).toEqual([]);
      expect(f.vault.calls.filter(call=>call.method==="list")).toEqual([]);
      expect(manifestReads).toBe(2);expect(result).toMatchObject({ok:false,error:{code:"stale"}});
    });

  it.each(["manifest","member"]as const)("rejects excessive declared %s size before member traversal",async kind=>{
    const f=await fixture();
    if(kind==="manifest")f.vault.files.set(`${f.root}/backup-manifest.json`,encoder.encode(" ".repeat(BACKUP_STREAM_LIMITS.maxManifestBytes+1)));
    else{f.manifest.files[0].bytes=BACKUP_STREAM_LIMITS.maxMemberBytes+1;f.refresh();f.vault.files.set(`${f.root}/backup-manifest.json`,f.members.get("backup-manifest.json")!);}
    expect(await listBackupSourceNotes(f.readonly,f.root,context())).toMatchObject({ok:false,error:{code:"security-rejected"}});
    expect(f.vault.calls.every(call=>call.path===`${f.root}/backup-manifest.json`)).toBe(true);expect(f.mutationAttempts).toEqual([]);
  });

  it.each(["list","read"]as const)("rejects %s when already cancelled without source I/O",async operation=>{
    const f=await fixture(),controller=new AbortController();controller.abort();
    const result=operation==="list"?await listBackupSourceNotes(f.readonly,f.root,context(controller.signal)):await readBackupSourceNote(f.readonly,request(f.root,"a".repeat(64)),context(controller.signal));
    expect(result).toMatchObject({ok:false,error:{code:"cancelled"}});expect(f.vault.calls).toEqual([]);expect(f.mutationAttempts).toEqual([]);
  });

  it.each(["list","read"]as const)("rejects in-flight %s cancellation rather than returning stale content",async operation=>{
    const f=await fixture(),controller=new AbortController(),read=f.vault.read.bind(f.vault);
    f.vault.read=async(path,operation)=>{const result=await read(path,operation);controller.abort();return result;};
    const result=operation==="list"?await listBackupSourceNotes(f.readonly,f.root,context(controller.signal)):await readBackupSourceNote(f.readonly,request(f.root,await hash(f.members.get("backup-manifest.json")!)),context(controller.signal));
    expect(result).toMatchObject({ok:false,error:{code:"cancelled"}});expect(f.mutationAttempts).toEqual([]);
  });
});

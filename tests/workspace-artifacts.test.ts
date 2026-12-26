import { expect, it, vi } from "vitest";
import { createWorkspaceArtifacts } from "../src/data/workspace-artifacts";
import { createDomainError, errorResult, okResult, type OperationContext } from "../src/data/contracts";
import type { BookDocumentV3 } from "../src/data/v3-models";
import type { BookDocumentWrite, WorkspaceStore } from "../src/data/reader-data-contracts";

const id = "mark-test", stamp = "2026-11-27T12:00:00.000Z";
const ctx: OperationContext = { bookId: id, operationId: "mark-op", generation: 0, signal: new AbortController().signal };
const op = { kind: "library-mark", bookId: id, mark: "completed", value: true } as const;
const before: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId:id, revision:0,
  metadata:{ title:"Test", authors:[], format:"epub" }, annotations:[], source:{path:"library/test.epub",sha256:"a".repeat(64),byteSize:4},
  note:{ path:"notes/test.md", format:"reading-notes-v3" }, createdAt:stamp, updatedAt:stamp };
const after = { ...before, revision:1, libraryMetadata:{completedAt:stamp} };
const cmd: BookDocumentWrite = {bookId:id, precondition:{kind:"update",expectedRevision:0}, expectedDocument:before, payload:after};

function fixture() {
  let active = false;
  const end = vi.fn(() => { active = false; });
  const write = vi.fn(async () => okResult(ctx.operationId, { revision:1 }));
  const read = vi.fn(async () => okResult(ctx.operationId, after as BookDocumentV3));
  const retire = vi.fn(async () => okResult(ctx.operationId, {cleanup:{status:"retired"}}));
  const manager = createWorkspaceArtifacts({ begin: () => { if (active) return; active = true; return { owner:{}, end }; }, write, read, retire });
  return { manager, write, read, retire, end };
}
it("never accepts an unrelated Book mutation inside the single-mark scope", async () => {
  const f = fixture(), changed = { ...after, metadata: { ...before.metadata, title:"Unrelated" } };
  const r = await f.manager.run(op, ctx, async write => {
    expect(await write({...cmd, payload:changed},ctx)).toMatchObject({ok:false});
    return okResult(ctx.operationId,changed);
  });
  expect(r.ok).toBe(false); expect(f.write).not.toHaveBeenCalled(); expect(f.retire).not.toHaveBeenCalled();
});
it("requires a full matching domain readback; a same-book stale receipt cannot authorize retirement", async () => {
  const f=fixture(); let stale!: WorkspaceStore["writeBook"];
  const result = await f.manager.run(op,ctx,async write => {
    stale=write; expect((await write(cmd,ctx)).ok).toBe(true); return okResult(ctx.operationId,before);
  });
  expect(result).toMatchObject({ok:false,error:{code:"partial"}}); expect(f.retire).not.toHaveBeenCalled();
  expect((await stale(cmd,ctx)).ok).toBe(false); expect(f.write).toHaveBeenCalledTimes(1);
});
it("holds scope until an already dispatched write settles even if its caller returns early", async () => {
  const f=fixture(); let release!:()=>void, started!:()=>void;
  const entered=new Promise<void>(resolve=>{ started=resolve; });
  f.write.mockImplementation(async () => { started(); await new Promise<void>(resolve=>{release=resolve;}); return okResult(ctx.operationId,{revision:1}); });
  const first=f.manager.run(op,ctx,async write=>{ void write(cmd,ctx); return errorResult(ctx.operationId,createDomainError("cancelled")); });
  await entered;
  expect(await f.manager.run(op,ctx,async()=>okResult(ctx.operationId,after))).toMatchObject({ok:false,error:{code:"conflict"}});
  expect(f.end).not.toHaveBeenCalled(); release(); expect(await first).toMatchObject({ok:false,error:{code:"partial"}});
  expect(f.end).toHaveBeenCalledOnce(); expect(f.retire).not.toHaveBeenCalled();
});
it("does not publish an obsolete Book if an external edit wins during retirement", async () => {
  const f=fixture(); f.retire.mockImplementation(async () => {
    f.read.mockResolvedValueOnce(okResult(ctx.operationId, {...after,revision:2,libraryMetadata:{}}));
    return okResult(ctx.operationId,{cleanup:{status:"retained"}});
  });
  const r=await f.manager.run(op,ctx,async write=>{ await write(cmd,ctx); return okResult(ctx.operationId,after); });
  expect(r).toMatchObject({ok:false,error:{code:"partial",cause:{verifiedCommitted:true,committedRevision:1,cleanup:{status:"retained"}}}});
  expect(f.write).toHaveBeenCalledOnce();
});

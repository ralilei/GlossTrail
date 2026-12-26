import type { FileStats, Stat, TAbstractFile, TFile, TFolder } from "obsidian";
import { createDomainError, isSafeRelativePath, securityRejected, type DomainError } from "./contracts";
import { describeArtifacts } from "./internal-artifact-tools";
import { portableSourcePathKey, type createWorkspacePaths } from "./v3-paths";

export const sameRestoreFileStat = (left: FileStats, right: FileStats) => left.ctime === right.ctime && left.mtime === right.mtime && left.size === right.size;
export const isRestoreFolder = (node: TAbstractFile | null): node is TFolder => !!node && "children" in node && Array.isArray(node.children);
export const isRestoreFile = (node: TAbstractFile | null): node is TFile => !!node && "stat" in node && "extension" in node && !isRestoreFolder(node);

export function watchRestorePlacementSlot(path: string) {
  const key = portableSourcePathKey(path);
  let dispatched = false, replaced = false, event: TAbstractFile | undefined;
  return {
    get dispatched() { return dispatched; },
    get replaced() { return replaced; },
    get event() { return event; },
    dispatch() { dispatched = true; },
    observeCreate(node: TAbstractFile) {
      if (portableSourcePathKey(node.path) !== key) return;
      if (event || !dispatched || node.path !== path) replaced = true;
      if (!event) event = node;
    },
  };
}

interface RestoreCopyHost {
  current(): void;
  vacant(path: string): Promise<Stat | null>;
  stat(path: string): Promise<Stat | null>;
  checkBytes(path: string, file: TFile, expected: Uint8Array, original?: Stat): Promise<Stat>;
  indexed(path: string, file: TFile): boolean;
  create(path: string, bytes: ArrayBuffer): Promise<TFile>;
  /** Already pinned to the SDK's permanent single-file remove, never a path or trash fallback. */
  remove?: (file: TFile) => Promise<void>;
  canCreate(): boolean;
  refuse(error: DomainError): never;
}
interface PublishedRestore {
  verify(): Promise<void>;
  stat(): Promise<Stat | null>;
  current(stat: Stat | null): boolean;
}
type MemberRetirement = "released" | "retained" | "uncertain";

/** Only this copy's captured create witnesses authorize retiring its two direct private children. */
export function bindSourceRestoreCopy(paths: ReturnType<typeof createWorkspacePaths>, withProbe: boolean,
  issued: Set<string>, host: RestoreCopyHost) {
  const layout = describeArtifacts({ kind: "source-restore-copy", id: crypto.randomUUID(), withProbe }, paths.V3_ROOT);
  if ("code" in layout) return securityRejected("A private restore staging name could not be generated");
  const { root, sharedRoot, directories, slots } = layout[0];
  if (root !== paths.V3_ARTIFACTS || sharedRoot !== true || directories.length || slots.length !== (withProbe ? 2 : 1)
    || slots[0].role !== "candidate" || (withProbe && slots[1].role !== "probe")
    || slots.some(({ path }) => !isSafeRelativePath(path) || !path.startsWith(`${root}/`) || path.slice(root.length + 1).includes("/"))
    || new Set(slots.map(({ path }) => portableSourcePathKey(path))).size !== slots.length) {
    return securityRejected("Invalid private restore staging layout");
  }
  const keys = slots.map(({ path }) => portableSourcePathKey(path));
  if (keys.some(key => issued.has(key))) return createDomainError("conflict", { message: "Private restore staging name was already issued" });
  for (const key of keys) issued.add(key);
  const conflict = (message: string): never => host.refuse(createDomainError("conflict", { message }));

  function bindMember(path: string) {
    const watcher = watchRestorePlacementSlot(path);
    let owned: { file: TFile; bytes: Uint8Array; snapshot: Stat } | undefined, retiring = false;
    function matches(stat: Stat | null): boolean {
      return !!owned && stat?.type === "file" && sameRestoreFileStat(stat, owned.snapshot)
        && !watcher.replaced && host.indexed(path, owned.file);
    }
    async function verify(): Promise<void> {
      const member = owned ?? conflict("The original private restore file is unconfirmed");
      const stat = await host.checkBytes(path, member.file, member.bytes, member.snapshot);
      if (!matches(stat)) conflict("The original private restore file changed");
    }
    async function vacant(): Promise<boolean> {
      try { return (await host.vacant(path)) === null && !watcher.replaced; }
      catch { return false; }
    }
    async function create(bytes: Uint8Array): Promise<void> {
      if (watcher.dispatched) conflict("Private restore staging name was already dispatched");
      await host.vacant(path);
      host.current();
      if (watcher.dispatched || watcher.replaced || !host.canCreate()) conflict("Restore encountered a competing create");
      watcher.dispatch();
      const file = await host.create(path, bytes.slice().buffer);
      if (!isRestoreFile(file) || file !== watcher.event || watcher.replaced) conflict("The original private restore file could not be confirmed");
      const snapshot = await host.checkBytes(path, file, bytes);
      if (watcher.replaced) conflict("The original private restore file changed");
      owned = { file, bytes, snapshot };
    }
    async function retire(published: PublishedRestore): Promise<MemberRetirement> {
      const member = owned, remove = host.remove;
      if (!member || !remove || retiring) return "retained";
      try { await verify(); } catch { return "retained"; }
      // A failing canonical guard is not a private cleanup failure.
      await published.verify();
      let privateStat: Stat | null;
      try { privateStat = await host.stat(path); } catch { return "retained"; }
      const targetStat = await published.stat();
      host.current();
      if (!published.current(targetStat)) conflict("The published target changed before retirement");
      if (!matches(privateStat)) return "retained";
      // Spend the witness before invoking the SDK. This object check and remove are not filesystem CAS.
      retiring = true;
      try {
        const receipt: unknown = await remove(member.file);
        return receipt === undefined && await vacant() ? "released" : "uncertain";
      } catch { return "uncertain"; }
    }
    return {
      slot: { path, get dispatched() { return watcher.dispatched; }, get replaced() { return watcher.replaced; }, matches, verify, create },
      observeCreate: (node: TAbstractFile) => watcher.observeCreate(node), vacant, retire,
    };
  }

  const candidate = bindMember(slots[0].path), probe = slots[1] && bindMember(slots[1].path);
  let settlementStarted = false;
  return {
    root, candidate: candidate.slot, probe: probe && probe.slot,
    observeCreate(node: TAbstractFile) { candidate.observeCreate(node); probe?.observeCreate(node); },
    slotsWereReoccupied: () => candidate.slot.replaced || !!probe?.slot.replaced,
    async retireVerified(published: PublishedRestore): Promise<"cleared" | "retained"> {
      if (settlementStarted) return "retained";
      settlementStarted = true;
      // Ambiguous probe retirement preserves the full copy. A known unowned probe grants no deletion authority.
      const probeOutcome = probe ? await probe.retire(published) : "released";
      if (probeOutcome === "uncertain") return "retained";
      const candidateOutcome = await candidate.retire(published);
      return probeOutcome === "released" && candidateOutcome === "released" && (!probe || await probe.vacant()) ? "cleared" : "retained";
    },
  };
}

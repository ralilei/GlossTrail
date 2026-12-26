import type { Vault, TFile, TFolder } from "obsidian";
import { isStableId } from "./contracts";
import { sha256Hex } from "./source-bytes";
import { validateWorkspaceMarkerV3 } from "./v3-models";
import { pathsOverlap } from "./workspace-location";
import { isReadingStatsArtifactDirectory, readingStatsArtifactPaths, READING_STATS_ARTIFACT_MAX_BYTES,
  READING_STATS_ARTIFACT_NAME, validateReadingStatsArtifactMember } from "./reading-stats-artifact";

/** Historical source only; new statistics are never written to the Vault root. */
export const LEGACY_STATS_EXCHANGE = READING_STATS_ARTIFACT_NAME;
type StatsVault = Pick<Vault, "getAbstractFileByPath" | "read" | "process" | "create" | "createFolder" | "rename" | "delete">;
type Node = ReturnType<StatsVault["getAbstractFileByPath"]>;
const file = (node: Node): node is TFile => !!node && "extension" in node;
const folder = (node: Node): node is TFolder => !!node && "children" in node;
function legacyPath(workspaceId: string, libraryRoot: string): string {
  if (!isStableId(workspaceId) || pathsOverlap(libraryRoot.toLowerCase(), LEGACY_STATS_EXCHANGE)) throw new Error("Invalid statistics asset location");
  return `${LEGACY_STATS_EXCHANGE}/${workspaceId}`;
}
function live(current: () => boolean) { if (!current()) throw new Error("Reading library changed"); }
async function verifyMarker(vault: StatsVault, workspaceId: string, libraryRoot: string, current: () => boolean) {
  live(current);
  const path = `${libraryRoot}/workspace/workspace.json`, marker = vault.getAbstractFileByPath(path);
  if (!file(marker)) throw new Error("Reading library not available");
  const witness = validateWorkspaceMarkerV3(JSON.parse(await vault.read(marker)));
  live(current);
  if (vault.getAbstractFileByPath(path) !== marker || !witness.ok || witness.value.workspaceId !== workspaceId) throw new Error("Reading library identity changed");
}
async function ensure(vault: StatsVault, path: string, current: () => boolean, verify: () => Promise<void>) {
  let prefix: string | undefined;
  for (const part of path.split("/")) {
    live(current);
    prefix = prefix === undefined ? part : `${prefix}/${part}`;
    const node = vault.getAbstractFileByPath(prefix);
    if (folder(node)) continue;
    if (node) throw new Error("Statistics folder is occupied");
    await verify();
    live(current);
    try { await vault.createFolder(prefix); }
    catch (error) { if (!folder(vault.getAbstractFileByPath(prefix))) throw error; }
  }
}

/** A full backup must not appear complete if legacy bytes or a relocation receipt remain. */
export function assertLegacyStatsReady(vault: Pick<StatsVault, "getAbstractFileByPath">, workspaceId: string, libraryRoot: string) {
  const path = legacyPath(workspaceId, libraryRoot), original = vault.getAbstractFileByPath(path);
  if (vault.getAbstractFileByPath(`${path}.move.json`) || original && (!folder(original) || original.children.length)) {
    throw new Error("Reading statistics have not yet moved into this library's assets");
  }
}
const moves = new WeakMap<object, Map<string, Promise<void>>>();
/** Move the tree once, and settle it by reading the destination against the persisted digest. */
export async function migrateLegacyReadingStats(vault: StatsVault, workspaceId: string, libraryRoot: string, current: () => boolean) {
  live(current);
  const source = legacyPath(workspaceId, libraryRoot), target = readingStatsArtifactPaths(libraryRoot).root;
  const receiptPath = `${source}.move.json`;
  const verified = () => verifyMarker(vault, workspaceId, libraryRoot, current);
  const digest = (text: string) => sha256Hex(new TextEncoder().encode(text));
  const receiptText = (checksum: string) => JSON.stringify({ kind: "reading-stats-relocation-v1", workspaceId, target, checksum });
  const inspect = async (tree: TFolder) => {
    const rows: [string, string][] = [];
    const queue = [tree], memberships = new Map<TFolder, Set<TFile | TFolder>>();
    for (const parent of queue) {
      const seenNames = new Set<string>(), members = new Set<TFile | TFolder>();
      memberships.set(parent, members);
      for (const member of [...parent.children]) {
        live(current);
        const name = member.name, folded = name.toLowerCase();
        if (!name || name.includes("/") || seenNames.has(folded) || member.path !== `${parent.path}/${name}`
          || vault.getAbstractFileByPath(member.path) !== member) throw new Error("Invalid statistics asset location");
        seenNames.add(folded);
        const relative = member.path.slice(tree.path.length + 1);
        if (folder(member) && isReadingStatsArtifactDirectory(relative)) {
          queue.push(member); members.add(member); rows.push([relative, "folder"]);
          continue;
        }
        if (!file(member) || member.stat.size > READING_STATS_ARTIFACT_MAX_BYTES) throw new Error("Unrecognized reading statistics asset; original preserved");
        members.add(member);
        const text = await vault.read(member);
        if (!validateReadingStatsArtifactMember(relative, workspaceId, text)) throw new Error("Unrecognized reading statistics asset; original preserved");
        rows.push([relative, await digest(text)]);
      }
    }
    rows.sort(([left], [right]) => left === right ? 0 : left < right ? -1 : 1);
    const pinned = () => {
      for (const [parent, members] of memberships) {
        if (parent.children.length !== members.size || !parent.children.every(member => (file(member) || folder(member))
          && members.has(member) && vault.getAbstractFileByPath(member.path) === member)) return false;
      }
      return true;
    };
    return { checksum: await digest(JSON.stringify(rows)), pinned };
  };
  const move = async () => {
    const original = vault.getAbstractFileByPath(source);
    let receipt = vault.getAbstractFileByPath(receiptPath), raw: string | null = null;
    if ((!original || folder(original) && !original.children.length) && !receipt) return;
    await verifyMarker(vault, workspaceId, libraryRoot, current);
    if (receipt) {
      if (!file(receipt) || receipt.stat.size > 4096) throw new Error("Invalid statistics migration receipt");
      raw = await vault.read(receipt);
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !("checksum" in parsed) || typeof parsed.checksum !== "string" || !/^[a-f0-9]{64}$/.test(parsed.checksum)
        || raw !== receiptText(parsed.checksum)) throw new Error("Reading statistics migration receipt does not match this library");
    }
    if (original) {
      if (!folder(original) || vault.getAbstractFileByPath(target)) throw new Error("Reading statistics locations conflict; neither copy was replaced");
      const expected = receiptText((await inspect(original)).checksum);
      await ensure(vault, target.slice(0, target.lastIndexOf("/")), current, verified);
      await verifyMarker(vault, workspaceId, libraryRoot, current);
      live(current);
      if (vault.getAbstractFileByPath(source) !== original || vault.getAbstractFileByPath(target)
        || vault.getAbstractFileByPath(receiptPath) !== receipt) throw new Error("Statistics changed before writing the receipt");
      if (!receipt) receipt = await vault.create(receiptPath, expected);
      else if (file(receipt) && raw !== expected) {
        await vault.process(receipt, before => {
          live(current);
          if (before !== raw || vault.getAbstractFileByPath(target) || vault.getAbstractFileByPath(receiptPath) !== receipt
            || vault.getAbstractFileByPath(source) !== original) throw new Error("Statistics migration changed");
          return expected;
        });
      }
      if (!file(receipt) || await vault.read(receipt) !== expected) throw new Error("Statistics migration receipt was not saved");
      raw = expected;
      const evidence = await inspect(original);
      if (await vault.read(receipt) !== raw) throw new Error("Statistics migration receipt changed");
      // The tree read can outlive the workspace. Check identity after the last
      // asynchronous preflight and pin SDK objects at the dispatch boundary.
      await verified();
      live(current);
      if (raw !== receiptText(evidence.checksum) || !evidence.pinned() || vault.getAbstractFileByPath(receiptPath) !== receipt
        || vault.getAbstractFileByPath(source) !== original || vault.getAbstractFileByPath(target)) throw new Error("Statistics changed before relocation");
      let renameFailure: unknown;
      try { await vault.rename(original, target); }
      catch (error) { renameFailure = error; }
      if (vault.getAbstractFileByPath(source)) throw new Error("Reading statistics move not confirmed", { cause: renameFailure });
    }
    live(current);
    const destination = vault.getAbstractFileByPath(target);
    if (!folder(destination) || !file(receipt)) throw new Error("Reading statistics move not confirmed");
    const readback = await inspect(destination);
    const savedReceipt = await vault.read(receipt);
    await verified();
    if (raw !== receiptText(readback.checksum) || savedReceipt !== raw || !readback.pinned() || vault.getAbstractFileByPath(source)
      || vault.getAbstractFileByPath(target) !== destination || vault.getAbstractFileByPath(receiptPath) !== receipt) throw new Error("Reading statistics changed during upgrade");
    live(current);
    // A directory move may settle late, but only this verified receipt is removed.
    await vault.delete(receipt);
    if (vault.getAbstractFileByPath(receiptPath)) throw new Error("Statistics migration has not finished");
  };
  let active = moves.get(vault);
  if (!active) { active = new Map(); moves.set(vault, active); }
  const pending = active.get(target);
  if (pending) { await pending; live(current); return; }
  if (!vault.getAbstractFileByPath(source) && !vault.getAbstractFileByPath(receiptPath)) return;
  const task = move().finally(() => active.delete(target));
  active.set(target, task);
  await task;
}

/** Use the approved artifact paths and member grammar; logical exchange policy belongs to the caller. */
export function readingStatsVaultFiles(vault: StatsVault, workspaceId: string, libraryRoot: string, current: () => boolean) {
  legacyPath(workspaceId, libraryRoot);
  const paths = readingStatsArtifactPaths(libraryRoot);
  const prepare = () => migrateLegacyReadingStats(vault, workspaceId, libraryRoot, current);
  const verified = () => verifyMarker(vault, workspaceId, libraryRoot, current);
  return {
    root: paths.root, verified,
    async list(parts: string[] = []) {
      await prepare(); live(current);
      const entry = vault.getAbstractFileByPath(paths.exchangePath(parts));
      if (!entry) return [];
      if (!folder(entry)) throw new Error("Statistics folder is unavailable");
      return entry.children.map(child => ({ name: child.name, folder: folder(child) }));
    },
    async read(parts: string[]) {
      await prepare(); live(current);
      const entry = vault.getAbstractFileByPath(paths.exchangePath(parts));
      if (!entry) return null;
      if (!file(entry) || entry.stat.size > READING_STATS_ARTIFACT_MAX_BYTES) throw new Error("Invalid statistics file");
      const text = await vault.read(entry);
      live(current);
      if (!validateReadingStatsArtifactMember(parts.join("/"), workspaceId, text)) throw new Error("Invalid reading statistics asset");
      return text;
    },
    async put(parts: string[], text: string, before: string | null) {
      const path = paths.exchangePath(parts);
      if (!validateReadingStatsArtifactMember(parts.join("/"), workspaceId, text)) throw new Error("Invalid reading statistics asset");
      await prepare(); await verified();
      await ensure(vault, path.slice(0, path.lastIndexOf("/")), current, verified);
      await verified();
      const entry = vault.getAbstractFileByPath(path);
      // This is a local preimage check; the SDK does not promise a cross-device CAS.
      if (before === null && !entry) await vault.create(path, text);
      else if (before !== null && file(entry)) {
        await vault.process(entry, old => {
          live(current);
          if (old !== before || vault.getAbstractFileByPath(path) !== entry) throw new Error("Statistics file changed");
          return text;
        });
      } else throw new Error("Statistics file changed");
      live(current);
      const saved = vault.getAbstractFileByPath(path);
      if (!file(saved) || await vault.read(saved) !== text) throw new Error("Statistics file not confirmed");
      await verified();
      if (vault.getAbstractFileByPath(path) !== saved) throw new Error("Statistics file changed");
      live(current);
    },
  };
}

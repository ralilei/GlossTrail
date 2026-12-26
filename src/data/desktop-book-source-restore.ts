import type { DataAdapter, EventRef, Stat, TAbstractFile, TFile, Vault } from "obsidian";
import type { BookRecordRestorePlacement, BookSourceRestorePlacement, BookSourceRestorePlacementReceipt, VaultAdapter } from "./adapter-contracts";
import { createDomainError, errorResult, invalidInput, isResult, isSafeRelativePath, okResult, operationContextError,
  securityRejected, unsupported, type DomainError, type OperationContext, type Result } from "./contracts";
import { portableSourcePathKey, type createWorkspacePaths } from "./v3-paths";
import { bindSourceRestoreCopy, isRestoreFile as isFile, isRestoreFolder as isFolder, sameRestoreFileStat as sameStat,
  watchRestorePlacementSlot } from "./workspace-artifacts-source-restore";

/** The real SDK constructor is the capability boundary, not a version or a method-shaped object. */
export interface DesktopBookSourceRestoreHost {
  desktopApp: boolean;
  FileSystemAdapter: typeof import("obsidian").FileSystemAdapter;
  CapacitorAdapter?: typeof import("obsidian").CapacitorAdapter;
}

class Refusal extends Error {
  constructor(readonly reason: DomainError) { super(reason.message); }
}
function conflict(message: string): never { throw new Refusal(createDomainError("conflict", { message })); }
// eslint-disable-next-line @typescript-eslint/unbound-method -- Brand-check the SDK's Buffer across host realms.
const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")!.get!;
// The SDK normalizes these two spaces. An exact registered path must never be silently rewritten.
const sdkSpaceAliases = /[\u00A0\u202F]/u;
const readMethods = ["stat", "list", "exists", "readBinary"] as const;
const copyMethods = [...readMethods, "copy", "getFullPath"] as const;
const createMethods = ["getAbstractFileByPath", "createBinary"] as const;
const stagingMethods = [...createMethods, "createFolder", "on", "offref"] as const;
const desktopCollisionUnsupported = "The desktop adapter did not report an exclusive file collision";
type CopyProof = { prototype: object; sdk: readonly unknown[]; state: "checking" | "proven" | "unsupported" };
type AdapterState = { proof?: CopyProof; active: Set<string>; indeterminate: Set<string>; issuedPrivateSlots: Set<string> };
const adapterStates = new WeakMap<object, AdapterState>();

function exclusiveCollision(cause: unknown, [source, destination]: readonly [string, string]): boolean {
  if (Object.prototype.toString.call(cause) !== "[object Error]") return false;
  const hasData = (key: string, expected: string) => Object.getOwnPropertyDescriptor(cause, key)?.value === expected;
  // Native EEXIST alone says nothing about where the copy was attempted.
  return !Object.hasOwn(cause as object, "cause") && hasData("code", "EEXIST") && hasData("syscall", "copyfile")
    && hasData("path", source) && hasData("dest", destination);
}

export function captureDesktopBookSourceRestoration(vault: Vault, host: DesktopBookSourceRestoreHost | undefined,
  paths: ReturnType<typeof createWorkspacePaths>): VaultAdapter["restoreBookSourceIfAbsent"] {
  return captureDesktopBookAssetRestoration(vault, host, paths, "source");
}
export function captureDesktopBookRecordRestoration(vault: Vault, host: DesktopBookSourceRestoreHost | undefined,
  paths: ReturnType<typeof createWorkspacePaths>): VaultAdapter["restoreBookRecordIfAbsent"] {
  return captureDesktopBookAssetRestoration(vault, host, paths, "record");
}

function captureDesktopBookAssetRestoration(vault: Vault, host: DesktopBookSourceRestoreHost | undefined,
  paths: ReturnType<typeof createWorkspacePaths>, kind: "source" | "record") {
  const mobileSource = host?.desktopApp === false && kind === "source";
  const Adapter = host?.desktopApp === true ? host.FileSystemAdapter : host?.CapacitorAdapter;
  if (typeof Adapter !== "function") return;
  const standard = Adapter.prototype;
  const adapter = vault.adapter as DataAdapter & { getFullPath(path: string): string };
  if (!standard || !adapter) return;
  const prototype = Reflect.getPrototypeOf(adapter);
  // Only mobile EPUB uses normal SDK creation and accepts instance-bound methods or an SDK subclass.
  const admittedPrototype = () => Adapter.prototype === standard && (mobileSource
    ? Object.prototype.isPrototypeOf.call(standard, adapter) : prototype === standard);
  if (!prototype || !admittedPrototype()) return;
  const receiver = mobileSource ? adapter : standard as typeof adapter;
  const sdkNames = mobileSource ? readMethods : copyMethods;
  const vaultNames = mobileSource ? createMethods : stagingMethods;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Capture identity before binding the real receiver.
  const sdk = sdkNames.map(key => receiver[key]);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Vault methods may be instance methods.
  const methods = vaultNames.map(key => vault[key]);
  if ([...sdk, ...methods].some(method => typeof method !== "function")) return;
  const sdkCurrent = () => {
    if (vault.adapter !== adapter || Object.getPrototypeOf(adapter) !== prototype || !admittedPrototype()) return false;
    return sdkNames.every((key, index) => (mobileSource || !Object.hasOwn(adapter, key)) && adapter[key] === sdk[index])
      && vaultNames.every((key, index) => vault[key] === methods[index]);
  };
  if (!sdkCurrent()) return;
  const lookup = vault.getAbstractFileByPath.bind(vault);
  const create = vault.createBinary.bind(vault);
  const stat = adapter.stat.bind(adapter), list = adapter.list.bind(adapter);
  const exists = adapter.exists.bind(adapter), read = adapter.readBinary.bind(adapter);
  const strict = mobileSource ? undefined : { copy: adapter.copy.bind(adapter), fullPath: adapter.getFullPath.bind(adapter),
    mkdir: vault.createFolder.bind(vault), on: vault.on.bind(vault), offref: vault.offref.bind(vault) };
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Optional exact-object cleanup binds at dispatch.
  const removeFile = strict && typeof vault.delete === "function" ? vault.delete : undefined;
  const priorState = adapterStates.get(adapter);
  const state: AdapterState = priorState ?? { active: new Set(), indeterminate: new Set(), issuedPrivateSlots: new Set() };
  if (!priorState) adapterStates.set(adapter, state);
  const { active, indeterminate, issuedPrivateSlots } = state;
  const workspace = `${paths.V3_ROOT}/workspace`;

  return async (input: BookSourceRestorePlacement | BookRecordRestorePlacement, context: OperationContext): Promise<Result<BookSourceRestorePlacementReceipt>> => {
    const malformed = operationContextError(context);
    if (malformed) return errorResult(context?.operationId, malformed);
    context = Object.freeze({ ...context });
    const { operationId, bookId, signal } = context;
    const bookPath = bookId && paths.v3BookPath(bookId, "books");
    const reject = (reason: DomainError): never => { throw new Refusal(reason); };
    let key: string | undefined, stage: { readonly path: string; readonly dispatched: boolean } | undefined;
    let target: ReturnType<typeof watchRestorePlacementSlot> | undefined;
    let mobileCreateDispatched = false;
    let release: EventRef | undefined, probeClaim: CopyProof | undefined;
    try {
      const { path, bytes, verifyScope, isCurrent } = input;
      const validRole = kind === "source" ? !("role" in input) && paths.pattern(/^library\/[^/]+\.epub$/).test(path)
        : "role" in input && (input.role === "note" ? paths.pattern(/^notes\/[^/]+\.md$/).test(path)
          : input.role === "state" && !!bookId && path === paths.v3BookPath(bookId, "states"));
      if (!validRole || typeof bookPath !== "string" || paths.validateV3PhysicalPath(path)
        || path !== path.normalize("NFC") || sdkSpaceAliases.test(path)) {
        return errorResult(operationId, securityRejected("Book asset placement requires its canonical workspace path and Book scope"));
      }
      const destinationFolder = path.slice(0, path.lastIndexOf("/"));
      const hasBytes = ArrayBuffer.isView(bytes) && Object.prototype.toString.call(bytes) === "[object Uint8Array]" && bytes.byteLength > 0;
      if (!hasBytes || typeof verifyScope !== "function" || typeof isCurrent !== "function") {
        return errorResult(operationId, invalidInput("EPUB placement requires nonempty bytes and a live scope"));
      }
      if (!sdkCurrent()) return errorResult(operationId, securityRejected("The book placement adapter changed"));
      if (signal.aborted || isCurrent() !== true) return errorResult(operationId, createDomainError("cancelled"));
      const pathKey = portableSourcePathKey(path);
      if (indeterminate.has(pathKey)) return errorResult(operationId, createDomainError("partial", {
        message: "An earlier EPUB copy requires independent verification; it will not be dispatched again",
      }));
      if (active.has(pathKey)) return errorResult(operationId, createDomainError("conflict", { message: "EPUB placement is already in flight" }));
      active.add(pathKey); key = pathKey;
      const expected = Uint8Array.from(bytes);
      const rootFolders: string[] = [];
      for (const part of paths.V3_ROOT.split("/")) rootFolders.push(rootFolders.length ? `${rootFolders[rootFolders.length - 1]}/${part}` : part);
      const folders = [...rootFolders, destinationFolder, workspace, `${workspace}/books`].map(slot => {
        const node = lookup(slot);
        if (!isFolder(node) || node.path !== slot) return conflict("An EPUB placement parent is unavailable");
        return { slot, node };
      });
      const folderAt = (slot: string) => folders.find(entry => entry.slot === slot)!.node;
      const guards = [paths.V3_MARKER, bookPath].map(slot => {
        const node = lookup(slot);
        if (!isFile(node) || node.path !== slot) return conflict("The canonical Book or workspace marker is unavailable");
        return { slot, node, snapshot: { ...node.stat } };
      });
      const sameObject = ({ slot, node }: { slot: string; node: TAbstractFile }) => node.path === slot && lookup(slot) === node;
      const current = () => {
        if (signal.aborted || isCurrent() !== true) reject(createDomainError("cancelled"));
        if (!sdkCurrent() || !folders.every(sameObject) || !guards.every(entry => sameObject(entry) && sameStat(entry.node.stat, entry.snapshot))) {
          conflict("The EPUB placement scope or SDK objects changed");
        }
      };
      const scope = async () => {
        current();
        const response = await verifyScope(context);
        if (!isResult(response) || response.operationId !== operationId || response.ok && response.value !== undefined) {
          reject(securityRejected("Invalid EPUB placement scope result"));
        }
        if (!response.ok) reject(response.error);
        current();
      };
      const indexedSlot = (parent: string, slot: string, node: TAbstractFile | null) => {
        const owner = folderAt(parent), wanted = portableSourcePathKey(slot);
        const matches = owner.children.filter(entry => portableSourcePathKey(entry.path) === wanted);
        return lookup(slot) === node && (node === null ? matches.length === 0
          : node.path === slot && node.parent === owner && matches.length === 1 && matches[0] === node);
      };
      const inspectSlot = async (parent: string, slot: string, node: TAbstractFile | null): Promise<Stat | null> => {
        const verifyIndex = () => { if (!indexedSlot(parent, slot, node)) conflict("EPUB placement slot or portable alias changed"); };
        const kind = node === null ? null : isFolder(node) ? "folder" : "file";
        current(); verifyIndex();
        // Disk listing can show a portable alias before the SDK's index does.
        const listing = await list(parent), prefix = `${parent}/`;
        const scan = (names: string[]) => names.filter(name => {
          if (!isSafeRelativePath(name) || !name.startsWith(prefix) || name.slice(prefix.length).includes("/")) {
            conflict("EPUB placement folder listing is not an exact direct-child inventory");
          }
          return portableSourcePathKey(name) === portableSourcePathKey(slot);
        });
        const files = scan(listing.files), directories = scan(listing.folders);
        const agrees = (members: string[], required: boolean) => required ? members.length === 1 && members[0] === slot : members.length === 0;
        if (!agrees(files, kind === "file") || !agrees(directories, kind === "folder")) {
          conflict("EPUB placement encountered an occupied slot or portable alias");
        }
        const physical = await stat(slot);
        if (kind === null ? physical !== null || await exists(slot) : physical?.type !== kind) conflict("The physical EPUB placement slot changed");
        current(); verifyIndex();
        return physical;
      };
      const checkBytes = async (parent: string, slot: string, file: TFile, original?: Stat, wanted = expected) => {
        const before = await inspectSlot(parent, slot, file);
        const raw = await read(slot);
        let matches = bufferLength.call(raw) === wanted.length;
        if (matches) {
          const observed = new Uint8Array(raw);
          for (let i = 0; matches && i < wanted.length; ++i) matches = observed[i] === wanted[i];
        }
        const after = await stat(slot);
        current();
        if (!before || !after || after.type !== "file" || !sameStat(before, after) || !indexedSlot(parent, slot, file)
          || !matches || original && !sameStat(original, after)) return conflict("EPUB bytes, identity or file type changed during readback");
        return after;
      };

      await scope();
      await inspectSlot(destinationFolder, path, null);
      if (!strict) {
        // Checked vacancy is not a cross-device lock; never adopt someone else's indexed file.
        current();
        if (!indexedSlot(destinationFolder, path, null)) conflict("The registered EPUB path is no longer empty");
        mobileCreateDispatched = true;
        const created = await create(path, expected.slice().buffer);
        if (!isFile(created) || created.path !== path) conflict("The host did not return the registered EPUB");
        let elapsed = 0, delay = 16;
        while (!indexedSlot(destinationFolder, path, created)) {
          current();
          const found = lookup(path), parent = folderAt(destinationFolder);
          if (created.path !== path || found && found !== created || created.parent && created.parent !== parent
            || parent.children.some(child => child !== created && portableSourcePathKey(child.path) === pathKey) || elapsed >= 2000) {
            conflict("The created EPUB could not be confirmed in its registered folder");
          }
          const interval = Math.min(delay, 2000 - elapsed);
          await new Promise<void>(resolve => window.setTimeout(resolve, interval));
          elapsed += interval;
          delay = Math.min(200, delay * 2);
        }
        await scope();
        const observed = await checkBytes(destinationFolder, path, created);
        current();
        if (observed.size !== expected.byteLength || !indexedSlot(destinationFolder, path, created)) conflict("The verified EPUB size or identity changed");
        return okResult(operationId, { path, staging: "cleared" });
      }

      const { copy, fullPath, mkdir, on } = strict;
      const copyEndpoints = (from: string, to: string) => {
        const endpoints = [fullPath(from), fullPath(to)] as const;
        if (endpoints.some(endpoint => typeof endpoint !== "string" || !endpoint) || endpoints[0] === endpoints[1]) {
          throw new Refusal(unsupported("The desktop adapter did not resolve distinct copy endpoints"));
        }
        return endpoints;
      };
      const shared = state.proof;
      let proof: CopyProof;
      if (shared?.prototype === prototype && sdk.every((method, index) => shared.sdk[index] === method)) {
        if (shared.state === "unsupported") reject(unsupported(desktopCollisionUnsupported));
        if (shared.state === "checking") conflict("Copy verification is already in flight");
        proof = shared;
      } else {
        proof = { prototype, sdk, state: "checking" };
        probeClaim = state.proof = proof;
      }
      const targetSlot = watchRestorePlacementSlot(path);
      target = targetSlot;
      const vacantDestination = () => !targetSlot.replaced && indexedSlot(destinationFolder, path, null);
      const technical = bindSourceRestoreCopy(paths, !!probeClaim, issuedPrivateSlots, {
        current, stat, create, refuse: reject,
        vacant: member => inspectSlot(artifacts, member, null),
        checkBytes: (member, file, wanted, snapshot) => checkBytes(artifacts, member, file, snapshot, wanted),
        indexed: (member, file) => indexedSlot(artifacts, member, file),
        canCreate: vacantDestination,
        remove: removeFile && (file => {
          if (vault.delete !== removeFile) conflict("The technical file removal capability changed");
          return removeFile.call(vault, file, false);
        }),
      });
      if ("code" in technical) return errorResult(operationId, technical);
      const { root: artifacts, candidate: privateCandidate, probe } = technical;
      const candidate = privateCandidate.path;
      stage = privateCandidate;
      let artifactFolder = lookup(artifacts);
      if (artifactFolder === null) {
        // A shared container can be created on first use but is never owned for deletion.
        await inspectSlot(workspace, artifacts, null);
        current();
        artifactFolder = await mkdir(artifacts);
      }
      if (!isFolder(artifactFolder)) return conflict("The exact technical artifacts folder is unavailable");
      await inspectSlot(workspace, artifacts, artifactFolder);
      folders.push({ slot: artifacts, node: artifactFolder });
      release = on("create", node => {
        targetSlot.observeCreate(node);
        technical.observeCreate(node);
      });
      await privateCandidate.create(expected);
      if (probe) {
        // Throwing on the exact occupied private pair is necessary but not sufficient.
        await probe.create(Uint8Array.of(expected[0] ^ 0xff));
        const pair = copyEndpoints(probe.path, candidate);
        const candidateStat = await stat(candidate), probeStat = await stat(probe.path);
        current();
        if (!privateCandidate.matches(candidateStat) || !probe.matches(probeStat)) conflict("The private copy probe changed");
        let exclusive = false;
        try { await copy(probe.path, candidate); }
        catch (cause) { exclusive = exclusiveCollision(cause, pair); }
        current();
        if (state.proof !== proof) conflict("Copy verification changed");
        if (!exclusive) {
          proof.state = "unsupported";
          reject(unsupported(desktopCollisionUnsupported));
        }
      }

      await scope();
      await privateCandidate.verify();
      await inspectSlot(destinationFolder, path, null);
      const pair = copyEndpoints(candidate, path);
      const latestStage = await stat(candidate);
      current();
      if (!privateCandidate.matches(latestStage) || !vacantDestination()) conflict("EPUB placement endpoints changed before copy");
      if (state.proof !== proof) conflict("Copy verification is no longer current");
      if (probe) proof.state = "proven";
      if (proof.state !== "proven") conflict("Copy verification is no longer current");
      // The SDK exclusive copy is the no-overwrite mechanism; these checks are not a filesystem lease.
      targetSlot.dispatch();
      let receipt: unknown;
      try { receipt = await copy(candidate, path); }
      catch (cause) {
        if (targetSlot.event || !sdkCurrent() || state.proof !== proof || !exclusiveCollision(cause, pair)) throw cause;
        return errorResult(operationId, createDomainError("conflict", {
          message: "A file occupied the EPUB destination during the exclusive copy", cause: { stagePath: candidate },
        }));
      }
      const placed = targetSlot.event;
      if (receipt !== undefined || !placed || !isFile(placed) || targetSlot.replaced) return conflict("The copy did not report one new EPUB file");
      await scope();
      const publishedStat = await checkBytes(destinationFolder, path, placed);
      const indexedStat = { ...placed.stat };
      const publishedCurrent = () => !targetSlot.replaced && indexedSlot(destinationFolder, path, placed) && sameStat(placed.stat, indexedStat);
      const verifyCanonical = async () => {
        await scope();
        await checkBytes(destinationFolder, path, placed, publishedStat);
        if (!publishedCurrent()) conflict("The published EPUB changed during verification");
      };
      const staging = await technical.retireVerified({ verify: verifyCanonical, stat: () => stat(path),
        current: latest => !!latest && latest.type === "file" && sameStat(latest, publishedStat) && publishedCurrent() });
      await verifyCanonical();
      return okResult(operationId, { path, staging: technical.slotsWereReoccupied() ? "retained" : staging });
    } catch (cause) {
      const stagePath = stage?.path;
      if (mobileCreateDispatched || target?.dispatched) {
        if (key) indeterminate.add(key);
        return errorResult(operationId, createDomainError("partial", {
          message: "EPUB placement outcome requires independent verification; the canonical file was not removed by recovery", cause: { stagePath, cause },
        }));
      }
      const failure = cause instanceof Refusal ? cause.reason : createDomainError("failed", { message: "Could not prepare private EPUB staging", cause });
      return errorResult(operationId, stage?.dispatched ? { ...failure, cause: { stagePath, cause: failure.cause } } : failure);
    } finally {
      if (probeClaim?.state === "checking" && probeClaim === state.proof) state.proof = undefined;
      if (release) {
        try { strict?.offref(release); } catch { /* Observer cleanup must not overwrite the receipt. */ }
      }
      if (key) active.delete(key);
    }
  };
}

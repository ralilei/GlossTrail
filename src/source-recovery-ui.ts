import { archiveFileSource } from "./backup-restore-ui";
import { openBackupArchiveSource } from "./data/backup-source";
import { isSafeRelativePath, type DomainError, type OperationContext, type Result } from "./data/contracts";
import { SOURCE_PLACEMENT_UNAVAILABLE, type RestoreBookSourceOutcome, type RestoreBookSourceRequest } from "./data/library-source-recovery";
import { VAULT_SOURCE_CANDIDATE_CHANGED, VAULT_SOURCE_CANDIDATES_UNVERIFIED, type VaultSourceRecoveryCandidate } from "./data/vault-source-recovery-candidates";
import { validateBookDocumentV3 } from "./data/v3-models";
import { uiText } from "./i18n";

export type SourceRecoveryTarget = Omit<RestoreBookSourceRequest, "bytes" | "verifyOnly">;

export function sourcePlacementFailureText(error: Pick<DomainError, "code" | "message">, path?: string): string | undefined {
  if (error.code === "partial" && isSafeRelativePath(path)) {
    return uiText("The original EPUB could not be verified at {0}. Refresh and check the file before trying again.", path);
  }
  if (error.code !== "unsupported") return undefined;
  const summary = error.message === SOURCE_PLACEMENT_UNAVAILABLE ? uiText(SOURCE_PLACEMENT_UNAVAILABLE)
    : uiText("This vault cannot confirm a safe, no-overwrite copy. The original EPUB was not placed.");
  return isSafeRelativePath(path)
    ? `${summary} ${uiText("If the destination is empty, copy the exact original EPUB to {0} without overwriting any file. Then refresh the list.", path)}` : summary;
}

function isMatchingVaultCandidate(value: unknown, target: SourceRecoveryTarget): value is VaultSourceRecoveryCandidate {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>, expected = target.expectedSource;
  return typeof candidate.path === "string" && isSafeRelativePath(candidate.path) && /\.epub$/i.test(candidate.path)
    && candidate.byteSize === expected.byteSize && typeof candidate.sha256 === "string"
    && /^[a-f0-9]{64}$/i.test(candidate.sha256) && candidate.sha256.toLowerCase() === expected.sha256.toLowerCase();
}
function isAbortError(error: unknown): boolean { return !!error && typeof error === "object" && "name" in error && error.name === "AbortError"; }
function recoveryErrorText(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return uiText(fallback);
  return error.message === VAULT_SOURCE_CANDIDATES_UNVERIFIED || error.message === VAULT_SOURCE_CANDIDATE_CHANGED ? uiText(error.message) : error.message;
}

/** Read only the selected source member. Identifying a backup never grants restoration authority. */
export async function readSourceRecoveryFile(file: File, view: Window | null, target: SourceRecoveryTarget, context: OperationContext): Promise<Uint8Array> {
  const mismatch = () => new Error(uiText("Choose the same edition of the original EPUB."));
  if (context.signal.aborted) throw new Error(uiText("Cancel"));
  if (/\.epub$/i.test(file.name)) {
    if (file.size !== target.expectedSource.byteSize || file.size <= 0) throw mismatch();
    // Only the data service can validate these bytes for a write.
    if (typeof file.arrayBuffer === "function") return new Uint8Array(await file.arrayBuffer());
    const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result && typeof reader.result !== "string") resolve(reader.result);
        else reject(mismatch());
      };
      reader.onerror = reader.onabort = () => reject(mismatch());
      reader.readAsArrayBuffer(file);
    });
    return new Uint8Array(buffer);
  }
  if (!/\.zip$/i.test(file.name)) throw mismatch();
  const opened = await openBackupArchiveSource(archiveFileSource(file, view), file.name, context);
  const invalid = () => new Error(uiText("Choose a verified full backup containing this book’s original EPUB."));
  if (!opened.ok) throw invalid();
  const source = opened.value, manifest = source.report.manifest, bookPath = `workspace/books/${target.bookId}.json`;
  if (manifest.profile !== "full" || !manifest.sourceIncluded || manifest.workspaceId !== target.workspaceId
    || !manifest.files.some(file => file.kind === "workspace" && file.path === bookPath)) throw invalid();
  const bookBytes = await source.read(bookPath, context);
  if (!bookBytes.ok) throw invalid();
  const book = validateBookDocumentV3(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bookBytes.value)));
  if (!book.ok || book.value.bookId !== target.bookId) throw invalid();
  const original = book.value.source;
  if (original.sha256 !== target.expectedSource.sha256 || original.byteSize !== target.expectedSource.byteSize) throw mismatch();
  if (!manifest.files.some(file => file.kind === "source" && file.path === original.path && file.sha256 === original.sha256 && file.bytes === original.byteSize)) throw invalid();
  const bytes = await source.read(original.path, context);
  if (!bytes.ok) throw invalid();
  return bytes.value;
}

type RecoveryPanelOwner = {
  title: string; signal: AbortSignal; current(): boolean;
  importToLibrary?: boolean;
  manualPlacementPath?: string;
  beforeRestore?(context: OperationContext): Promise<void>;
  restore(bytes: Uint8Array, context: OperationContext): Promise<Result<RestoreBookSourceOutcome>>;
  restoreFromBackup?(context: OperationContext): Promise<Result<RestoreBookSourceOutcome>>;
  findVaultCandidates?(context: OperationContext): Promise<readonly VaultSourceRecoveryCandidate[]>;
  readVaultCandidate?(path: string, context: OperationContext): Promise<Uint8Array>;
  refresh(): void;
  completed(outcome: RestoreBookSourceOutcome): void;
};

export function mountSourceRecovery(container: HTMLElement, target: SourceRecoveryTarget, owner: RecoveryPanelOwner) {
  const doc = container.ownerDocument, controller = new AbortController(), abort = () => controller.abort();
  container.classList.add("obe-g2-dialog", "obe-g2-source-recovery");
  owner.signal.addEventListener("abort", abort, { once: true });
  const ownerCurrent = () => !owner.signal.aborted && owner.current();
  const current = () => !controller.signal.aborted && container.isConnected && ownerCurrent();
  const body = doc.createElement("div"), footer = doc.createElement("div");
  body.className = "obe-g2-dialog-body"; footer.className = "obe-g2-dialog-footer";
  const intro = doc.createElement("p"), label = doc.createElement("label"), input = doc.createElement("input"), status = doc.createElement("p");
  intro.className = "obe-g2-dialog-intro";
  intro.textContent = owner.importToLibrary
    ? uiText("The original EPUB for {0} will be checked before the book is put back in the library. Your notes and reading progress will not change.", owner.title)
    : uiText("Only the original EPUB for {0} will be restored. Notes, progress and library membership will not change.", owner.title);
  label.className = "obe-g2-dialog-label";
  input.type = "file"; input.accept = ".epub,.zip";
  label.append(doc.createTextNode(uiText("Choose the original EPUB or a full backup ZIP")), input);
  body.append(intro, label);

  function makeAction(action: string, key: string) {
    const button = doc.createElement("button");
    button.type = "button"; button.dataset.action = action; button.textContent = uiText(key);
    return button;
  }
  const candidateRegion = doc.createElement("div"), candidateButtons: HTMLButtonElement[] = [];
  candidateRegion.className = "obe-g2-vault-candidates";
  candidateRegion.setAttribute("role", "region"); candidateRegion.setAttribute("aria-label", uiText("Matching original EPUB paths in this Vault"));
  const findButton = owner.findVaultCandidates && owner.readVaultCandidate ? makeAction("find-vault-epub", "Search this Vault for the original EPUB") : null;
  const backupButton = owner.restoreFromBackup ? makeAction("restore-from-backup", "Restore from the library’s verified full backup") : null;
  function appendAction(button: HTMLButtonElement) {
    const area = doc.createElement("div"); area.className = "obe-g2-dialog-actions";
    area.append(button); body.append(area);
  }
  if (findButton) { appendAction(findButton); body.append(candidateRegion); }
  if (backupButton) appendAction(backupButton);
  const submit = makeAction("restore-original-epub", "Restore original EPUB");
  submit.className = "obe-g2-dialog-primary"; submit.disabled = true;
  status.className = "obe-g2-dialog-status";
  status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); status.setAttribute("aria-atomic", "true");
  footer.append(status, submit); container.append(body, footer);

  let busy = false, uncertain = false, candidateGeneration = 0;
  function makeContext(failure: string): OperationContext {
    try {
      return { operationId: crypto.randomUUID(), bookId: target.bookId, generation: 0, signal: controller.signal };
    } catch {
      throw new Error(uiText(failure));
    }
  }
  const available = () => current() && !busy && !uncertain;
  function updateDisabled() {
    container.setAttribute("aria-busy", String(busy));
    input.disabled = busy || uncertain || !current();
    submit.disabled = busy || uncertain || !current() || input.files?.length !== 1;
    for (const button of [backupButton, findButton, ...candidateButtons]) {
      if (button) button.disabled = busy || uncertain || !current();
    }
  }
  function clearCandidates() {
    ++candidateGeneration;
    for (const button of candidateButtons) button.onclick = null;
    candidateButtons.length = 0;
    candidateRegion.replaceChildren();
  }

  async function dispatch(context: OperationContext, action: () => Promise<Result<RestoreBookSourceOutcome>>) {
    let dispatched = false, refreshed = false;
    try {
      if (!current()) return;
      if (owner.beforeRestore) {
        await owner.beforeRestore(context);
        if (!current()) return;
      }
      dispatched = true; uncertain = true;
      const reply = await action();
      const invalid = () => new Error("Unconfirmed source recovery response");
      if (!reply || reply.operationId !== context.operationId) throw invalid();
      if (!reply.ok) {
        uncertain = reply.error.code === "partial";
        throw new Error(sourcePlacementFailureText(reply.error, owner.manualPlacementPath)
          ?? (reply.error.code === "failed" ? uiText("Could not restore the original EPUB.")
            : uiText("The original did not match, or its destination changed. Nothing was overwritten.")));
      }
      const outcome = reply.value;
      if (outcome.bookId !== target.bookId || outcome.workspaceId !== target.workspaceId
        || outcome.kind !== "book-source-restored" || !["restored", "already-present"].includes(outcome.status)) throw invalid();
      if (current()) { owner.refresh(); refreshed = true; owner.completed(outcome); }
    } finally {
      if (dispatched && !refreshed && ownerCurrent()) owner.refresh();
    }
  }

  async function performRestore(labelKey: string, action: (context: OperationContext) => Promise<void>, clearFile = false) {
    busy = true; status.textContent = uiText(labelKey); updateDisabled();
    try { await action(makeContext("Could not restore the original EPUB.")); }
    catch (error) {
      if (controller.signal.aborted || isAbortError(error)) { if (current()) status.textContent = ""; return; }
      if (current()) status.textContent = uncertain ? uiText("The restore result is uncertain. Close this window and recheck the book before trying again.")
        : recoveryErrorText(error, "Could not restore the original EPUB.");
    } finally {
      busy = false;
      if (current()) { if (clearFile) input.value = ""; updateDisabled(); }
    }
  }
  function restoreVaultCandidate(path: string, generation: number) {
    if (!available() || generation !== candidateGeneration || !owner.readVaultCandidate) return;
    return performRestore("Rechecking the selected Vault EPUB…", async context => {
      const bytes = await owner.readVaultCandidate!(path, context);
      if (!current() || generation !== candidateGeneration) return;
      await dispatch(context, () => owner.restore(bytes, context));
    });
  }
  function showCandidates(raw: unknown, generation: number) {
    if (!Array.isArray(raw)) throw new Error(VAULT_SOURCE_CANDIDATES_UNVERIFIED);
    const candidates: VaultSourceRecoveryCandidate[] = [];
    for (const row of raw as unknown[]) {
      if (!isMatchingVaultCandidate(row, target)) throw new Error(VAULT_SOURCE_CANDIDATES_UNVERIFIED);
      candidates.push(row);
    }
    if (!candidates.length) { status.textContent = uiText("No Vault EPUB matched this book’s original."); return; }
    const heading = doc.createElement("p"); heading.className = "obe-g2-dialog-section-title";
    heading.textContent = uiText("Exact matching EPUB paths in this Vault");
    const list = doc.createElement("ul"); list.className = "obe-g2-vault-candidate-list"; list.setAttribute("role", "list");
    for (const candidate of candidates) {
      const item = doc.createElement("li"), button = doc.createElement("button");
      button.type = "button"; button.className = "obe-g2-dialog-choice"; button.dataset.action = "restore-vault-epub"; button.dataset.path = candidate.path;
      button.textContent = uiText("Restore from {0}", candidate.path);
      button.onclick = () => { void restoreVaultCandidate(candidate.path, generation); };
      candidateButtons.push(button); item.append(button); list.append(item);
    }
    candidateRegion.append(heading, list);
    status.textContent = uiText("Found {0} exact Vault EPUB match(es). Select a path to restore.", candidates.length);
  }
  if (findButton) findButton.onclick = async () => {
    if (!available() || !owner.findVaultCandidates) return;
    clearCandidates(); busy = true; status.textContent = uiText("Searching this Vault for an exact size and hash match…"); updateDisabled();
    const generation = candidateGeneration;
    try {
      const candidates = await owner.findVaultCandidates(makeContext(VAULT_SOURCE_CANDIDATES_UNVERIFIED));
      if (current() && generation === candidateGeneration) showCandidates(candidates, generation);
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) { if (current()) status.textContent = ""; return; }
      if (current()) status.textContent = recoveryErrorText(error, VAULT_SOURCE_CANDIDATES_UNVERIFIED);
    } finally { busy = false; if (current()) updateDisabled(); }
  };
  input.onchange = () => { if (!busy && !uncertain) { status.textContent = ""; updateDisabled(); } };
  submit.onclick = () => {
    const file = input.files?.[0]; if (!file || !available()) return;
    return performRestore("Checking the selected original…", async context => {
      const bytes = await readSourceRecoveryFile(file, doc.defaultView, target, context);
      if (current()) await dispatch(context, () => owner.restore(bytes, context));
    }, true);
  };
  if (backupButton) backupButton.onclick = () => {
    if (!available()) return;
    return performRestore("Restoring the original EPUB from the library backup…", context => dispatch(context, () => owner.restoreFromBackup!(context)));
  };
  return () => {
    abort(); owner.signal.removeEventListener("abort", abort);
    input.onchange = null; submit.onclick = null;
    if (backupButton) backupButton.onclick = null;
    if (findButton) findButton.onclick = null;
    clearCandidates();
  };
}

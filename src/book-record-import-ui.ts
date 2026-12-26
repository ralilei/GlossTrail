import { archiveFileSource } from "./backup-restore-ui";
import { isResult, type DomainError, type OperationContext, type Result } from "./data/contracts";
import type { BookSourceTarget } from "./data/library-source-recovery";
import type { BookRecordDifference, BookRecordImportBackup, BookRecordImportCandidate, BookRecordImportOutcome, BookRecordImportSelection, BookRecordSummary, SelectedBookRecordBackup } from "./data/library-record-import";
import { getIntlLocale, uiText } from "./i18n";

function noteStatusText(note: BookRecordSummary["note"]) {
  if (note === "missing") return uiText("Note: missing");
  if (note === "empty") return uiText("Note: empty");
  return uiText("Note: contains content");
}

function positionText(summary: BookRecordSummary) {
  if (!summary.position) return uiText("No reading position saved.");
  if (summary.position.progress === undefined) return uiText("Reading position saved.");
  return uiText("Reading position: {0}%", Math.round(summary.position.progress * 100));
}

function differenceText(item: BookRecordDifference): string {
  switch (item) {
    case "note-body": return uiText("Note body differs.");
    case "note-document": return uiText("Note file differs.");
    case "reading-position": return uiText("Reading position differs.");
    case "reading-state": return uiText("Other reading state differs.");
    case "annotations": return uiText("Highlights differ.");
    case "bookmarks": return uiText("Bookmarks differ.");
  }
}

function importError(error: DomainError) {
  if (error.code === "partial") return (error.cause as { kind?: string } | undefined)?.kind === "book-record-import-pending"
    ? uiText("An earlier reading-record import is incomplete. Select its original backup to continue.")
    : uiText("The reading-record import result could not be verified. Recheck the book before trying again.");
  if (error.code === "stale" && (error.cause as { kind?: string } | undefined)?.kind === "book-record-target-changed") {
    return uiText("This book’s reading records changed after the preview. Preview the backup again.");
  }
  if (error.code === "unsupported") {
    if ((error.cause as { kind?: string } | undefined)?.kind === "legacy-paired-record-replacement") {
      return uiText("Reading records could not be imported. This older library format does not support full replacement.");
    }
    return uiText("This library or backup format does not support importing reading records here.");
  }
  if (error.code === "source-changed" || error.code === "missing") return uiText("The original EPUB is missing or different. Choose the same edition.");
  if (error.code === "conflict") return uiText("Current or historical reading records already exist, or the backup cannot be matched safely. Nothing was overwritten.");
  return uiText("Could not verify the reading records. Select the backup again.");
}

/** Book-scoped; choosing a package is never a publication or automatic candidate selection. */
export function mountBookRecordImport(container: HTMLElement, target: BookSourceTarget, owner: {
  title: string; signal: AbortSignal; current(): boolean; close(): void;
  selectedBackup?: { selection: SelectedBookRecordBackup; label: string };
  /** Backup embeds this fixed-source variant in its own operation panel. */
  embeddedBackupReview?: boolean;
  run?<T>(kind: "record-review-preview" | "record-review-replace" | "record-review-fill" | "record-review-continue",
    execute: (context: OperationContext) => Promise<Result<T>>): Promise<Result<T>>;
  list(context: OperationContext): Promise<Result<readonly BookRecordImportBackup[]>>;
  preview(selection: BookRecordImportSelection, context: OperationContext): Promise<Result<readonly BookRecordImportCandidate[]>>;
  commit(token: string, context: OperationContext): Promise<Result<BookRecordImportOutcome>>;
  replace?(token: string, context: OperationContext): Promise<Result<BookRecordImportOutcome>>;
  canPublish(): boolean;
  refresh(): void;
  completed(outcome: BookRecordImportOutcome, action: "import" | "fill" | "replace"): void;
}) {
  const doc = container.ownerDocument, aborter = new AbortController();
  const backupReview = owner.embeddedBackupReview === true;
  const modalHost = backupReview ? null : container.closest<HTMLElement>(".modal-container");
  container.classList.add("obe-g2-dialog", "obe-g2-record-import");
  if (backupReview) container.classList.add("obe-v3-backup-record-review");
  modalHost?.classList.add("obe-g2-record-import-host");
  const fixed = owner.selectedBackup && { selection: { ...owner.selectedBackup.selection }, label: owner.selectedBackup.label };
  type PreviewSource = { kind: "vault"; root: string } | { kind: "archive"; file: File } | SelectedBookRecordBackup;
  let previewGeneration = 0, submissionDispatched = false;
  let activePreview: { controller: AbortController; generation: number; source: PreviewSource; dispatched: boolean; discardAfterRun: boolean } | null = null;
  // A successful preview's signal still owns its tokens after the read settles.
  let previewAuthorization: AbortController | null = null;
  const retirePreview = (preview: NonNullable<typeof activePreview>) => {
    if (backupReview && preview.dispatched) preview.discardAfterRun = true;
    else preview.controller.abort();
  };
  const abort = () => {
    aborter.abort();
    const preview = activePreview, authorized = previewAuthorization;
    activePreview = null; previewAuthorization = null;
    if (preview) retirePreview(preview);
    // Only Backup's dispatched replacement outlives this view; independent dialogs retain their old abort behavior.
    if (!submissionDispatched || !backupReview) authorized?.abort();
  };
  owner.signal.addEventListener("abort", abort, { once: true });
  const current = () => !owner.signal.aborted && !aborter.signal.aborted && container.isConnected && owner.current();
  const context = (signal = aborter.signal, generation = 0): OperationContext => ({ operationId: crypto.randomUUID(), generation, bookId: target.bookId, signal });
  const checked = <T>(result: Result<T>, operation: OperationContext) => {
    if (!isResult(result) || result.operationId !== operation.operationId) throw new Error("Unconfirmed reading-record response");
    return result;
  };
  const taskContext = (active: OperationContext, additionalSignal?: AbortSignal): OperationContext => {
    if (active.bookId && active.bookId !== target.bookId) throw new Error("Unexpected reading-record task scope");
    const scoped = { ...active, bookId: target.bookId };
    if (!additionalSignal) return scoped;
    const controller = new AbortController(), signals = [active.signal, additionalSignal];
    const abort = () => controller.abort();
    const cleanup = () => signals.forEach(signal => signal.removeEventListener("abort", abort));
    controller.signal.addEventListener("abort", cleanup, { once: true });
    for (const signal of signals) {
      if (signal.aborted) { controller.abort(); break; }
      signal.addEventListener("abort", abort, { once: true });
    }
    return { ...scoped, signal: controller.signal };
  };
  const runTask = async <T>(kind: "record-review-preview" | "record-review-replace" | "record-review-fill" | "record-review-continue", local: OperationContext,
    execute: (context: OperationContext) => Promise<Result<T>>, additionalSignal?: AbortSignal): Promise<Result<T>> => {
    if (!backupReview || !owner.run) return checked(await execute(local), local);
    let dispatched: OperationContext | undefined;
    const result = await owner.run(kind, active => {
      dispatched = taskContext(active, additionalSignal);
      return execute(dispatched);
    });
    if (!dispatched) throw new Error("The Backup task did not execute the reading-record operation");
    return checked(result, dispatched);
  };
  const body = doc.createElement("div"), footer = doc.createElement("div");
  body.className = backupReview ? "obe-g2-dialog-body obe-v3-backup-record-review-body" : "obe-g2-dialog-body";
  footer.className = backupReview ? "obe-v3-backup-record-footer" : "obe-g2-dialog-footer";
  const help = doc.createElement("p"), status = doc.createElement("p"), summary = doc.createElement("p");
  help.className = "obe-g2-dialog-intro";
  help.textContent = uiText("Import reading records for {0} into this book without replacing its EPUB or changing the library shelf. Existing records are kept unless you explicitly confirm replacement.", owner.title);
  status.className = backupReview ? "obe-g2-dialog-status obe-v3-backup-record-status" : "obe-g2-dialog-status";
  status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite"); status.setAttribute("aria-atomic", "true");
  const vault = doc.createElement("select"), upload = doc.createElement("input"), selected = doc.createElement("select");
  const vaultLabel = doc.createElement("div"), fileLabel = doc.createElement("div"), candidateLabel = doc.createElement("label");
  vaultLabel.className = fileLabel.className = candidateLabel.className = "obe-g2-dialog-label";
  vault.setAttribute("aria-label", uiText("Choose a Vault backup"));
  vaultLabel.append(vault);
  const pickZip = doc.createElement("button"), fileName = doc.createElement("span");
  pickZip.type = "button"; pickZip.textContent = uiText("Choose external backup ZIP");
  upload.hidden = true; fileName.className = "obe-g2-record-import-file-name";
  fileName.id = `obe-record-import-file-${crypto.randomUUID()}`;
  pickZip.setAttribute("aria-describedby", fileName.id);
  pickZip.onclick = () => {
    if (!current() || busy || finished || pickZip.disabled) return;
    // Clear the prior source before opening the native picker: choosing the same ZIP may emit
    // `cancel` instead of `change`, so no old candidate token may survive that path.
    invalidatePreview(); vault.value = ""; upload.value = ""; reset(); controls();
    upload.click();
  };
  fileLabel.append(pickZip, upload);
  candidateLabel.append(doc.createTextNode(uiText("Choose matching reading records")), selected);
  upload.type = "file"; upload.accept = ".zip";
  summary.className = "obe-g2-dialog-summary"; summary.id = `obe-g2-record-import-summary-${crypto.randomUUID()}`;
  selected.setAttribute("aria-describedby", summary.id);
  const comparison = doc.createElement("div");
  comparison.className = backupReview ? "obe-g2-record-import-comparison obe-v3-backup-record-comparison" : "obe-g2-record-import-comparison";
  comparison.id = `${summary.id}-comparison`; comparison.hidden = true;
  const option = (select: HTMLSelectElement, value: string, title: string, disabled = false) => {
    const item = doc.createElement("option"); item.textContent = title; item.value = value; item.disabled = disabled; select.append(item);
  };
  const candidateIsSelectable = (candidate: BookRecordImportCandidate) => Boolean(candidate.alreadyCurrent || candidate.token ||
    (owner.replace && candidate.replacement?.token));
  option(vault, "", uiText("Checking Vault backups…"));
  const commit = doc.createElement("button"), replace = doc.createElement("button"), fill = doc.createElement("button"), continueAction = doc.createElement("button");
  commit.type = replace.type = fill.type = continueAction.type = "button"; commit.dataset.action = "commit-record-import";
  replace.dataset.action = "replace-records"; fill.dataset.action = "fill-missing-records"; continueAction.dataset.action = "continue-record-import";
  commit.className = "obe-g2-dialog-primary";
  replace.className = backupReview ? "obe-g2-dialog-danger obe-v3-backup-record-replace" : "obe-g2-dialog-danger";
  fill.className = "obe-v3-backup-record-fill"; continueAction.className = "obe-v3-backup-record-continue";
  commit.textContent = uiText("Import reading records");
  replace.textContent = uiText("Use backup to replace this book's reading records"); replace.hidden = true;
  fill.textContent = uiText("Restore only missing reading records"); fill.hidden = true;
  continueAction.textContent = uiText("Continue reading-record import"); continueAction.hidden = true;
  const sources = doc.createElement("div"); sources.className = "obe-g2-dialog-source-grid";
  if (fixed) {
    const label = doc.createElement("p"); label.className = "obe-g2-record-import-file-name"; label.textContent = fixed.label;
    sources.append(label);
  } else sources.append(vaultLabel, fileLabel, fileName);
  const actions = doc.createElement("div"); actions.className = "obe-g2-dialog-actions";
  const cancelImport = doc.createElement("button");
  cancelImport.type = "button";
  cancelImport.className = backupReview ? "obe-g2-dialog-secondary obe-v3-backup-record-cancel" : "obe-g2-dialog-secondary";
  cancelImport.textContent = uiText("Cancel"); cancelImport.dataset.action = "cancel-record-import";
  cancelImport.onclick = () => {
    if (!current() || busy || (!backupReview && confirmingReplacement) || cancelImport.hidden) return;
    owner.close();
  };
  const confirmation = doc.createElement("section"), confirmationTitle = doc.createElement("h3"), confirmationText = doc.createElement("p");
  const cancelReplacement = doc.createElement("button"), confirmReplacement = doc.createElement("button");
  confirmation.className = "obe-g2-record-import-confirmation"; confirmation.hidden = true;
  confirmation.setAttribute("role", "alertdialog");
  confirmationTitle.id = `${summary.id}-replace-title`; confirmationText.id = `${summary.id}-replace-description`;
  confirmation.setAttribute("aria-labelledby", confirmationTitle.id); confirmation.setAttribute("aria-describedby", confirmationText.id);
  confirmationTitle.textContent = uiText("Replace this book's reading records?");
  confirmationText.textContent = uiText("This replaces the book's current highlights, bookmarks, reading position, and all free-form text in its note with the selected backup. The EPUB and library shelf membership will remain unchanged.");
  confirmationTitle.className = "obe-g2-record-import-confirmation-title";
  confirmationText.className = "obe-g2-record-import-confirmation-text";
  const reviewWarning = confirmationText.cloneNode(true) as HTMLParagraphElement;
  reviewWarning.classList.add("obe-v3-backup-record-warning"); reviewWarning.hidden = true;
  const confirmationActions = doc.createElement("div"); confirmationActions.className = "obe-g2-dialog-actions";
  cancelReplacement.type = confirmReplacement.type = "button";
  cancelReplacement.className = "obe-g2-dialog-secondary"; confirmReplacement.className = "obe-g2-dialog-danger";
  cancelReplacement.textContent = uiText("Cancel"); confirmReplacement.textContent = uiText("Confirm replacement");
  cancelReplacement.dataset.action = "cancel-replace-records";
  confirmReplacement.dataset.action = "confirm-replace-records";
  confirmationActions.append(cancelReplacement, confirmReplacement);
  const warningBody = doc.createElement("div"), warning = doc.createElement("div"), confirmFooter = doc.createElement("div");
  warningBody.className = "obe-g2-dialog-body"; warning.className = "obe-g2-record-import-warning";
  confirmFooter.className = "obe-g2-dialog-footer obe-g2-confirm-footer";
  const confirmContext = doc.createElement("p"); confirmContext.className = "obe-g2-record-import-card-detail";
  confirmContext.id = `${summary.id}-replace-selection`;
  confirmation.setAttribute("aria-details", confirmContext.id);
  warning.append(confirmationTitle, confirmationText, confirmContext); warningBody.append(warning); confirmFooter.append(confirmationActions);
  confirmation.append(warningBody, confirmFooter);
  if (backupReview) {
    body.append(help, sources, candidateLabel, summary, comparison, reviewWarning, fill, continueAction, status);
    footer.append(cancelImport, replace);
  } else {
    body.append(help, sources, candidateLabel, summary, comparison);
    actions.append(commit, cancelImport, replace);
    footer.append(status, actions);
  }
  container.append(body, footer);
  if (!backupReview) container.append(confirmation);
  let candidates: readonly BookRecordImportCandidate[] = []; let busy = false, loadingVault = !fixed, confirmingReplacement = false, finished = false;
  const selectedCandidate = () => candidates[Number(selected.value) - 1];
  const recordCard = (headingText: string, value: BookRecordSummary, noteExcerpt?: string) => {
    const card = doc.createElement("section"), heading = doc.createElement("h3"), counts = doc.createElement("p");
    const note = doc.createElement("p"), position = doc.createElement("p");
    card.className = "obe-g2-record-import-card"; heading.className = "obe-g2-record-import-card-title";
    counts.className = note.className = position.className = "obe-g2-record-import-card-detail";
    heading.textContent = headingText;
    counts.textContent = uiText("Highlights: {0}. Bookmarks: {1}.", value.annotations, value.bookmarks);
    note.textContent = noteStatusText(value.note); position.textContent = positionText(value);
    const changed = doc.createElement("p"), evidence = value.lastRecordedChange;
    changed.className = "obe-g2-record-import-card-detail";
    if (evidence) {
      const source = evidence.source === "reading-position" ? uiText("Reading position") : evidence.source === "bookmark" ? uiText("Bookmarks")
        : evidence.source === "annotation-deletion" ? uiText("Highlight deletion") : uiText("Highlight");
      const time = doc.createElement("time"); time.dateTime = time.title = evidence.at;
      const date = new Date(evidence.at).toLocaleString(getIntlLocale(), { year: "numeric", month: "short", day: "numeric",
        hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
      time.textContent = uiText("Latest recorded change: {0} ({1})", date, source); changed.append(time);
    } else changed.textContent = uiText("Latest recorded change: unknown");
    card.append(heading, counts, note, position, changed);
    if (backupReview && typeof noteExcerpt === "string" && noteExcerpt.length) {
      const excerpt = doc.createElement("p"); excerpt.className = "obe-v3-backup-record-note-excerpt";
      excerpt.textContent = noteExcerpt; card.append(excerpt);
    }
    return card;
  };
  const renderComparison = (saved: BookRecordImportCandidate | undefined) => {
    const snapshot = backupReview ? saved?.replacement ?? saved?.comparison : saved?.comparison ?? saved?.replacement;
    comparison.replaceChildren(); comparison.hidden = !snapshot;
    if (!snapshot) return;
    const noteExcerpts = backupReview && snapshot.differences?.includes("note-body") ? snapshot.noteExcerpts : undefined;
    const details = snapshot.differences?.map(differenceText).join(" ");
    const difference = details ? doc.createElement("p") : null;
    if (difference && details) { difference.className = "obe-g2-record-import-differences"; difference.textContent = details; }
    if (backupReview && difference) comparison.append(difference);
    comparison.append(recordCard(uiText("Current book"), snapshot.current, noteExcerpts?.current),
      recordCard(uiText("Selected backup"), snapshot.backup, noteExcerpts?.backup));
    if (!backupReview && difference) comparison.append(difference);
    const timeHint = doc.createElement("p"); timeHint.className = "obe-g2-record-import-time-hint obe-g2-record-import-card-detail";
    timeHint.textContent = uiText("Note edits have no saved timestamp. Matching times do not mean the records match.");
    comparison.append(timeHint);
  };
  const controls = () => {
    const inactive = busy || finished || !current(), saved = selectedCandidate();
    container.setAttribute("aria-busy", String(busy || !!activePreview));
    vault.setAttribute("aria-busy", String(loadingVault));
    const allCurrent = candidates.length > 0 && candidates.every(item => item.alreadyCurrent);
    body.hidden = !backupReview && confirmingReplacement;
    footer.hidden = !backupReview && confirmingReplacement;
    candidateLabel.hidden = backupReview || !candidates.length || (allCurrent && candidates.length === 1);
    summary.hidden = !saved || !!saved.alreadyCurrent;
    selected.setAttribute("aria-describedby", saved?.comparison || saved?.replacement ? `${summary.id} ${comparison.id}` : summary.id);
    const conflictOnly = !saved?.token && (!!saved?.replacement || (candidates.length > 0 && !candidates.some(candidateIsSelectable)));
    const hasReplacement = !!owner.replace && !!saved?.replacement?.token;
    const hasContinue = !!saved?.token && saved.continuing === true;
    const hasMissingOnly = !!saved?.token && !!saved.missingOnly?.length && !hasContinue;
    const showBodyFill = backupReview && hasReplacement && hasMissingOnly;
    const showFooterFill = backupReview && !hasReplacement && !hasContinue && hasMissingOnly;
    const showBodyContinue = backupReview && hasReplacement && hasContinue;
    const showFooterContinue = backupReview && !hasReplacement && hasContinue;
    commit.hidden = backupReview || !candidates.length || conflictOnly;
    cancelImport.hidden = backupReview ? false : !conflictOnly;
    cancelImport.disabled = inactive;
    replace.hidden = backupReview ? !hasReplacement : !owner.replace || !saved?.replacement;
    fill.hidden = !(showBodyFill || showFooterFill);
    continueAction.hidden = !(showBodyContinue || showFooterContinue);
    if (backupReview) {
      const footerAction = hasReplacement ? replace : hasContinue ? continueAction : hasMissingOnly ? fill : replace;
      if (footer.firstElementChild !== cancelImport) footer.prepend(cancelImport);
      if (footer.children[1] !== footerAction) {
        footer.children[1]?.remove(); footer.append(footerAction);
      }
      while (footer.children.length > 2) footer.lastElementChild?.remove();
      if (showBodyFill || !showFooterFill) body.insertBefore(fill, status);
      if (showBodyContinue || !showFooterContinue) body.insertBefore(continueAction, status);
    }
    reviewWarning.hidden = !backupReview || !hasReplacement;
    confirmation.hidden = backupReview || !confirmingReplacement || !saved?.replacement;
    actions.hidden = backupReview || !candidates.length || !!saved?.alreadyCurrent || allCurrent || confirmingReplacement;
    vault.disabled = inactive || loadingVault || vault.options.length <= 1;
    pickZip.disabled = upload.disabled = inactive;
    fileName.textContent = upload.files?.[0]?.name ?? "";
    selected.disabled = inactive || !candidates.length;
    commit.disabled = inactive || confirmingReplacement || !saved?.token;
    replace.disabled = inactive || !hasReplacement;
    fill.disabled = inactive || !hasMissingOnly;
    continueAction.disabled = inactive || !hasContinue;
    confirmReplacement.disabled = inactive || !owner.replace || !saved?.replacement?.token;
  };
  const reset = () => {
    candidates = []; confirmingReplacement = false; selected.replaceChildren();
    summary.textContent = status.textContent = ""; renderComparison(undefined);
  };
  const sourceIsCurrent = (source: PreviewSource) => source.kind === "selected-backup" ? fixed?.selection === source
    : source.kind === "vault" ? vault.value === source.root && !upload.files?.length
      : !vault.value && upload.files?.length === 1 && upload.files[0] === source.file;
  const previewIsCurrent = (controller: AbortController, generation: number, source: PreviewSource) =>
    current() && !controller.signal.aborted && activePreview?.controller === controller
      && activePreview.generation === generation && sourceIsCurrent(source);
  const invalidatePreview = () => {
    previewGeneration++;
    const previous = activePreview, authorized = previewAuthorization;
    activePreview = null; previewAuthorization = null;
    if (previous) retirePreview(previous);
    if (!submissionDispatched) authorized?.abort();
  };
  const previewSource = async (source: PreviewSource, generation: number) => {
    const controller = new AbortController();
    activePreview = { controller, generation, source, dispatched: false, discardAfterRun: false };
    reset(); controls(); status.textContent = uiText("Checking the selected backup…");
    const operation = context(controller.signal, generation);
    try {
      const selection: BookRecordImportSelection = source.kind === "archive"
        ? { kind: "archive", archive: archiveFileSource(source.file, doc.defaultView), name: source.file.name }
        : { ...source };
      if (backupReview && owner.run && activePreview?.controller === controller) activePreview.dispatched = true;
      const result = backupReview && owner.run
        ? await runTask("record-review-preview", operation, activeOperation => owner.preview(selection, activeOperation), controller.signal)
        : checked(await owner.preview(selection, operation), operation);
      if (!previewIsCurrent(controller, generation, source)) return;
      if (!result.ok) { status.textContent = importError(result.error); return; }
      if (!Array.isArray(result.value) || (fixed && (result.value.length > 1 || result.value.some((saved: BookRecordImportCandidate) =>
        saved.bookId !== target.bookId || (saved.token && !saved.missingOnly?.length && !saved.continuing))))) {
        throw new Error("Unexpected selected-backup preview scope");
      }
      previewAuthorization = controller;
      candidates = result.value;
      option(selected, "", uiText("Choose matching reading records"));
      const titleCounts = new Map<string, number>();
      for (const saved of candidates) {
        const key = saved.title.trim().toLocaleLowerCase();
        titleCounts.set(key, (titleCounts.get(key) || 0) + 1);
      }
      candidates.forEach((saved, i) => {
        const key = saved.title.trim().toLocaleLowerCase();
        const label = (titleCounts.get(key) || 0) > 1 ? `${saved.title} (${saved.bookId})` : saved.title;
        option(selected, String(i + 1), label, !candidateIsSelectable(saved));
      });
      const selectableMatches = candidates.map((saved, index) => ({ saved, index })).filter(({ saved }) => candidateIsSelectable(saved));
      if (selectableMatches.length === 1) {
        selected.value = String(selectableMatches[0].index + 1);
        onSelectedChange();
      } else {
        status.textContent = selectableMatches.length ? selectHistoryHint : candidates.length
          ? uiText("Current or historical reading records already exist, or the backup cannot be matched safely. Nothing was overwritten.")
          : uiText("No matching reading records in this backup.");
      }
    } catch {
      if (previewIsCurrent(controller, generation, source)) {
        reset(); status.textContent = uiText("Could not verify the reading records. Select the backup again.");
      }
      if (previewAuthorization === controller) previewAuthorization = null;
    } finally {
      if (previewAuthorization !== controller || activePreview?.controller === controller && activePreview.discardAfterRun) {
        if (previewAuthorization === controller) previewAuthorization = null;
        controller.abort();
      }
      if (activePreview?.controller === controller) { activePreview = null; if (current()) controls(); }
    }
  };
  const sourceChanged = () => {
    if (busy || finished || !current()) return;
    invalidatePreview(); reset();
    const files = upload.files;
    const source = vault.value && !files?.length ? { kind: "vault" as const, root: vault.value }
      : !vault.value && files?.length === 1 ? { kind: "archive" as const, file: files[0] } : null;
    const generation = previewGeneration;
    controls();
    if (source) void previewSource(source, generation);
    else if (!vault.value && !files?.length) status.textContent = "";
    else status.textContent = uiText("Select one backup file to continue.");
  };
  vault.onchange = () => { if (vault.value) upload.value = ""; sourceChanged(); };
  upload.onchange = () => { if (upload.files?.length) vault.value = ""; sourceChanged(); };
  const alreadyCurrentText = uiText("This book already has the reading records from this backup. No replacement is needed.");
  const selectHistoryHint = uiText("Select the saved records to import.");
  const onSelectedChange = () => {
    confirmingReplacement = false;
    const saved = selectedCandidate();
    status.textContent = !saved ? selectHistoryHint : saved.alreadyCurrent ? (saved.existingOriginalMissing
      ? uiText("Reading records already exist; the original book is still missing") : alreadyCurrentText) : saved.continuing || saved.replacement?.continuing
      ? uiText("This backup continues an earlier reading-record operation. Confirm the intended action to continue.")
      : !saved.token && saved.replacement ? uiText("This backup can only replace the existing reading records; ordinary import is unavailable.")
      : !saved.token ? uiText("Current or historical reading records already exist, or the backup cannot be matched safely. Nothing was overwritten.") : "";
    summary.textContent = !saved ? "" : backupReview && saved.replacement
      ? uiText("Review the current book and backup before choosing an action.")
      : saved.missingOnly?.length
        ? uiText("Only missing reading records will be restored. Existing records will be kept.")
        : saved.comparison || saved.replacement ? uiText("Review the current book and backup before choosing an action.")
          : uiText("Highlights: {0}. Bookmarks: {1}. {2}", saved.annotations, saved.bookmarks,
            uiText(saved.savedPosition ? "Reading position included." : "No reading position saved."));
    renderComparison(saved);
    commit.textContent = uiText(saved?.missingOnly?.length ? "Restore only missing reading records"
      : saved?.continuing ? "Continue reading-record import" : "Import reading records");
    if (saved?.replacement) replace.textContent = uiText(saved.replacement.continuing
      ? "Continue replacement from the original backup" : "Use backup to replace this book's reading records");
    controls();
  };
  selected.onchange = onSelectedChange;
  const publish = async (kind: "import" | "fill" | "continue" | "replace") => {
    const saved = selectedCandidate();
    const token = kind === "replace" ? saved?.replacement?.token : saved?.token;
    if (!current() || busy || finished || !token || (kind === "import" && backupReview)
      || (kind === "fill" && (!backupReview || !saved?.missingOnly?.length || saved.continuing))
      || (kind === "continue" && (!backupReview || saved.continuing !== true))
      || (kind === "replace" && ((!backupReview && !confirmingReplacement) || !owner.replace))) return;
    if (!owner.canPublish()) {
      confirmingReplacement = false; controls();
      status.textContent = uiText("Close this book and its note before importing reading records.");
      if (kind === "replace") replace.focus({ preventScroll: true });
      return;
    }
    confirmingReplacement = false; busy = true; controls();
    const operation = context();
    submissionDispatched = true;
    try {
      // The ordinary and destructive choices hold distinct candidate tokens. Never fall back
      // from a missing replacement token to the ordinary import capability (or vice versa).
      const result = kind === "replace"
        ? backupReview && owner.run
          ? await runTask("record-review-replace", operation, activeOperation => owner.replace!(token, activeOperation))
          : checked(await owner.replace!(token, operation), operation)
        : kind === "fill"
          ? backupReview && owner.run
            ? await runTask("record-review-fill", operation, activeOperation => owner.commit(token, activeOperation))
            : checked(await owner.commit(token, operation), operation)
          : kind === "continue"
            ? backupReview && owner.run
              ? await runTask("record-review-continue", operation, activeOperation => owner.commit(token, activeOperation))
              : checked(await owner.commit(token, operation), operation)
            : checked(await owner.commit(token, operation), operation);
      if (!result.ok) {
        if (current()) { reset(); status.textContent = importError(result.error); }
        // Keep the fixed-source dialog and its error visible. The parent refresh retires its lease.
        if (!fixed && result.error.code === "partial" && owner.current()) owner.refresh();
        return;
      }
      if (result.value.kind !== "book-reading-records-imported" || result.value.workspaceId !== target.workspaceId || result.value.bookId !== target.bookId) {
        throw new Error("Unconfirmed reading-record import");
      }
      if (current()) {
        finished = true; confirmingReplacement = false; controls();
        owner.completed(result.value, kind === "replace" ? "replace" : kind === "fill" || kind === "import" && saved?.missingOnly?.length ? "fill" : "import");
      }
      // A validated receipt may refresh the same owner; a refresh can close this dialog.
      if (owner.current()) owner.refresh();
    } catch {
      if (current()) { reset(); status.textContent = uiText("The reading-record import result could not be verified. Recheck the book before trying again."); }
    } finally {
      submissionDispatched = false;
      invalidatePreview(); busy = false; if (current()) controls();
    }
  };
  commit.onclick = () => { void publish("import"); };
  fill.onclick = () => { if (backupReview) void publish("fill"); };
  continueAction.onclick = () => { if (backupReview) void publish("continue"); };
  replace.onclick = () => {
    if (!current() || busy || finished || !owner.replace || !selectedCandidate()?.replacement?.token) return;
    if (!owner.canPublish()) { status.textContent = uiText("Close this book and its note before importing reading records."); return; }
    if (backupReview) { void publish("replace"); return; }
    confirmContext.textContent = uiText("Book: {0} · History: {1} · Backup: {2}", owner.title,
      selected.selectedOptions[0]?.textContent ?? "", fixed?.label ?? upload.files?.[0]?.name ?? vault.selectedOptions[0]?.textContent ?? "");
    const differences = selectedCandidate()?.replacement?.differences?.map(differenceText).join(" ");
    if (differences) confirmContext.append(doc.createElement("br"), differences);
    confirmingReplacement = true; controls();
    cancelReplacement.focus({ preventScroll: true });
  };
  cancelReplacement.onclick = () => {
    confirmingReplacement = false; controls();
    if (current()) replace.focus({ preventScroll: true });
  };
  confirmReplacement.onclick = () => { void publish("replace"); };
  const onKeyDown = (event: KeyboardEvent) => {
    if (confirmingReplacement && event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); cancelReplacement.click();
    }
  };
  if (!backupReview) container.addEventListener("keydown", onKeyDown);
  controls();
  if (backupReview && current()) cancelImport.focus({ preventScroll: true });
  if (fixed) {
    if (current()) void previewSource(fixed.selection, previewGeneration);
  } else void (async () => {
    const operation = context();
    try {
      const result = checked(await owner.list(operation), operation);
      if (!current()) return;
      if (!result.ok) { vault.options[0].textContent = uiText("Could not check Vault backups"); return; }
      vault.options[0].textContent = result.value.length ? uiText("Choose a Vault backup") : uiText("No Vault backup found");
      for (const backup of result.value) option(vault, backup.root, `${backup.createdAt} · ${backup.root}`);
      // Opening the file picker (even if canceled) supersedes the initial default.
      if (result.value.length === 1 && previewGeneration === 0 && !upload.files?.length) {
        vault.value = result.value[0].root;
        sourceChanged();
      }
    } catch { if (current()) vault.options[0].textContent = uiText("Could not check Vault backups"); }
    finally { loadingVault = false; if (current()) controls(); }
  })();
  return () => {
    abort(); confirmingReplacement = false; owner.signal.removeEventListener("abort", abort);
    if (!backupReview) container.removeEventListener("keydown", onKeyDown);
    vault.onchange = upload.onchange = selected.onchange = commit.onclick = replace.onclick = fill.onclick = continueAction.onclick = pickZip.onclick = null;
    cancelReplacement.onclick = confirmReplacement.onclick = null;
    modalHost?.classList.remove("obe-g2-record-import-host");
  };
}

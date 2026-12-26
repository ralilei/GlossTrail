import { expect, it, vi } from "vitest";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import type { BookSourceTarget } from "../src/data/library-source-recovery";
import type { BookRecordImportCandidate, BookRecordImportOutcome, BookRecordSummary } from "../src/data/library-record-import";
import { mountBookRecordImport } from "../src/book-record-import-ui";
import { getUiLocale, setUiLocale } from "../src/i18n";

const target: BookSourceTarget = { workspaceId: "workspace", bookId: "book", expectedSource: {
  path: "library/book.epub", byteSize: 3, sha256: "a".repeat(64),
} };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it("lays out the import dialog with labeled controls and only exposes historical IDs for same-title choices", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const candidates: BookRecordImportCandidate[] = [
    { bookId: "historical-a", title: "Same title", annotations: 2, bookmarks: 1, savedPosition: true, token: "token-a",
      comparison: { current: { annotations: 0, bookmarks: 0, note: "empty" },
        backup: { annotations: 2, bookmarks: 1, note: "present", position: { progress: 0.4, updatedAt: "2026-11-23T00:00:00Z" } } } },
    { bookId: "historical-b", title: "Same title", annotations: 1, bookmarks: 0, savedPosition: false, token: "token-b" },
    { bookId: "book", title: "Current title", annotations: 1, bookmarks: 0, savedPosition: false, token: "token-current", missingOnly: ["note"],
      comparison: { current: { annotations: 0, bookmarks: 0, note: "empty" }, backup: { annotations: 1, bookmarks: 0, note: "present" } } },
    { bookId: "already-current", title: "Current title", annotations: 0, bookmarks: 0, savedPosition: false, alreadyCurrent: true },
    { bookId: "blocked", title: "Blocked history", annotations: 1, bookmarks: 0, savedPosition: false },
  ];
  const outcome: BookRecordImportOutcome = { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
  const signal = new AbortController().signal, completed = vi.fn(), refresh = vi.fn();
  const list = vi.fn(async (context: OperationContext) => okResult(context.operationId, [{ root: "ob-ebook/backups/backup-1", createdAt: "2026-11-23T00:00:00Z" }, { root: "ob-ebook/backups/backup-2", createdAt: "2026-11-23T00:00:00Z" }]));
  const preview = vi.fn(async (_selection: unknown, context: OperationContext) => okResult(context.operationId, candidates));
  const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current title", signal, current: () => true,
    list, preview, commit, canPublish: () => true, refresh, completed });
  let secondDispose: (() => void) | undefined;
  try {
    expect(root.classList.contains("obe-g2-dialog")).toBe(true);
    expect(root.classList.contains("obe-g2-record-import")).toBe(true);
    expect(root.querySelector(".obe-g2-dialog-body")).toBeTruthy();
    expect(root.querySelector(".obe-g2-dialog-footer")).toBeTruthy();
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());

    const vault = root.querySelector<HTMLSelectElement>("select")!;
    await vi.waitFor(() => expect(vault.options).toHaveLength(3));
    expect(vault.getAttribute("aria-label")).toBe("Choose a Vault backup");
    expect(vault.parentElement!.childNodes.length).toBe(1);
    expect(vault.selectedOptions[0]?.textContent).toBe("Choose a Vault backup");
    const file = root.querySelector<HTMLInputElement>('input[type=file]')!;
    const pickZip = file.parentElement!.querySelector('button')!;
    expect(pickZip.textContent).toBe('Choose external backup ZIP');
    const showPicker = vi.spyOn(file, 'click').mockImplementation(() => {});
    pickZip.click(); expect(showPicker).toHaveBeenCalledOnce();
    expect(root.querySelector('[data-action="preview-record-import"]')).toBeNull();
    expect(preview).not.toHaveBeenCalled();
    const longName = 'Long readable backup 文件名 '.repeat(8) + '.zip';
    Object.defineProperty(file, 'files', { configurable: true, value: [new File(['test'], longName)] });
    file.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    const displayedName = document.getElementById(pickZip.getAttribute('aria-describedby')!)!;
    expect(displayedName.textContent).toBe(longName);
    expect(displayedName.classList.contains("obe-g2-record-import-file-name")).toBe(true);
    const sourceGrid = root.querySelector<HTMLElement>(".obe-g2-dialog-source-grid")!;
    expect(displayedName.parentElement).toBe(sourceGrid);
    expect(sourceGrid.lastElementChild).toBe(displayedName);
    expect(displayedName.previousElementSibling).toBe(file.parentElement);
    expect(file.parentElement).toBe(pickZip.parentElement);
    expect(displayedName.closest("button")).toBeNull();
    expect(preview.mock.calls[0]?.[0]).toMatchObject({ kind: "archive", name: longName });
    expect(commit).not.toHaveBeenCalled();
    Object.defineProperty(file, 'files', { configurable: true, value: [] });
    file.dispatchEvent(new Event('change'));
    expect(Array.from(root.querySelectorAll<HTMLSelectElement>("select")).at(-1)?.options).toHaveLength(0);

    vault.value = "ob-ebook/backups/backup-1"; vault.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    const selected = Array.from(root.querySelectorAll<HTMLSelectElement>("select")).at(-1)!;
    await vi.waitFor(() => expect(selected.options).toHaveLength(6));
    expect(Array.from(selected.options, option => option.textContent)).toEqual([
      "Choose matching reading records", "Same title (historical-a)", "Same title (historical-b)",
      "Current title (book)", "Current title (already-current)", "Blocked history",
    ]);
    expect(selected.value).toBe("");
    expect(selected.options[4]?.disabled).toBe(false);
    expect(selected.options[5]?.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')?.disabled).toBe(true);
    const summaryId = selected.getAttribute("aria-describedby");
    expect(summaryId).toMatch(/^obe-g2-record-import-summary-[0-9a-f-]{36}$/i);
    expect(document.getElementById(summaryId!)?.classList.contains("obe-g2-dialog-summary")).toBe(true);
    const secondRoot = document.createElement("div"); root.append(secondRoot);
    secondDispose = mountBookRecordImport(secondRoot, target, { close: vi.fn(), title: "Current title", signal, current: () => true,
      list, preview, commit, canPublish: () => true, refresh, completed });
    expect(secondRoot.querySelector(".obe-g2-dialog-summary")?.id).not.toBe(summaryId);
    expect(root.querySelector("[role=status]")?.getAttribute("aria-live")).toBe("polite");

    selected.value = "1"; selected.dispatchEvent(new Event("change"));
    expect(root.querySelector(".obe-g2-dialog-summary")?.textContent).toBe("Review the current book and backup before choosing an action.");
    const fullImportComparison = root.querySelector<HTMLElement>(".obe-g2-record-import-comparison")!;
    const backupCard = fullImportComparison.querySelectorAll(".obe-g2-record-import-card")[1];
    expect(backupCard?.textContent).toContain("Highlights: 2. Bookmarks: 1.");
    expect(backupCard?.textContent).toContain("Reading position: 40%");
    expect(fullImportComparison.hidden).toBe(false);
    expect(fullImportComparison.textContent).toContain("Current book");
    expect(fullImportComparison.textContent).toContain("Selected backup");
    selected.value = "3"; selected.dispatchEvent(new Event("change"));
    expect(root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')?.textContent).toBe("Restore only missing reading records");
    expect(root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')?.disabled).toBe(false);
    expect(root.querySelector<HTMLButtonElement>('[data-action="replace-records"]')?.hidden).toBe(true);
    const ordinaryComparison = root.querySelector<HTMLElement>(".obe-g2-record-import-comparison")!;
    expect(ordinaryComparison.hidden).toBe(false);
    expect(ordinaryComparison.textContent).toContain("Note: empty");
    expect(ordinaryComparison.textContent).toContain("Note: contains content");
    selected.value = "1"; selected.dispatchEvent(new Event("change"));
    root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')!.click();
    await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(outcome, "import"));
    expect(commit).toHaveBeenCalledWith("token-a", expect.objectContaining({ bookId: target.bookId }));
    expect(refresh).toHaveBeenCalledOnce();
  } finally { secondDispose?.(); dispose(); root.remove(); }
});

it("embeds the latest backup comparison with one replace action and Backup-owned tasks", async () => {
  const root = document.createElement("section"); document.body.append(root);
  const selection = { kind: "selected-backup", root: "verified-backup", bookId: target.bookId, manifestSha256: "a".repeat(64) } as const;
  const current: BookRecordSummary = { annotations: 2, bookmarks: 1, note: "present",
    position: { progress: 0.5, updatedAt: "2026-11-22T00:00:00Z" } };
  const backup: BookRecordSummary = { ...current, position: { ...current.position! } };
  const candidate: BookRecordImportCandidate = { bookId: target.bookId, title: "Current title", annotations: 2,
    bookmarks: 1, savedPosition: true, comparison: { current, backup, differences: ["annotations"] },
    replacement: { token: "replacement", current, backup, differences: ["note-body"],
      noteExcerpts: { current: "Local <b>note</b>", backup: "Backup <img src=x>" } } };
  const outcome: BookRecordImportOutcome = { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
  const parent = new AbortController(), completed = vi.fn(), refresh = vi.fn(), close = vi.fn();
  const kinds: string[] = [];
  const run = async <T,>(kind: "record-review-preview" | "record-review-replace" | "record-review-fill" | "record-review-continue",
    execute: (context: OperationContext) => Promise<Result<T>>): Promise<Result<T>> => {
    kinds.push(kind);
    const operation = { operationId: `backup-${kind}`, generation: 4, bookId: target.bookId, signal: new AbortController().signal };
    return execute(operation);
  };
  const list = vi.fn(async (context: OperationContext) => okResult(context.operationId, []));
  const preview = vi.fn(async (_selection: unknown, context: OperationContext) => okResult(context.operationId, [candidate]));
  const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const replace = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const dispose = mountBookRecordImport(root, target, { title: "Current title", signal: parent.signal,
    current: () => !parent.signal.aborted, close, embeddedBackupReview: true, run,
    selectedBackup: { selection, label: "Selected book backup.zip" }, list, preview, commit, replace,
    canPublish: () => true, refresh, completed });
  try {
    const comparison = root.querySelector<HTMLElement>(".obe-v3-backup-record-comparison")!;
    expect(root.ownerDocument.activeElement).toBe(root.querySelector('[data-action="cancel-record-import"]'));
    await vi.waitFor(() => expect(comparison.hidden).toBe(false));
    expect(kinds).toEqual(["record-review-preview"]);
    expect(preview).toHaveBeenCalledExactlyOnceWith(selection, expect.objectContaining({
      operationId: "backup-record-review-preview", bookId: target.bookId,
    }));
    expect(comparison.textContent).toContain("Note body differs.");
    expect(comparison.textContent).not.toContain("Highlights differ.");
    expect(Array.from(comparison.querySelectorAll<HTMLElement>(".obe-v3-backup-record-note-excerpt"), item => item.textContent))
      .toEqual(["Local <b>note</b>", "Backup <img src=x>"]);
    expect(comparison.querySelector("b, img")).toBeNull();
    expect(root.querySelector(".obe-v3-backup-record-warning")?.textContent)
      .toContain("all free-form text in its note");
    expect(root.querySelector(".obe-g2-record-import-confirmation")).toBeNull();
    expect(root.querySelector('[data-action="confirm-replace-records"]')).toBeNull();
    const footer = root.querySelector<HTMLElement>(".obe-v3-backup-record-footer")!;
    expect(Array.from(footer.children, button => (button as HTMLElement).dataset.action)).toEqual(["cancel-record-import", "replace-records"]);
    const replaceButton = root.querySelector<HTMLButtonElement>('[data-action="replace-records"]')!;
    expect(replaceButton.textContent).toBe("Use backup to replace this book's reading records");
    expect(commit).not.toHaveBeenCalled(); expect(replace).not.toHaveBeenCalled();

    replaceButton.click();
    await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(outcome, "replace"));
    expect(kinds).toEqual(["record-review-preview", "record-review-replace"]);
    expect(replace).toHaveBeenCalledExactlyOnceWith("replacement", expect.objectContaining({
      operationId: "backup-record-review-replace", bookId: target.bookId,
    }));
    expect(commit).not.toHaveBeenCalled(); expect(refresh).toHaveBeenCalledOnce();
  } finally { dispose(); root.remove(); }
});

it("keeps missing-only fill separate from replacement in the Backup review", async () => {
  const selection = { kind: "selected-backup", root: "verified-backup", bookId: target.bookId, manifestSha256: "a".repeat(64) } as const;
  const summary: BookRecordSummary = { annotations: 1, bookmarks: 0, note: "present" };
  const outcome: BookRecordImportOutcome = { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
  for (const hasReplacement of [true, false]) {
    const root = document.createElement("section"); document.body.append(root);
    const parent = new AbortController(), completed = vi.fn(), refresh = vi.fn(), kinds: string[] = [];
    const run = async <T,>(kind: "record-review-preview" | "record-review-replace" | "record-review-fill" | "record-review-continue",
      execute: (context: OperationContext) => Promise<Result<T>>): Promise<Result<T>> => {
      kinds.push(kind);
      return execute({ operationId: `backup-${kind}`, generation: 2, bookId: target.bookId, signal: new AbortController().signal });
    };
    const candidate: BookRecordImportCandidate = {
      bookId: target.bookId, title: "Current title", annotations: 1, bookmarks: 0, savedPosition: false,
      token: "missing-token", missingOnly: ["note"], comparison: { current: summary, backup: { ...summary, note: "empty" }, differences: ["note-body"] },
      ...(hasReplacement ? { replacement: { token: "replacement-token", current: summary, backup: summary, differences: ["note-body"] } } : {}),
    };
    const preview = vi.fn(async (_selection: unknown, context: OperationContext) => okResult(context.operationId, [candidate]));
    const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
    const replace = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
    const dispose = mountBookRecordImport(root, target, { title: "Current title", signal: parent.signal,
      current: () => !parent.signal.aborted, close: vi.fn(), embeddedBackupReview: true, run,
      selectedBackup: { selection, label: "Selected book backup.zip" }, list: vi.fn(), preview, commit, replace,
      canPublish: () => true, refresh, completed });
    try {
      await vi.waitFor(() => expect(root.querySelector<HTMLElement>(".obe-v3-backup-record-comparison")?.hidden).toBe(false));
      const footer = root.querySelector<HTMLElement>(".obe-v3-backup-record-footer")!;
      const fill = root.querySelector<HTMLButtonElement>('[data-action="fill-missing-records"]')!;
      expect(Array.from(footer.children, button => (button as HTMLElement).dataset.action)).toEqual(hasReplacement
        ? ["cancel-record-import", "replace-records"] : ["cancel-record-import", "fill-missing-records"]);
      expect(fill.hidden).toBe(false);
      expect(fill.closest(".obe-v3-backup-record-review-body") !== null).toBe(hasReplacement);
      fill.click();
      await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(outcome, "fill"));
      expect(kinds).toEqual(["record-review-preview", "record-review-fill"]);
      expect(commit).toHaveBeenCalledExactlyOnceWith("missing-token", expect.objectContaining({
        operationId: "backup-record-review-fill", bookId: target.bookId,
      }));
      expect(replace).not.toHaveBeenCalled(); expect(refresh).toHaveBeenCalledOnce();
    } finally { dispose(); root.remove(); }
  }
});

it("keeps a fixed-source ordinary continuation explicit instead of relabeling it as fill", async () => {
  const root = document.createElement("section"); document.body.append(root);
  const selection = { kind: "selected-backup", root: "verified-backup", bookId: target.bookId, manifestSha256: "a".repeat(64) } as const;
  const summary: BookRecordSummary = { annotations: 1, bookmarks: 0, note: "present" };
  const candidate: BookRecordImportCandidate = { bookId: target.bookId, title: "Current title", annotations: 1,
    bookmarks: 0, savedPosition: false, token: "continue-token", continuing: true, missingOnly: ["note"],
    comparison: { current: summary, backup: summary, differences: ["note-body"] } };
  const outcome: BookRecordImportOutcome = { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
  const parent = new AbortController(), completed = vi.fn(), refresh = vi.fn(), kinds: string[] = [];
  const run = async <T,>(kind: "record-review-preview" | "record-review-replace" | "record-review-fill" | "record-review-continue",
    execute: (context: OperationContext) => Promise<Result<T>>): Promise<Result<T>> => {
    kinds.push(kind);
    return execute({ operationId: `backup-${kind}`, generation: 1, bookId: target.bookId, signal: new AbortController().signal });
  };
  const preview = vi.fn(async (_selection: unknown, context: OperationContext) => okResult(context.operationId, [candidate]));
  const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const replace = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const dispose = mountBookRecordImport(root, target, { title: "Current title", signal: parent.signal,
    current: () => !parent.signal.aborted, close: vi.fn(), embeddedBackupReview: true, run,
    selectedBackup: { selection, label: "Selected book backup.zip" }, list: vi.fn(), preview, commit, replace,
    canPublish: () => true, refresh, completed });
  try {
    await vi.waitFor(() => expect(root.querySelector<HTMLElement>(".obe-v3-backup-record-comparison")?.hidden).toBe(false));
    expect(root.querySelector<HTMLElement>(".obe-v3-backup-record-comparison")?.firstElementChild?.classList.contains("obe-g2-record-import-differences")).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('[data-action="continue-record-import"]')?.textContent)
      .toBe("Continue reading-record import");
    expect(root.querySelector<HTMLButtonElement>('[data-action="fill-missing-records"]')?.hidden).toBe(true);
    expect(Array.from(root.querySelector<HTMLElement>(".obe-v3-backup-record-footer")!.children,
      button => (button as HTMLElement).dataset.action)).toEqual(["cancel-record-import", "continue-record-import"]);
    root.querySelector<HTMLButtonElement>('[data-action="continue-record-import"]')!.click();
    await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(outcome, "import"));
    expect(kinds).toEqual(["record-review-preview", "record-review-continue"]);
    expect(commit).toHaveBeenCalledExactlyOnceWith("continue-token", expect.objectContaining({
      operationId: "backup-record-review-continue", bookId: target.bookId,
    }));
    expect(replace).not.toHaveBeenCalled(); expect(refresh).toHaveBeenCalledOnce();
  } finally { dispose(); root.remove(); }
});

it("lets Cancel leave during a dispatched Backup preview without aborting its task", async () => {
  const root = document.createElement("section"); document.body.append(root);
  const selection = { kind: "selected-backup", root: "verified-backup", bookId: target.bookId, manifestSha256: "a".repeat(64) } as const;
  const pending = deferred<Result<readonly BookRecordImportCandidate[]>>();
  const taskController = new AbortController(), parent = new AbortController();
  const summary: BookRecordSummary = { annotations: 1, bookmarks: 0, note: "present" };
  const candidate: BookRecordImportCandidate = { bookId: target.bookId, title: "Current title", annotations: 1,
    bookmarks: 0, savedPosition: false, replacement: { token: "replacement", current: summary, backup: summary } };
  let previewContext: OperationContext | undefined, taskCompletion: Promise<unknown> | undefined;
  const run = async <T,>(_kind: "record-review-preview" | "record-review-replace" | "record-review-fill" | "record-review-continue",
    execute: (context: OperationContext) => Promise<Result<T>>): Promise<Result<T>> => {
    const operation = { operationId: "backup-preview", generation: 2, bookId: target.bookId, signal: taskController.signal };
    const completion = execute(operation);
    taskCompletion = completion;
    return completion;
  };
  const close = vi.fn(() => parent.abort());
  const preview = vi.fn((_selection: unknown, context: OperationContext) => { previewContext = context; return pending.promise; });
  const dispose = mountBookRecordImport(root, target, { title: "Current title", signal: parent.signal,
    current: () => !parent.signal.aborted, close, embeddedBackupReview: true, run,
    selectedBackup: { selection, label: "Selected book backup.zip" }, list: vi.fn(), preview,
    commit: vi.fn(), replace: vi.fn(), canPublish: () => true, refresh: vi.fn(), completed: vi.fn() });
  try {
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    expect(previewContext?.signal.aborted).toBe(false);
    root.querySelector<HTMLButtonElement>('[data-action="cancel-record-import"]')!.click();
    expect(close).toHaveBeenCalledOnce();
    expect(taskController.signal.aborted).toBe(false);
    expect(previewContext?.signal.aborted).toBe(false);

    const result = okResult("backup-preview", [candidate]);
    pending.resolve(result);
    await taskCompletion;
    expect(taskController.signal.aborted).toBe(false);
  } finally { dispose(); root.remove(); }
});

it("uses only the chosen backup and requires a second confirmation to replace its local records", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const selection = { kind: "selected-backup", root: "verified-backup", bookId: target.bookId, manifestSha256: "a".repeat(64) } as const;
  const summary: BookRecordSummary = { annotations: 1, bookmarks: 1, note: "present" };
  const outcome: BookRecordImportOutcome = { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
  const list = vi.fn(async (context: OperationContext) => okResult(context.operationId, []));
  const preview = vi.fn(async (_selection: unknown, context: OperationContext) => okResult(context.operationId, [
    { bookId: target.bookId, title: "Matched history", annotations: 1, bookmarks: 1, savedPosition: false,
      replacement: { token: "replacement", current: { ...summary, annotations: 2 }, backup: summary } },
  ]));
  const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const replace = vi.fn(commit.getMockImplementation()!);
  const parent = new AbortController(), done = vi.fn();
  const refresh = vi.fn(() => parent.abort());
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current book", signal: parent.signal, current: () => !parent.signal.aborted,
    selectedBackup: { selection, label: "Selected book backup.zip" }, list, preview, commit, replace, canPublish: () => true, refresh, completed: done });
  try {
    await vi.waitFor(() => expect(root.querySelector(".obe-g2-record-import-comparison")?.textContent).toContain("Selected backup"));
    expect(list).not.toHaveBeenCalled();
    expect(preview).toHaveBeenCalledExactlyOnceWith(selection, expect.objectContaining({ bookId: target.bookId }));
    expect(root.querySelector("input[type=file]")).toBeNull();
    expect(commit).not.toHaveBeenCalled(); expect(replace).not.toHaveBeenCalled();
    root.querySelector<HTMLButtonElement>('[data-action="replace-records"]')!.click();
    expect(root.querySelector('[role="alertdialog"]')?.textContent).toContain("Selected book backup.zip");
    expect(replace).not.toHaveBeenCalled();
    root.querySelector<HTMLButtonElement>('[data-action="confirm-replace-records"]')!.click();
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith(outcome, "replace"));
    expect(replace).toHaveBeenCalledExactlyOnceWith("replacement", expect.objectContaining({ bookId: target.bookId }));
    expect(commit).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledOnce();
    expect(preview.mock.calls[0]![1].signal.aborted).toBe(true);
  } finally { dispose(); root.remove(); }
});

it.each(["wrong-workspace", "wrong-book", "wrong-operation", "partial", "parent-closed"] as const)(
  "does not complete or refresh a fixed-source operation on %s", async failure => {
  const root = document.createElement("div"); document.body.append(root);
  const selection = { kind: "selected-backup", root: "verified-backup", bookId: target.bookId, manifestSha256: "a".repeat(64) } as const;
  const owner = new AbortController(), refresh = vi.fn(), completed = vi.fn();
  const preview = vi.fn(async (_source: unknown, context: OperationContext): Promise<Result<readonly BookRecordImportCandidate[]>> => okResult(context.operationId, [
    { bookId: target.bookId, title: "Matched history", annotations: 1, bookmarks: 0, savedPosition: false, missingOnly: ["note"], token: "gap" },
  ]));
  const commit = vi.fn(async (_token: string, context: OperationContext): Promise<Result<BookRecordImportOutcome>> => {
    if (failure === "partial") return { ok: false, operationId: context.operationId, error: { code: "partial", retryable: false } };
    return okResult(failure === "wrong-operation" ? "other-operation" : context.operationId, { kind: "book-reading-records-imported",
      workspaceId: failure === "wrong-workspace" ? "other-workspace" : target.workspaceId, bookId: failure === "wrong-book" ? "other-book" : target.bookId });
  });
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current book", signal: owner.signal, current: () => !owner.signal.aborted,
    selectedBackup: { selection, label: "Chosen backup" }, list: vi.fn(), preview, commit, canPublish: () => true, refresh, completed });
  try {
    const button = root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')!;
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    const previewSignal = preview.mock.calls[0]![1].signal;
    expect(previewSignal.aborted).toBe(false);
    if (failure === "parent-closed") owner.abort();
    button.click();
    if (failure === "parent-closed") expect(commit).not.toHaveBeenCalled();
    else {
      expect(commit).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(root.querySelector('[role="status"]')?.textContent).toContain("result could not be verified"));
    }
    expect(previewSignal.aborted).toBe(true);
    expect(completed).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled();
  } finally { dispose(); root.remove(); }
});

it("auto-selects one eligible history beside disabled items but waits for an explicit import action", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const candidates: BookRecordImportCandidate[] = [
    { bookId: "matched", title: "Matched history", annotations: 2, bookmarks: 1, savedPosition: true, token: "matched-token" },
    { bookId: "blocked", title: "Unmatched history", annotations: 1, bookmarks: 0, savedPosition: false },
  ];
  const outcome: BookRecordImportOutcome = { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
  const signal = new AbortController().signal, completed = vi.fn(), refresh = vi.fn();
  const list = vi.fn(async (context: OperationContext) => okResult(context.operationId,
    [{ root: "ob-ebook/backups/backup-1", createdAt: "2026-11-23T00:00:00Z" }]));
  const preview = vi.fn(async (_selection: unknown, context: OperationContext) => okResult(context.operationId, candidates));
  const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current title", signal, current: () => true,
    list, preview, commit, canPublish: () => true, refresh, completed });
  try {
    const vault = root.querySelector<HTMLSelectElement>("select")!;
    await vi.waitFor(() => expect(vault.options).toHaveLength(2));
    expect(vault.value).toBe("ob-ebook/backups/backup-1");
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    const selected = Array.from(root.querySelectorAll<HTMLSelectElement>("select")).at(-1)!;
    await vi.waitFor(() => expect(selected.options).toHaveLength(3));
    expect(selected.value).toBe("1");
    expect(selected.options[1]?.disabled).toBe(false);
    expect(selected.options[2]?.disabled).toBe(true);
    expect(root.querySelector(".obe-g2-dialog-summary")?.textContent).toContain("Highlights: 2. Bookmarks: 1.");
    expect(root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')?.disabled).toBe(false);
    expect(root.querySelector<HTMLElement>(".obe-g2-record-import-confirmation")?.hidden).toBe(true);
    expect(commit).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();

    root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')!.click();
    await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(outcome, "import"));
    expect(commit).toHaveBeenCalledWith("matched-token", expect.objectContaining({ bookId: target.bookId }));
  } finally { dispose(); root.remove(); }
});

it("previews current versus backup records and requires a safe, distinct replacement confirmation", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const current: BookRecordSummary = { annotations: 4, bookmarks: 2, note: "present", position: { progress: 0.62, updatedAt: "2026-11-23T00:00:00Z" },
    lastRecordedChange: { at: "2026-11-23T00:00:05.000Z", source: "annotation-deletion" } };
  const backup: BookRecordSummary = { annotations: 7, bookmarks: 3, note: "empty", position: { progress: 0.25, updatedAt: "2026-11-22T00:00:00Z" } };
  const candidates: BookRecordImportCandidate[] = [{ bookId: "historical", title: "Same title", annotations: backup.annotations,
    bookmarks: backup.bookmarks, savedPosition: true, replacement: { token: "replacement-token", current, backup,
      differences: ["note-document", "annotations", "bookmarks", "reading-position", "reading-state"] } }];
  const outcome: BookRecordImportOutcome = { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
  const signal = new AbortController().signal, completed = vi.fn(), refresh = vi.fn(), canPublish = vi.fn(() => true);
  const list = vi.fn(async (context: OperationContext) => okResult(context.operationId, [
    { root: "ob-ebook/backups/backup-1", createdAt: "2026-11-23T00:00:00Z" },
    { root: "ob-ebook/backups/backup-2", createdAt: "2026-11-22T00:00:00Z" },
  ]));
  const preview = vi.fn(async (_selection: unknown, context: OperationContext) => okResult(context.operationId, candidates));
  const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const replaceRecord = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current title", signal, current: () => true,
    list, preview, commit, replace: replaceRecord, canPublish, refresh, completed });
  try {
    const vault = root.querySelector<HTMLSelectElement>("select")!;
    await vi.waitFor(() => expect(vault.options).toHaveLength(3));
    vault.value = "ob-ebook/backups/backup-1"; vault.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    const selected = Array.from(root.querySelectorAll<HTMLSelectElement>("select")).at(-1)!;
    await vi.waitFor(() => expect(selected.options).toHaveLength(2));
    expect(selected.value).toBe("1");
    expect(selected.options[1].disabled).toBe(false);
    expect(commit).not.toHaveBeenCalled();
    expect(replaceRecord).not.toHaveBeenCalled();

    const comparison = root.querySelector<HTMLElement>(".obe-g2-record-import-comparison")!;
    expect(selected.getAttribute("aria-describedby")).toContain(comparison.id);
    expect(comparison.hidden).toBe(false);
    expect(comparison.textContent).toContain("Current book");
    expect(comparison.textContent).toContain("Selected backup");
    expect(comparison.textContent).toContain("Highlights: 4. Bookmarks: 2.");
    expect(comparison.textContent).toContain("Highlights: 7. Bookmarks: 3.");
    expect(comparison.textContent).toContain("Note: contains content");
    expect(comparison.textContent).toContain("Note: empty");
    expect(comparison.textContent).toContain("Reading position: 62%");
    expect(comparison.textContent).toContain("Reading position: 25%");
    const detail = comparison.querySelector(".obe-g2-record-import-differences")!.textContent;
    expect(detail).toBe("Note file differs. Highlights differ. Bookmarks differ. Reading position differs. Other reading state differs.");
    expect(detail).not.toContain("Note body differs.");
    const [localCard, backupCard] = Array.from(comparison.querySelectorAll(".obe-g2-record-import-card"));
    expect(localCard.querySelector("time")?.dateTime).toBe("2026-11-23T00:00:05.000Z");
    expect(localCard.textContent).toContain("Highlight deletion");
    expect(backupCard.textContent).toContain("Latest recorded change: unknown");
    expect(backupCard.querySelector("time")).toBeNull();

    const ordinary = root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')!;
    const replace = root.querySelector<HTMLButtonElement>('[data-action="replace-records"]')!;
    const confirmation = root.querySelector<HTMLElement>(".obe-g2-record-import-confirmation")!;
    const cancel = confirmation.querySelector<HTMLButtonElement>("button")!;
    const confirm = root.querySelector<HTMLButtonElement>('[data-action="confirm-replace-records"]')!;
    expect(ordinary.hidden).toBe(true);
    expect(ordinary.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('[data-action="cancel-record-import"]')?.closest('[hidden]')).toBeNull();
    expect(replace.hidden).toBe(false);
    expect(replace.classList.contains("obe-g2-dialog-danger")).toBe(true);
    replace.click();
    expect(confirmation.hidden).toBe(false);
    expect(replace.closest('[hidden]')).not.toBeNull();
    expect(cancel.closest('.obe-g2-dialog-footer')).not.toBeNull();
    expect(confirm.closest('.obe-g2-dialog-body')).toBeNull();
    expect(confirmation.textContent).toContain("all free-form text in its note");
    expect(confirmation.textContent).toContain("EPUB and library shelf membership");
    expect(document.activeElement).toBe(cancel);
    expect(commit).not.toHaveBeenCalled();

    canPublish.mockReturnValue(false);
    confirm.click();
    expect(commit).not.toHaveBeenCalled();
    expect(replaceRecord).not.toHaveBeenCalled();
    expect(root.querySelector("[role=status]")?.textContent).toContain("Close this book and its note");
    canPublish.mockReturnValue(true);
    cancel.click();
    expect(confirmation.hidden).toBe(true);
    expect(document.activeElement).toBe(replace);
    expect(commit).not.toHaveBeenCalled();

    replace.click();
    expect(confirmation.hidden).toBe(false);
    vault.value = "ob-ebook/backups/backup-2"; vault.dispatchEvent(new Event("change"));
    expect(confirmation.hidden).toBe(true);
    expect(ordinary.disabled).toBe(true);
    expect(commit).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    selected.value = "1"; selected.dispatchEvent(new Event("change"));
    replace.click(); confirm.click(); confirm.click();
    await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(outcome, "replace"));
    expect(commit).not.toHaveBeenCalled();
    expect(replaceRecord).toHaveBeenCalledOnce();
    expect(replaceRecord).toHaveBeenCalledWith("replacement-token", expect.objectContaining({ bookId: target.bookId }));
    expect(confirm.disabled).toBe(true);
    expect(refresh).toHaveBeenCalledOnce();
  } finally { dispose(); root.remove(); }
});

it("does not offer a replacement action when the host has no replacement capability", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const summary: BookRecordSummary = { annotations: 1, bookmarks: 0, note: "present" };
  const candidate: BookRecordImportCandidate = { bookId: "historical", title: "Same title", annotations: 1, bookmarks: 0,
    savedPosition: false, replacement: { token: "replacement-token", current: summary, backup: summary } };
  const signal = new AbortController().signal, list = vi.fn(async (context: OperationContext) => okResult(context.operationId,
    [{ root: "ob-ebook/backups/backup-1", createdAt: "2026-11-23T00:00:00Z" }]));
  const preview = vi.fn(async (_selection: unknown, context: OperationContext) => okResult(context.operationId, [candidate]));
  const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, {
    kind: "book-reading-records-imported" as const, workspaceId: target.workspaceId, bookId: target.bookId,
  }));
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current title", signal, current: () => true,
    list, preview, commit, canPublish: () => true, refresh: vi.fn(), completed: vi.fn() });
  try {
    const vault = root.querySelector<HTMLSelectElement>("select")!;
    await vi.waitFor(() => expect(vault.options).toHaveLength(2));
    expect(vault.value).toBe("ob-ebook/backups/backup-1");
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    const selected = Array.from(root.querySelectorAll<HTMLSelectElement>("select")).at(-1)!;
    await vi.waitFor(() => expect(selected.options).toHaveLength(2));
    expect(selected.value).toBe("");
    expect(selected.options[1].disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('[data-action="replace-records"]')?.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>(".obe-g2-record-import-confirmation")?.hidden).toBe(true);
    expect(commit).not.toHaveBeenCalled();
  } finally { dispose(); root.remove(); }
});

it("revokes the replacement confirmation when its dialog is disposed", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const summary: BookRecordSummary = { annotations: 1, bookmarks: 0, note: "present" };
  const candidate: BookRecordImportCandidate = { bookId: "historical", title: "Same title", annotations: 1, bookmarks: 0,
    savedPosition: false, replacement: { token: "replacement-token", current: summary, backup: summary } };
  const signal = new AbortController().signal, list = vi.fn(async (context: OperationContext) => okResult(context.operationId,
    [{ root: "ob-ebook/backups/backup-1", createdAt: "2026-11-23T00:00:00Z" }]));
  const preview = vi.fn(async (_selection: unknown, context: OperationContext) => okResult(context.operationId, [candidate]));
  const outcome: BookRecordImportOutcome = { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
  const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const replaceRecord = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, outcome));
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current title", signal, current: () => true,
    list, preview, commit, replace: replaceRecord, canPublish: () => true, refresh: vi.fn(), completed: vi.fn() });
  try {
    const vault = root.querySelector<HTMLSelectElement>("select")!;
    await vi.waitFor(() => expect(vault.options).toHaveLength(2));
    expect(vault.value).toBe("ob-ebook/backups/backup-1");
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    const selected = Array.from(root.querySelectorAll<HTMLSelectElement>("select")).at(-1)!;
    selected.value = "1"; selected.dispatchEvent(new Event("change"));
    root.querySelector<HTMLButtonElement>('[data-action="replace-records"]')!.click();
    expect(root.querySelector<HTMLElement>(".obe-g2-record-import-confirmation")?.hidden).toBe(false);
    dispose();
    root.querySelector<HTMLButtonElement>('[data-action="confirm-replace-records"]')!.click();
    expect(commit).not.toHaveBeenCalled();
    expect(replaceRecord).not.toHaveBeenCalled();
  } finally { dispose(); root.remove(); }
});

it("previews only a selected source and ignores canceled or expired preview results", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const first = deferred<Result<readonly BookRecordImportCandidate[]>>();
  const second = deferred<Result<readonly BookRecordImportCandidate[]>>();
  const third = deferred<Result<readonly BookRecordImportCandidate[]>>();
  const pending = [first, second, third]; let request = 0;
  const list = vi.fn(async (context: OperationContext) => okResult(context.operationId,
    [{ root: "ob-ebook/backups/backup-1", createdAt: "2026-11-23T00:00:00Z" }, { root: "ob-ebook/backups/backup-2", createdAt: "2026-11-23T00:00:00Z" }]));
  const preview = vi.fn((_selection: unknown, _context: OperationContext) => pending[request++]!.promise);
  const commit = vi.fn(async (_token: string, context: OperationContext) => okResult(context.operationId, {
    kind: "book-reading-records-imported" as const, workspaceId: target.workspaceId, bookId: target.bookId,
  }));
  const completed = vi.fn(), controller = new AbortController();
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current title", signal: controller.signal, current: () => true,
    list, preview, commit, canPublish: () => true, refresh: vi.fn(), completed });
  try {
    const [vault, selected] = Array.from(root.querySelectorAll<HTMLSelectElement>("select"));
    const upload = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    await vi.waitFor(() => expect(vault!.options).toHaveLength(3));
    expect(preview).not.toHaveBeenCalled();
    vault!.dispatchEvent(new Event("change"));
    expect(preview).not.toHaveBeenCalled();

    vault!.value = "ob-ebook/backups/backup-1"; vault!.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(preview).toHaveBeenCalledOnce());
    const firstContext = preview.mock.calls[0]![1];
    expect(firstContext.signal.aborted).toBe(false);

    const file = new File(["zip"], "replacement-source.zip");
    Object.defineProperty(upload, "files", { configurable: true, value: [file] });
    upload.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    const secondContext = preview.mock.calls[1]![1];
    expect(firstContext.signal.aborted).toBe(true);
    expect(secondContext.signal.aborted).toBe(false);
    expect(preview.mock.calls[1]![0]).toMatchObject({ kind: "archive", name: file.name });

    const stale: BookRecordImportCandidate = { bookId: "stale", title: "Stale result", annotations: 9, bookmarks: 0,
      savedPosition: false, token: "stale-token" };
    first.resolve(okResult(firstContext.operationId, [stale]));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(selected!.options).toHaveLength(0);

    const current: BookRecordImportCandidate = { bookId: "matched", title: "Matched history", annotations: 2, bookmarks: 1,
      savedPosition: true, token: "matched-token" };
    second.resolve(okResult(secondContext.operationId, [current]));
    await vi.waitFor(() => expect(selected!.options).toHaveLength(2));
    expect(selected!.value).toBe("1");
    expect(selected!.options[1]?.textContent).toBe("Matched history");
    expect(commit).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();

    Object.defineProperty(upload, "files", { configurable: true, value: [] });
    upload.dispatchEvent(new Event("change"));
    expect(selected!.options).toHaveLength(0);
    expect(preview).toHaveBeenCalledTimes(2);
    vault!.value = "ob-ebook/backups/backup-1"; vault!.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(3));
    const disposedContext = preview.mock.calls[2]![1];
    dispose();
    expect(disposedContext.signal.aborted).toBe(true);
    third.resolve(okResult(disposedContext.operationId, [current]));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(commit).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
  } finally { dispose(); root.remove(); }
});

it("keeps read failures preview-only and exposes no import action", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const list = vi.fn(async (context: OperationContext) => okResult(context.operationId,
    [{ root: "ob-ebook/backups/backup-1", createdAt: "2026-11-23T00:00:00Z" }]));
  const preview = vi.fn(async (_selection: unknown, _context: OperationContext): Promise<Result<readonly BookRecordImportCandidate[]>> => {
    throw new Error("Unreadable selected backup");
  });
  const commit = vi.fn(), controller = new AbortController();
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current title", signal: controller.signal, current: () => true,
    list, preview, commit, canPublish: () => true, refresh: vi.fn(), completed: vi.fn() });
  try {
    const vault = root.querySelector<HTMLSelectElement>("select")!;
    await vi.waitFor(() => expect(vault.options).toHaveLength(2));
    expect(vault.value).toBe("ob-ebook/backups/backup-1");
    await vi.waitFor(() => expect(root.querySelector("[role=status]")?.textContent)
      .toBe("Could not verify the reading records. Select the backup again."));
    expect(preview).toHaveBeenCalledOnce();
    expect(root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')?.closest("[hidden]")).not.toBeNull();
    expect(commit).not.toHaveBeenCalled();
  } finally { dispose(); root.remove(); }
});

it("retires an old file preview when the ZIP picker is canceled and allows the same ZIP to retry", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const candidate: BookRecordImportCandidate = { bookId: "matched", title: "Matched history", annotations: 1,
    bookmarks: 0, savedPosition: false, token: "old-preview-token" };
  const list = vi.fn(async (context: OperationContext) => okResult(context.operationId, []));
  let attempts = 0;
  const preview = vi.fn(async (_selection: unknown, context: OperationContext) => {
    attempts++;
    if (attempts === 1) return okResult(context.operationId, [candidate]);
    throw new Error("The selected ZIP could not be read on retry");
  });
  const commit = vi.fn(), controller = new AbortController();
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Current title", signal: controller.signal, current: () => true,
    list, preview, commit, canPublish: () => true, refresh: vi.fn(), completed: vi.fn() });
  try {
    const upload = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    const [vault, selected] = Array.from(root.querySelectorAll<HTMLSelectElement>("select"));
    const file = new File(["zip"], "same-backup.zip"); let selectedFile: File | undefined;
    Object.defineProperty(upload, "files", { configurable: true, get: () => selectedFile ? [selectedFile] : [] });
    Object.defineProperty(upload, "value", { configurable: true,
      get: () => selectedFile ? `C:\\fakepath\\${selectedFile.name}` : "",
      set: (value: string) => { if (!value) selectedFile = undefined; },
    });
    await vi.waitFor(() => expect(vault!.selectedOptions[0]?.textContent).toBe("No Vault backup found"));
    expect(vault!.disabled).toBe(true);
    const pickZip = upload.parentElement!.querySelector<HTMLButtonElement>("button")!;
    selectedFile = file; upload.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(selected!.options).toHaveLength(2));
    const commitButton = root.querySelector<HTMLButtonElement>('[data-action="commit-record-import"]')!;
    expect(commitButton.disabled).toBe(false);

    const showPicker = vi.spyOn(upload, "click").mockImplementation(() => upload.dispatchEvent(new Event("cancel")));
    pickZip.click();
    expect(showPicker).toHaveBeenCalledOnce();
    expect(selectedFile).toBeUndefined();
    expect(selected!.options).toHaveLength(0);
    expect(commitButton.closest("[hidden]")).not.toBeNull();

    const previousValue = upload.value;
    selectedFile = file;
    if (upload.value !== previousValue) upload.dispatchEvent(new Event("change"));
    else upload.dispatchEvent(new Event("cancel"));
    await vi.waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(root.querySelector("[role=status]")?.textContent)
      .toBe("Could not verify the reading records. Select the backup again."));
    expect(preview.mock.calls[1]![0]).toMatchObject({ kind: "archive", name: file.name });
    expect(commitButton.closest("[hidden]")).not.toBeNull();
    commitButton.click();
    expect(commit).not.toHaveBeenCalled();
  } finally { dispose(); root.remove(); }
});


it.each(["cancel", "ZIP", "failed-list"])("does not turn late backup discovery into a new selection: %s", async mode => {
  const root = document.createElement("div"); document.body.append(root);
  const ready = deferred<void>();
  const preview = vi.fn(async (_selection: unknown, c: OperationContext) => okResult(c.operationId, []));
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title:"Book", signal:new AbortController().signal, current:()=>true,
    list: async c => { await ready.promise; if (mode === "failed-list") throw new Error("unavailable");
      return okResult(c.operationId, [{ root:"backup-1", createdAt:"today" }]); },
    preview, commit:vi.fn(), canPublish:()=>true, refresh:vi.fn(), completed:vi.fn() });
  try {
    const select = root.querySelector("select")!, input = root.querySelector<HTMLInputElement>("input[type=file]")!;
    if (mode !== "failed-list") {
      vi.spyOn(input, "click").mockImplementation(() => {}); input.parentElement!.querySelector("button")!.click();
      if (mode === "ZIP") {
        Object.defineProperty(input, "files", {value:[new File(["x"], "mine.zip")]}); input.dispatchEvent(new Event("change"));
      }
    }
    ready.resolve();
    await vi.waitFor(() => expect(select.getAttribute("aria-busy")).toBe("false"));
    expect(select.value).toBe(""); expect(preview).toHaveBeenCalledTimes(mode === "ZIP" ? 1 : 0);
    if (mode === "failed-list") expect(select.options[0]?.textContent).toBe("Could not check Vault backups");
  } finally { dispose(); root.remove(); }
});

it("lets a dispatched Backup replacement finish without updating a retired review", async () => {
  const root = document.createElement("section"); document.body.append(root);
  const selection = { kind: "selected-backup", root: "verified-backup", bookId: target.bookId, manifestSha256: "a".repeat(64) } as const;
  const summary: BookRecordSummary = { annotations: 1, bookmarks: 0, note: "present" };
  const candidate: BookRecordImportCandidate = { bookId: target.bookId, title: "Same book", annotations: 1, bookmarks: 0,
    savedPosition: false, replacement: { token: "replacement", current: summary, backup: summary } };
  const outcome: BookRecordImportOutcome = { kind: "book-reading-records-imported", workspaceId: target.workspaceId, bookId: target.bookId };
  const parent = new AbortController(), task = new AbortController();
  const completed = vi.fn(), refresh = vi.fn(), commit = vi.fn();
  const pending = deferred<Result<BookRecordImportOutcome>>();
  const preview = vi.fn(async (_selection: unknown, ctx: OperationContext) => okResult(ctx.operationId, [candidate]));
  const replace = vi.fn((_token: string, _ctx: OperationContext) => pending.promise);
  const run = async <T,>(kind: "record-review-preview" | "record-review-replace" | "record-review-fill" | "record-review-continue",
    execute: (ctx: OperationContext) => Promise<Result<T>>) => execute({ operationId: kind, generation: 1, signal: task.signal });
  const dispose = mountBookRecordImport(root, target, { title: "Same book", signal: parent.signal, current: () => !parent.signal.aborted,
    close: vi.fn(), selectedBackup: { selection, label: "Chosen backup" }, embeddedBackupReview: true,
    run, list: vi.fn(), preview, commit, replace, canPublish: () => true, refresh, completed });
  try {
    const button = root.querySelector<HTMLButtonElement>('[data-action="replace-records"]')!;
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    const previewSignal = preview.mock.calls[0]![1].signal;
    expect(previewSignal.aborted).toBe(false);
    button.click();
    expect(replace).toHaveBeenCalledExactlyOnceWith("replacement", expect.objectContaining({ bookId: target.bookId, signal: task.signal }));
    parent.abort();
    expect(task.signal.aborted).toBe(false);
    expect(previewSignal.aborted).toBe(false);
    pending.resolve(okResult("record-review-replace", outcome));
    await pending.promise;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(completed).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledOnce();
  } finally { dispose(); root.remove(); }
});

it.each([
  { locale: "en", notice: "Reading records could not be imported. This older library format does not support full replacement." },
  { locale: "zh-CN", notice: "无法导入阅读记录。旧版书库不支持整套替换。" },
  { locale: "ru", notice: "Не удалось импортировать записи чтения. Библиотека старого формата не поддерживает полную замену записей." },
] as const)("localizes the format limit accompanying the legacy record replacement refusal in $locale", async ({ locale, notice }) => {
  const previous = getUiLocale();
  setUiLocale(locale);
  const root = document.createElement("div"); document.body.append(root);
  const preview = vi.fn(async (_: unknown, ctx: OperationContext) => errorResult<readonly BookRecordImportCandidate[]>(ctx.operationId, createDomainError("unsupported", {
    message: "private path/workspace.json", cause: { kind: "legacy-paired-record-replacement" },
  })));
  const commit = vi.fn();
  const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Book", signal: new AbortController().signal,
    current: () => true, list: async ctx => okResult(ctx.operationId, [{ root: "ob-ebook/backups/backup-1", createdAt: "2026-11-23T00:00:00Z" }]),
    preview, commit, canPublish: () => true, refresh: vi.fn(), completed: vi.fn() });
  try {
    await vi.waitFor(() => expect(root.querySelector("[role=status]")?.textContent).toBe(notice));
    expect(root.textContent).not.toContain("workspace.json");
    expect(root.querySelector<HTMLButtonElement>('[data-action="replace-records"]')?.hidden).toBe(true);
    expect(commit).not.toHaveBeenCalled();
  } finally { dispose(); root.remove(); setUiLocale(previous); }
});

it.each([undefined, {kind: "unknown-replacement-limitation"}])(
  "keeps ordinary unsupported previews generic without the verified legacy reason (%s)", async cause => {
    const root = document.createElement("div"); document.body.append(root);
    const preview = vi.fn(async (_: unknown, ctx: OperationContext) => errorResult<readonly BookRecordImportCandidate[]>(ctx.operationId, createDomainError("unsupported", {
      message: "Reading-record import requires verified embedded Book Note ownership", cause,
    })));
    const commit = vi.fn();
    const dispose = mountBookRecordImport(root, target, { close: vi.fn(), title: "Book", signal: new AbortController().signal,
      current: () => true, list: async ctx => okResult(ctx.operationId, [{ root: "ob-ebook/backups/backup-1", createdAt: "2026-11-23T00:00:00Z" }]),
      preview, commit, canPublish: () => true, refresh: vi.fn(), completed: vi.fn() });
    try {
      await vi.waitFor(() => expect(root.querySelector("[role=status]")?.textContent)
        .toBe("This library or backup format does not support importing reading records here."));
      expect(root.querySelector<HTMLButtonElement>('[data-action="replace-records"]')?.hidden).toBe(true);
      expect(commit).not.toHaveBeenCalled();
    } finally { dispose(); root.remove(); }
  },
);

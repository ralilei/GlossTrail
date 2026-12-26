import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setUiLocale, uiText } from "../src/i18n";
import { BUNDLED_SAMPLE } from "../src/initialization-sample";
import { mountInitializationUi, type InitializationUiHost } from "../src/initialization-ui";

beforeEach(() => setUiLocale("zh-CN"));
afterEach(() => { setUiLocale("en"); document.body.replaceChildren(); });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
function fixture(options: Parameters<typeof mountInitializationUi>[2] = {}, overrides: Partial<InitializationUiHost> = {}) {
  const parent = document.createElement("div"); document.body.append(parent);
  const defaultScan = vi.fn(async () => 0);
  const host: InitializationUiHost = {
    isCurrent: vi.fn(() => true), vaultName: "一次性 Vault",
    inspect: vi.fn(async root => ({ kind: "empty" as const, root })),
    discoverVaultBooks: defaultScan, discoverImportableBooks: defaultScan,
    create: vi.fn(async () => ({ associationCommitted: true, runtimeReady: true })),
    associate: vi.fn(async () => ({ associationCommitted: true, runtimeReady: true })), chooseFolder: vi.fn(async () => null), openBackup: vi.fn(), inspectOriginal: vi.fn(),
    ready: vi.fn(async () => undefined), showRemaining: vi.fn(async () => undefined), ...overrides,
  };
  if (overrides.discoverVaultBooks && overrides.discoverImportableBooks === undefined) host.discoverImportableBooks = overrides.discoverVaultBooks;
  const mounted = mountInitializationUi(parent, host, options);
  const input = parent.querySelector<HTMLInputElement>(".obe-initialization-path")!, primary = parent.querySelector<HTMLButtonElement>(".obe-initialization-primary")!;
  const location = parent.querySelector<HTMLDetailsElement>(".obe-initialization-location")!;
  const locationSummary = parent.querySelector<HTMLElement>(".obe-initialization-location-summary")!;
  const locationLink = parent.querySelector<HTMLButtonElement>(".obe-initialization-location-link")!;
  const locationBack = parent.querySelector<HTMLButtonElement>(".obe-initialization-location-back")!;
  const priorLink = parent.querySelector<HTMLButtonElement>(".obe-initialization-prior-link")!;
  const emptyCreate = parent.querySelector<HTMLButtonElement>(".obe-initialization-empty-create")!;
  const change = (value: string) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
  const showAlternatives = () => {
    const alternatives = parent.querySelector<HTMLDetailsElement>(".obe-initialization-alternatives")!;
    alternatives.open = true; alternatives.dispatchEvent(new Event("toggle"));
    return alternatives;
  };
  return { parent, host, mounted, input, primary, location, locationSummary, locationLink, locationBack, priorLink, emptyCreate, change, showAlternatives };
}

async function waitUntilReady(primary: HTMLButtonElement) {
  await vi.waitFor(() => expect(primary.disabled).toBe(false));
}

describe("shared initialization home and settings UI", () => {
  it("inspects the default path read-only, folds its editor, and has one main action", async () => {
    const f = fixture();
    await vi.waitFor(() => expect(f.primary.textContent).toBe("开始阅读样书"));
    expect(f.input.value).toBe("GlossTrail"); expect(f.location.open).toBe(false);
    expect(f.locationSummary.textContent).toContain("GlossTrail");
    expect(f.locationSummary.textContent).not.toBe(f.parent.querySelector(".obe-initialization-location-editor > button")!.textContent);
    expect(f.host.inspect).toHaveBeenCalledExactlyOnceWith("GlossTrail", expect.any(AbortSignal));
    expect(f.host.discoverImportableBooks).toHaveBeenCalledExactlyOnceWith("GlossTrail", expect.any(AbortSignal));
    expect(f.parent.querySelectorAll(".obe-initialization-primary")).toHaveLength(1);
    expect(f.parent.querySelector('input[type="checkbox"]')).toBeNull();
    expect(f.parent.querySelector('[role="status"]')).not.toBeNull(); expect(f.parent.querySelector('[role="alert"]')).toBeNull();
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-enter-library")!.hidden).toBe(true);
    expect(f.priorLink.textContent).toBe(uiText("Existing reading library or backup?"));
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!.hidden).toBe(true);
    expect(f.parent.querySelectorAll(".obe-initialization-prior-panel > button")).toHaveLength(3);
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-original-location")!.hidden).toBe(true);
    expect(f.parent.querySelector(".obe-initialization > p")?.textContent?.toLowerCase() ?? "").not.toContain("sample");
    expect(f.host.create).not.toHaveBeenCalled(); expect(f.host.associate).not.toHaveBeenCalled(); expect(f.host.chooseFolder).not.toHaveBeenCalled();
  });

  it("shows the sample cover, title and author only for a confirmed zero-count scan", async () => {
    const f = fixture(); await vi.waitFor(() => expect(f.primary.textContent).toBe("开始阅读样书"));
    const sample = f.parent.querySelector<HTMLElement>(".obe-initialization-sample")!;
    expect(sample.hidden).toBe(false);
    expect(sample.querySelector(".obe-initialization-sample-cover")).not.toBeNull();
    expect(sample.textContent).toContain(BUNDLED_SAMPLE.title); expect(sample.textContent).toContain(BUNDLED_SAMPLE.author);
    expect(f.parent.querySelector(".obe-initialization-status")!.textContent).toBe("");
    expect(f.parent.querySelector(".obe-initialization-intro")!.textContent).toBe("");
    expect(f.parent.querySelector('input[type="checkbox"]')).toBeNull();
    expect(f.emptyCreate.hidden).toBe(false);
  });

  it("starts ordinary sample import and opens its returned book ID with one click", async () => {
    const sampleHost = {
      isCurrent: vi.fn(() => true),
      add: vi.fn(async () => ({ ok: true as const, operationId: "sample", value: { kind: "ready" as const, bookId: "ordinary-import-id", existing: false } })),
      chooseExisting: vi.fn(async () => ({ ok: true as const, operationId: "sample", value: { kind: "ready" as const, bookId: "ordinary-import-id", existing: true } })),
      open: vi.fn(async () => true), enterLibrary: vi.fn(async () => undefined), refreshLibrary: vi.fn(async () => undefined),
      openBackup: vi.fn(),
    };
    const sampleHostFactory = vi.fn(() => sampleHost);
    const f = fixture({}, { sampleHost: sampleHostFactory }); await waitUntilReady(f.primary);
    expect(f.primary.textContent).toBe("开始阅读样书");
    expect(sampleHostFactory).not.toHaveBeenCalled(); expect(sampleHost.add).not.toHaveBeenCalled();
    f.primary.click();
    await vi.waitFor(() => expect(sampleHost.add).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(sampleHost.open).toHaveBeenCalledOnce());
    expect(f.host.create).toHaveBeenCalledOnce(); expect(sampleHostFactory).toHaveBeenCalledOnce();
    expect(sampleHost.open).toHaveBeenCalledWith("ordinary-import-id", true); expect(f.host.ready).not.toHaveBeenCalled();
  });

  it("shows the exact positive EPUB count, chooses books, and opens the normal import surface after creation", async () => {
    const openVaultImport = vi.fn(async () => undefined);
    const f = fixture({}, { discoverImportableBooks: vi.fn(async () => 2), openVaultImport });
    await vi.waitFor(() => expect(f.primary.textContent).toBe("选择书籍"));
    setUiLocale("en");
    expect(f.parent.querySelector(".obe-initialization-status")!.textContent).toBe(uiText("Found 2 books you can import. You can choose just one."));
    expect(f.parent.querySelector(".obe-initialization-intro")!.textContent).toBe(uiText("Choosing books first creates an empty library here; books are imported only after you confirm."));
    const homeChildren = Array.from(f.mounted.element.children);
    expect(homeChildren[0]).toBe(f.parent.querySelector("h2"));
    expect(homeChildren[1]).toBe(f.parent.querySelector(".obe-initialization-status"));
    expect(homeChildren[2]).toBe(f.parent.querySelector(".obe-initialization-intro"));
    setUiLocale("ru"); expect(f.parent.querySelector(".obe-initialization-status")!.textContent).toContain("2");
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-sample")!.hidden).toBe(true);
    expect(f.emptyCreate.hidden).toBe(false); expect(f.host.create).not.toHaveBeenCalled();
    f.primary.click();
    await vi.waitFor(() => expect(openVaultImport).toHaveBeenCalledOnce());
    expect(f.host.create).toHaveBeenCalledOnce(); expect(openVaultImport).toHaveBeenCalledWith("GlossTrail");
    expect(f.host.ready).not.toHaveBeenCalled();
  });

  it("creates an explicitly empty library as a secondary action even when EPUBs were found", async () => {
    const openVaultImport = vi.fn(async () => undefined);
    const f = fixture({}, { discoverImportableBooks: vi.fn(async () => 4), openVaultImport });
    await vi.waitFor(() => expect(f.primary.textContent).toBe("选择书籍"));
    f.emptyCreate.click(); await vi.waitFor(() => expect(f.host.ready).toHaveBeenCalledOnce());
    expect(f.host.ready).toHaveBeenCalledWith(true);
    expect(f.host.create).toHaveBeenCalledOnce(); expect(openVaultImport).not.toHaveBeenCalled();
  });

  it.each(["Reading copy\\ob-ebook", "Books/My Reading"]) ("checks a location draft before adopting it and creating", async value => {
    const f = fixture(); await waitUntilReady(f.primary);
    f.locationLink.click(); expect(f.location.open).toBe(true); f.change(value);
    expect(f.host.inspect).toHaveBeenCalledTimes(1);
    expect(f.locationLink.textContent).toContain("GlossTrail");
    const normalized = value.replace(/\\/g, "/");
    f.primary.click(); await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Use this location")));
    expect(f.host.inspect).toHaveBeenLastCalledWith(normalized, expect.any(AbortSignal));
    expect(f.parent.querySelector(".obe-initialization-preview")!.textContent).toContain(normalized);
    expect(f.host.create).not.toHaveBeenCalled();
    f.primary.click(); await vi.waitFor(() => expect(f.primary.textContent).toBe("开始阅读样书"));
    expect(f.locationLink.textContent).toContain(normalized);
    expect(f.host.create).not.toHaveBeenCalled();
    f.primary.click(); await vi.waitFor(() => expect(f.host.create).toHaveBeenCalledOnce());
    expect(f.host.create).toHaveBeenCalledWith(normalized, expect.any(Function));
  });

  it.each(["", "/outside", "../elsewhere", "https://example.com", "C:\\Books"])("retains and rejects invalid location draft %s without inspection or creation", async value => {
    const f = fixture(); await waitUntilReady(f.primary); f.locationLink.click(); f.change(value);
    expect(f.input.value).toBe(value); expect(f.input.getAttribute("aria-invalid")).toBe("true");
    expect(f.location.open).toBe(true); expect(f.host.inspect).toHaveBeenCalledTimes(1); expect(f.host.create).not.toHaveBeenCalled();
  });

  it("keeps the explicit elsewhere-create location empty and expanded instead of reusing the default", async () => {
    const f = fixture({ elsewhere: true });
    expect(f.input.value).toBe(""); expect(f.location.open).toBe(true); expect(f.host.inspect).not.toHaveBeenCalled();
    expect(f.primary.textContent).toBe("检查位置"); expect(f.host.create).not.toHaveBeenCalled();
  });

  it("keeps metadata-only EPUB-file wording for normal maintenance setup", async () => {
    const fileScan = vi.fn(async () => 2), bookScan = vi.fn(async () => 7);
    const f = fixture({ elsewhere: true }, { discoverVaultBooks: fileScan, discoverImportableBooks: bookScan });
    f.change("AnotherLibrary"); f.primary.click();
    await vi.waitFor(() => expect(f.parent.querySelector(".obe-initialization-status")!.textContent).toContain(uiText("Found {0} EPUB files in this Vault. Choosing books first creates an empty library here. No books are imported until you confirm your selection.", 2)));
    expect(fileScan).toHaveBeenCalledOnce(); expect(bookScan).not.toHaveBeenCalled();
    expect(f.host.create).not.toHaveBeenCalled();
  });

  it("offers original-location inspection only after the location check fails", async () => {
    const f = fixture({}, { inspect: vi.fn(async () => { throw new Error("unavailable"); }) });
    await vi.waitFor(() => expect(f.primary.disabled).toBe(false));
    f.locationLink.click(); f.primary.click();
    await vi.waitFor(() => expect(f.parent.querySelector<HTMLElement>(".obe-initialization-original-location")!.hidden).toBe(false));
    expect(f.parent.querySelectorAll(".obe-initialization-prior-panel > button")).toHaveLength(3);
    f.parent.querySelector<HTMLButtonElement>(".obe-initialization-original-location")!.click();
    expect(f.host.inspectOriginal).toHaveBeenCalledOnce(); expect(f.host.inspectOriginal).toHaveBeenCalledWith("GlossTrail");
  });

  it("keeps the explicit elsewhere-create location empty and expanded instead of reusing the default", async () => {
    const f = fixture({ elsewhere: true });
    expect(f.input.value).toBe(""); expect(f.location.open).toBe(true); expect(f.host.inspect).not.toHaveBeenCalled();
    expect(f.primary.textContent).toBe("检查位置"); expect(f.host.create).not.toHaveBeenCalled();
  });

  it("associates an existing library only through the prior layer and explicit confirmation", async () => {
    const f = fixture({ initialPath: "legacy/library" }, {
      inspect: vi.fn(async root => ({ kind: "existing" as const, root, books: 3, workspaceId: "old-workspace" })),
    });
    await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Associate an existing reading library")));
    expect(f.locationLink.textContent).toContain("legacy/library");
    f.primary.click();
    expect(f.host.associate).not.toHaveBeenCalled(); expect(f.host.create).not.toHaveBeenCalled();
    const prior = f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!;
    expect(prior.hidden).toBe(false); expect(prior.querySelectorAll("button")).toHaveLength(3);
    prior.querySelector<HTMLButtonElement>(".obe-initialization-prior-existing")!.click();
    f.primary.click(); await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Use this location")));
    f.primary.click(); await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Associate an existing reading library")));
    expect(f.host.associate).not.toHaveBeenCalled();
    f.primary.click(); await vi.waitFor(() => expect(f.host.associate).toHaveBeenCalledOnce());
    expect(f.host.create).not.toHaveBeenCalled(); expect(f.host.discoverImportableBooks).not.toHaveBeenCalled();
  });

  it("does not reuse the existing-mode initial path as the create-mode draft", async () => {
    const f = fixture({ useExisting: true, initialPath: "LegacyWorkspace" }, {
      inspect: vi.fn(async root => ({ kind: "existing" as const, root })),
    });
    await vi.waitFor(() => expect(f.primary.textContent).toBe("使用此阅读库"));
    f.parent.querySelector<HTMLButtonElement>(".obe-initialization-back-create")!.click();
    expect(f.input.value).toBe("GlossTrail");
    await vi.waitFor(() => expect(f.host.inspect).toHaveBeenLastCalledWith("GlossTrail", expect.any(AbortSignal)));
    await vi.waitFor(() => expect(f.primary.textContent).toBe("使用此阅读库"));
    expect(f.host.create).not.toHaveBeenCalled();
  });

  it("preserves distinct create and existing-location drafts in the normal maintenance form", async () => {
    const f = fixture({ elsewhere: true }); await waitUntilReady(f.primary);
    f.location.open = true; f.change("CreateDraft"); f.primary.click();
    await vi.waitFor(() => expect(f.primary.textContent).toBe("开始阅读样书"));
    const alternatives = f.showAlternatives(); alternatives.querySelector<HTMLButtonElement>(".obe-initialization-use-existing")!.click();
    expect(f.input.value).toBe(""); expect(f.location.open).toBe(true);
    f.change("ExistingDraft");
    f.parent.querySelector<HTMLButtonElement>(".obe-initialization-back-create")!.click();
    expect(f.input.value).toBe("CreateDraft"); expect(f.location.open).toBe(false);
    await vi.waitFor(() => expect(f.primary.textContent).toBe("开始阅读样书"));
    expect(f.host.inspect).toHaveBeenLastCalledWith("CreateDraft", expect.any(AbortSignal));
    f.showAlternatives().querySelector<HTMLButtonElement>(".obe-initialization-use-existing")!.click();
    expect(f.input.value).toBe("ExistingDraft"); expect(f.parent.querySelector("h2")!.textContent).toBe("使用已有阅读库");
  });

  it("keeps an existing-library check from creating an empty target", async () => {
    const f = fixture({ useExisting: true }, {
      inspect: vi.fn(async root => ({ kind: "empty" as const, root })),
    });
    f.change("ExistingShelf"); f.primary.click(); await vi.waitFor(() => expect(f.host.inspect).toHaveBeenCalledOnce());
    expect(f.primary.textContent).toBe("检查位置");
    f.primary.click(); await vi.waitFor(() => expect(f.host.inspect).toHaveBeenCalledTimes(2));
    expect(f.host.create).not.toHaveBeenCalled(); expect(f.host.associate).not.toHaveBeenCalled();
  });

  it("allows folder-picker cancellation without adopting the position draft", async () => {
    const f = fixture(); await waitUntilReady(f.primary);
    f.locationLink.click(); f.change("DraftLocation");
    f.host.chooseFolder = vi.fn(async () => null);
    f.parent.querySelector<HTMLButtonElement>(".obe-initialization-location-editor > button")!.click();
    await vi.waitFor(() => expect(f.host.chooseFolder).toHaveBeenCalledOnce());
    expect(f.input.value).toBe("DraftLocation"); expect(f.host.create).not.toHaveBeenCalled(); expect(f.host.associate).not.toHaveBeenCalled();
  });

  it("does not return to the library before an association has committed", async () => {
    const f = fixture(); await waitUntilReady(f.primary);
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-enter-library")!.hidden).toBe(true);
    expect(f.host.ready).not.toHaveBeenCalled();
  });

  it("reports false host navigation as ready-but-not-opened and keeps a retry in place", async () => {
    const ready = vi.fn(async () => false);
    const f = fixture({}, { ready }); await vi.waitFor(() => expect(f.primary.textContent).toBe("开始阅读样书"));
    f.emptyCreate.click(); await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    const status = f.parent.querySelector(".obe-initialization-status")!;
    await vi.waitFor(() => expect(status.textContent).toContain("阅读库已就绪，但无法打开书库界面"));
    expect(status.textContent).not.toContain("正在打开");
    const enter = f.parent.querySelector<HTMLButtonElement>(".obe-initialization-enter-library")!;
    expect(enter.hidden).toBe(false); enter.click();
    await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(2));
    expect(ready.mock.calls[0]).toEqual([true]); expect(ready.mock.calls[1]).toEqual([]);
    await vi.waitFor(() => expect(status.textContent).toContain("阅读库已就绪，但无法打开书库界面"));
    expect(status.textContent).not.toContain("正在打开");
  });

  it("keeps a confirmed association separate from incomplete startup and blocks duplicate writes", async () => {
    const f = fixture({ initialPath: "ExistingShelf", useExisting: true }, {
      inspect: vi.fn(async root => ({ kind: "existing" as const, root })),
      associate: vi.fn(async () => ({ associationCommitted: true, runtimeReady: false })),
    });
    await vi.waitFor(() => expect(f.primary.textContent).toBe("使用此阅读库"));
    f.primary.click(); await vi.waitFor(() => expect(f.parent.textContent).toContain("关联已保存"));
    expect(f.mounted.element.getAttribute("aria-busy")).toBe("false"); expect(f.primary.hidden).toBe(true);
    expect(f.input.disabled).toBe(true); expect(f.host.ready).not.toHaveBeenCalled();
    const remaining = Array.from(f.parent.querySelectorAll("button")).find(button => button.textContent === "查看剩余步骤")!;
    expect(remaining.disabled).toBe(false); remaining.click(); expect(f.host.showRemaining).toHaveBeenCalledOnce();
    f.primary.click(); expect(f.host.associate).toHaveBeenCalledOnce();
  });

  it("retires a closed owner and does not navigate after a late committed create or dispatch twice", async () => {
    const f = fixture(), gate = deferred<Awaited<ReturnType<InitializationUiHost["create"]>>>();
    await waitUntilReady(f.primary);
    f.host.create = vi.fn(() => gate.promise); f.primary.click(); f.primary.click();
    expect(f.host.create).toHaveBeenCalledOnce(); const owns = vi.mocked(f.host.create).mock.calls[0]![1]; expect(owns()).toBe(true);
    f.mounted.dispose(); gate.resolve({ associationCommitted: true, runtimeReady: true }); await Promise.resolve(); await Promise.resolve();
    expect(owns()).toBe(false); expect(f.host.ready).not.toHaveBeenCalled();
  });

  it("shows scanning separately from an unknown result and permits a one-click explicit empty create", async () => {
    const gate = deferred<number>();
    const f = fixture({}, { discoverImportableBooks: vi.fn(() => gate.promise) });
    await vi.waitFor(() => expect(f.parent.textContent).toContain("正在扫描此 Vault 中符合条件的 EPUB"));
    expect(f.primary.disabled).toBe(true); expect(f.primary.textContent).toBe("正在查找 EPUB…");
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-sample")!.hidden).toBe(true);
    expect(f.emptyCreate.disabled).toBe(false);
    f.emptyCreate.click(); await vi.waitFor(() => expect(f.host.ready).toHaveBeenCalledOnce());
    gate.resolve(2); await Promise.resolve(); await Promise.resolve();
    expect(f.host.create).toHaveBeenCalledOnce(); expect(f.parent.textContent).not.toContain("Found 2 books you can import.");
  });

  it("keeps discovery failures unknown, retries explicitly, and never recommends the sample before a zero result", async () => {
    const discovery = vi.fn().mockRejectedValueOnce(new Error("scan unavailable")).mockResolvedValue(0);
    const f = fixture({}, { discoverImportableBooks: discovery });
    await vi.waitFor(() => expect(f.parent.textContent).toContain("结果未知"));
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-sample")!.hidden).toBe(true);
    expect(f.primary.textContent).toBe("重试扫描 Vault EPUB"); expect(f.emptyCreate.hidden).toBe(false);
    f.primary.focus(); f.primary.click();
    await vi.waitFor(() => expect(discovery).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(f.primary.textContent).toBe("开始阅读样书"));
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-sample")!.hidden).toBe(false);
    expect(f.primary.disabled).toBe(false); expect(f.host.create).not.toHaveBeenCalled();
  });

  it("accepts a confirmed zero-count scan only and rejects an invalid discovery result as unknown", async () => {
    const f = fixture({}, { discoverImportableBooks: vi.fn(async () => Number.NaN) });
    await vi.waitFor(() => expect(f.parent.textContent).toContain("结果未知"));
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-sample")!.hidden).toBe(true);
    expect(f.primary.textContent).toBe("重试扫描 Vault EPUB");
  });

  it("uses the explicit empty-library secondary action to skip an unknown scan and create once", async () => {
    const f = fixture({}, { discoverImportableBooks: vi.fn(async () => { throw new Error("unknown"); }) });
    await vi.waitFor(() => expect(f.parent.textContent).toContain("结果未知"));
    f.emptyCreate.click(); await vi.waitFor(() => expect(f.host.ready).toHaveBeenCalledOnce());
    expect(f.host.create).toHaveBeenCalledOnce(); expect(f.host.discoverImportableBooks).toHaveBeenCalledOnce();
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-sample")!.hidden).toBe(true);
  });

  it("keeps a committed create single-shot when the Vault importer fails to open", async () => {
    const f = fixture({}, { discoverImportableBooks: vi.fn(async () => 2), openVaultImport: vi.fn(async () => { throw new Error("panel failed"); }) });
    await vi.waitFor(() => expect(f.primary.textContent).toBe("选择书籍"));
    f.primary.click(); await vi.waitFor(() => expect(f.parent.textContent).toContain("阅读库已创建，但未能打开 Vault 导入面板"));
    expect(f.host.create).toHaveBeenCalledOnce(); expect(f.host.openVaultImport).toHaveBeenCalledOnce(); expect(f.host.ready).not.toHaveBeenCalled();
    f.parent.querySelector<HTMLButtonElement>(".obe-initialization-enter-library")!.click();
    expect(f.host.ready).toHaveBeenCalledOnce(); expect(f.host.create).toHaveBeenCalledOnce();
  });

  it("does not claim a library was created when create rejects before confirmation", async () => {
    const create = vi.fn(async () => { throw new Error("admission denied"); });
    const f = fixture({}, { discoverImportableBooks: vi.fn(async () => 2), create, openVaultImport: vi.fn(async () => undefined) });
    await vi.waitFor(() => expect(f.primary.textContent).toBe("选择书籍"));
    f.primary.click(); await vi.waitFor(() => expect(f.parent.textContent).toContain("操作未返回已确认的结果"));
    expect(f.parent.textContent).not.toContain("阅读库已创建"); expect(create).toHaveBeenCalledOnce();
    expect(f.host.openVaultImport).not.toHaveBeenCalled(); expect(f.host.ready).not.toHaveBeenCalled();
  });

  it("does not open a late Vault importer after its create owner is disposed", async () => {
    const gate = deferred<Awaited<ReturnType<InitializationUiHost["create"]>>>();
    const f = fixture({}, { discoverImportableBooks: vi.fn(async () => 2), create: vi.fn(() => gate.promise), openVaultImport: vi.fn(async () => undefined) });
    await vi.waitFor(() => expect(f.primary.textContent).toBe("选择书籍"));
    f.primary.click(); const owns = vi.mocked(f.host.create).mock.calls[0]![1];
    f.mounted.dispose(); gate.resolve({ associationCommitted: true, runtimeReady: true }); await Promise.resolve(); await Promise.resolve();
    expect(owns()).toBe(false); expect(f.host.openVaultImport).not.toHaveBeenCalled(); expect(f.host.ready).not.toHaveBeenCalled();
  });

  it("updates the visible and host modal title for first-read layers and locale changes", async () => {
    const onTitleChange = vi.fn(); const f = fixture({}, { onTitleChange });
    await waitUntilReady(f.primary);
    expect(onTitleChange).toHaveBeenLastCalledWith(uiText("Start reading"));
    setUiLocale("ru"); expect(f.parent.querySelector("h2")!.textContent).toBe(uiText("Start reading"));
    expect(onTitleChange).toHaveBeenLastCalledWith(uiText("Start reading"));
    f.priorLink.click();
    expect(f.parent.querySelector("h2")!.textContent).toBe(uiText("Existing reading library or backup"));
    expect(onTitleChange).toHaveBeenLastCalledWith(uiText("Existing reading library or backup"));
    f.parent.querySelector<HTMLButtonElement>(".obe-initialization-prior-existing")!.click();
    expect(f.parent.querySelector("h2")!.textContent).toBe(uiText("Associate an existing reading library"));
    expect(onTitleChange).toHaveBeenLastCalledWith(uiText("Associate an existing reading library"));
  });

  it("discards an unchecked position draft on cancel and leaves the accepted home location unchanged", async () => {
    const f = fixture(); await waitUntilReady(f.primary);
    f.locationLink.click(); f.change("DraftLocation");
    expect(f.host.inspect).toHaveBeenCalledOnce();
    f.primary.click(); await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Use this location")));
    expect(f.host.create).not.toHaveBeenCalled();
    f.locationBack.click();
    expect(f.locationLink.textContent).toContain("GlossTrail");
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!.hidden).toBe(true);
    f.primary.click(); await vi.waitFor(() => expect(f.host.create).toHaveBeenCalledOnce());
    expect(f.host.create).toHaveBeenCalledWith("GlossTrail", expect.any(Function));
  });

  it("restores the found-book count after position cancel and the Prior layer without rescanning", async () => {
    const discover = vi.fn(async () => 2);
    const f = fixture({}, { discoverImportableBooks: discover });
    await vi.waitFor(() => expect(f.primary.textContent).toBe("选择书籍"));
    const count = f.parent.querySelector(".obe-initialization-status")!.textContent;
    f.locationLink.click(); expect(f.mounted.back()).toBe(true);
    expect(f.parent.querySelector(".obe-initialization-status")!.textContent).toBe(count);
    f.priorLink.click(); expect(f.mounted.back()).toBe(true);
    expect(f.parent.querySelector(".obe-initialization-status")!.textContent).toBe(count);
    expect(discover).toHaveBeenCalledOnce(); expect(f.host.create).not.toHaveBeenCalled();
  });

  it("restores an unknown-scan reason after cancel without misreporting an empty Vault", async () => {
    const discover = vi.fn(async () => { throw new Error("scan unavailable"); });
    const f = fixture({}, { discoverImportableBooks: discover });
    await vi.waitFor(() => expect(f.parent.textContent).toContain("结果未知"));
    const status = f.parent.querySelector(".obe-initialization-status")!.textContent;
    f.locationLink.click(); expect(f.mounted.back()).toBe(true);
    expect(f.parent.querySelector(".obe-initialization-status")!.textContent).toBe(status);
    expect(f.parent.textContent).toContain("结果未知"); expect(discover).toHaveBeenCalledOnce();
  });

  it("returns association steps to Prior and never to new-library creation", async () => {
    const f = fixture({}, { inspect: vi.fn(async root => ({ kind: "existing" as const, root, books: 1 })) });
    await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Associate an existing reading library")));
    f.primary.click();
    f.parent.querySelector<HTMLButtonElement>(".obe-initialization-prior-existing")!.click();
    f.primary.click(); await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Use this location")));
    f.primary.click();
    expect(f.parent.querySelector("h2")!.textContent).toBe(uiText("Confirm existing reading library"));
    expect(f.mounted.back()).toBe(true);
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!.hidden).toBe(false);
    expect(f.host.create).not.toHaveBeenCalled(); expect(f.host.associate).not.toHaveBeenCalled();
    expect(f.mounted.back()).toBe(true);
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!.hidden).toBe(true);
    expect(f.mounted.back()).toBe(false);
    expect(f.host.create).not.toHaveBeenCalled();
  });

  it("resumes a settings first-read panel at Prior and preserves its chosen location", async () => {
    const f = fixture({ initialStep: "prior", initialPath: "ChosenLocation" });
    expect(f.parent.querySelector("h2")!.textContent).toBe(uiText("Existing reading library or backup"));
    expect(f.host.inspect).not.toHaveBeenCalled();
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!.hidden).toBe(false);
    expect(f.mounted.back()).toBe(true);
    await vi.waitFor(() => expect(f.host.inspect).toHaveBeenCalledWith("ChosenLocation", expect.any(AbortSignal)));
    expect(f.locationLink.textContent).toContain("ChosenLocation");
  });

  it("consumes back while an association commit is dispatched and prevents a second write", async () => {
    const gate = deferred<Awaited<ReturnType<InitializationUiHost["associate"]>>>();
    const f = fixture({}, {
      inspect: vi.fn(async root => ({ kind: "existing" as const, root })),
      associate: vi.fn(() => gate.promise),
    });
    await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Associate an existing reading library")));
    f.primary.click(); f.mounted.element.querySelector<HTMLButtonElement>(".obe-initialization-prior-existing")!.click();
    f.primary.click(); await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Use this location")));
    f.primary.click(); f.primary.click();
    await vi.waitFor(() => expect(f.host.associate).toHaveBeenCalledOnce());
    expect(f.mounted.back()).toBe(true); expect(f.mounted.back()).toBe(true);
    expect(f.parent.querySelector("h2")!.textContent).toBe(uiText("Confirm existing reading library"));
    expect(f.host.associate).toHaveBeenCalledOnce(); expect(f.host.create).not.toHaveBeenCalled();
    gate.resolve({ associationCommitted: true, runtimeReady: false });
    await vi.waitFor(() => expect(f.parent.textContent).toContain("关联已保存"));
    expect(f.host.associate).toHaveBeenCalledOnce();
  });

  it("treats explicit association cancellation as neutral and retries the retained verified candidate", async () => {
    const root = "Books/Checked Library";
    const associate = vi.fn()
      .mockResolvedValueOnce({ associationCommitted: false, runtimeReady: false, cancelled: true })
      .mockResolvedValueOnce({ associationCommitted: true, runtimeReady: true });
    const f = fixture({}, {
      inspect: vi.fn(async path => ({ kind: "existing" as const, root: path, workspaceId: "checked-id" })), associate,
    });
    await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Associate an existing reading library")));
    f.primary.click();
    f.parent.querySelector<HTMLButtonElement>(".obe-initialization-prior-existing")!.click();
    f.change(root); f.primary.click();
    await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Use this location")));
    f.primary.click(); expect(f.primary.textContent).toBe(uiText("Associate an existing reading library"));
    f.primary.click();
    await vi.waitFor(() => expect(associate).toHaveBeenCalledOnce());
    expect(f.parent.querySelector(".obe-initialization-status")?.textContent)
      .toBe(uiText("Association cancelled. The checked reading library remains selected; no files were changed."));
    expect(f.primary.textContent).toBe(uiText("Associate an existing reading library"));
    expect(f.input.value).toBe(root); expect(f.host.create).not.toHaveBeenCalled();
    expect(vi.mocked(f.host.inspect).mock.calls.filter(([path]) => path === root)).toHaveLength(1);

    f.primary.click(); await vi.waitFor(() => expect(associate).toHaveBeenCalledTimes(2));
    expect(associate).toHaveBeenNthCalledWith(2, root, expect.any(Function), "checked-id");
    await vi.waitFor(() => expect(f.host.ready).toHaveBeenCalledOnce());
  });

  it.each(["changed", "unverified"] as const)("rechecks a Home candidate read-only after a %s result and requires fresh confirmation", async targetRecheck => {
    const root = "Books/QA", previous = { kind: "existing" as const, root, workspaceId: "previous-id", books: 2, removed: 0 };
    const inspect = vi.fn<InitializationUiHost["inspect"]>()
      .mockResolvedValueOnce({ kind: "empty", root }) // A partial host index cannot count as a verified replacement.
      .mockResolvedValueOnce({ ...previous, workspaceId: "replacement-id", books: 4, removed: 1 });
    const associate = vi.fn<InitializationUiHost["associate"]>()
      .mockResolvedValueOnce({ associationCommitted: false, runtimeReady: false, targetRecheck })
      .mockResolvedValueOnce({ associationCommitted: true, runtimeReady: true });
    const f = fixture({}, { discoverExistingWorkspaces: vi.fn(async () => ({ workspaces: [previous], uncertain: false })), inspect, associate });
    await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Use this reading library")));
    f.primary.click(); f.primary.click();
    const status = () => f.parent.querySelector(".obe-initialization-status")?.textContent;
    await vi.waitFor(() => expect(status()).toBe(targetRecheck === "changed"
      ? "Books/QA 中的阅读库已更换，当前关联未改变。请重新检查目标库。"
      : "暂时无法验证 Books/QA 中的目标阅读库。请重新检查后再继续。"));
    expect(f.primary.textContent).toBe(uiText("Recheck the reading library"));
    expect(associate).toHaveBeenCalledExactlyOnceWith(root, expect.any(Function), "previous-id");
    f.primary.click(); await waitUntilReady(f.primary);
    expect(status()).toBe("暂时无法验证 Books/QA 中的目标阅读库。请重新检查后再继续。");
    expect(f.primary.textContent).toBe(uiText("Recheck the reading library"));
    expect(associate).toHaveBeenCalledOnce();
    f.primary.click(); await waitUntilReady(f.primary);
    expect(status()).toBe(uiText("On shelf: {0}. Removed from shelf: {1}. Files will not move.", 3, 1));
    expect(inspect).toHaveBeenNthCalledWith(2, root, expect.any(AbortSignal), true);
    expect(inspect.mock.calls[0]![1]).not.toBe(inspect.mock.calls[1]![1]);
    expect(associate).toHaveBeenCalledOnce(); expect(f.host.create).not.toHaveBeenCalled();
    expect(f.host.ready).not.toHaveBeenCalled();
    f.primary.click();
    await vi.waitFor(() => expect(associate).toHaveBeenNthCalledWith(2, root, expect.any(Function), "replacement-id"));
    await vi.waitFor(() => expect(f.host.ready).toHaveBeenCalledOnce());
  });

  it("hands backup return focus and the settings resume draft to the host", async () => {
    const f = fixture(); await waitUntilReady(f.primary); f.priorLink.click();
    const restore = f.parent.querySelector<HTMLButtonElement>(".obe-initialization-prior-restore")!;
    restore.click();
    const call = vi.mocked(f.host.openBackup).mock.calls[0]!;
    expect(call[0]).toBe(restore); expect(call[1]).toEqual(expect.any(Function));
    expect(call[2]).toEqual({ initialStep: "prior", initialPath: "GlossTrail" });
    call[1]!();
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!.hidden).toBe(false);
    expect(document.activeElement).toBe(restore);
  });

  it("releases and rebuilds the Home choice layer around the host recovery panel", async () => {
    const handles: Array<{ content: HTMLElement; setTitle: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
    const openLayer = vi.fn((_title: string, _onBack: (nativeClosed?: boolean, restoreFocus?: boolean) => void) => {
      const content = document.createElement("div"); document.body.append(content);
      const handle = { content, setTitle: vi.fn(), close: vi.fn() };
      handles.push(handle); return handle;
    });
    const f = fixture({}, { openLayer }); await waitUntilReady(f.primary); f.priorLink.click();
    const restore = f.mounted.element.querySelector<HTMLButtonElement>(".obe-initialization-prior-restore")!;
    restore.click();
    expect(handles[0]!.close).toHaveBeenCalledOnce();
    expect(f.parent.contains(f.mounted.element)).toBe(true);
    const openBackup = vi.mocked(f.host.openBackup).mock.calls[0]!;
    expect(openBackup[0]).toBe(restore); expect(openBackup[1]).toEqual(expect.any(Function)); expect(openBackup[2]).toBeUndefined();
    openBackup[1]!();
    expect(openLayer).toHaveBeenCalledTimes(2);
    expect(handles[1]!.content.contains(f.mounted.element)).toBe(true);
  });

  it("uses the shared inline Home layer, visible title, and per-step native back behavior", async () => {
    const handles: Array<{ title: string; onBack: (nativeClosed?: boolean, restoreFocus?: boolean) => void; content: HTMLElement; setTitle: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
    const openLayer = vi.fn((title: string, onBack: (nativeClosed?: boolean, restoreFocus?: boolean) => void) => {
      const content = document.createElement("div"); document.body.append(content);
      const handle = { title, onBack, content, setTitle: vi.fn(), close: vi.fn() };
      handles.push(handle); return handle;
    });
    const f = fixture({}, { openLayer }); await waitUntilReady(f.primary);
    f.priorLink.click();
    expect(openLayer).toHaveBeenCalledOnce(); expect(handles[0]!.content.contains(f.mounted.element)).toBe(true);
    expect(handles[0]!.title).toBe(uiText("Existing reading library or backup"));
    f.mounted.element.querySelector<HTMLButtonElement>(".obe-initialization-prior-existing")!.click();
    expect(handles[0]!.setTitle).toHaveBeenLastCalledWith(uiText("Associate an existing reading library"));
    handles[0]!.onBack(false);
    expect(handles[0]!.setTitle).toHaveBeenLastCalledWith(uiText("Existing reading library or backup"));
    f.mounted.element.querySelector<HTMLButtonElement>(".obe-initialization-prior-existing")!.click();
    handles[0]!.onBack(true, true);
    expect(openLayer).toHaveBeenCalledTimes(2);
    expect(handles[1]!.setTitle).toHaveBeenLastCalledWith(uiText("Existing reading library or backup"));
    handles[1]!.onBack(false);
    expect(handles[1]!.close).toHaveBeenCalledOnce();
    expect(f.parent.contains(f.mounted.element)).toBe(true);
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!.hidden).toBe(true);
  });

  it("keeps the position step open for IME composition and consumes its return until composition ends", async () => {
    const f = fixture(); await waitUntilReady(f.primary); f.locationLink.click();
    f.input.dispatchEvent(new Event("compositionstart"));
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true });
    f.input.dispatchEvent(enter);
    expect(f.mounted.back()).toBe(true); expect(f.location.hidden).toBe(false);
    expect(f.host.inspect).toHaveBeenCalledOnce();
    f.input.dispatchEvent(new Event("compositionend"));
    expect(f.mounted.back()).toBe(true); expect(f.location.hidden).toBe(true);
  });

  it("does not navigate when the Home host refuses an expired layer owner", async () => {
    const openLayer = vi.fn(() => null);
    const f = fixture({}, { openLayer }); await waitUntilReady(f.primary); f.priorLink.click();
    expect(openLayer).toHaveBeenCalledOnce(); expect(f.parent.contains(f.mounted.element)).toBe(true);
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!.hidden).toBe(true);
    expect(f.mounted.back()).toBe(false);
  });

  it("returns directly home without reopening a native-closed layer when focus ownership is lost", async () => {
    const openLayer = vi.fn((_title: string, _onBack: (nativeClosed?: boolean, restoreFocus?: boolean) => void) => {
      const content = document.createElement("div"); document.body.append(content);
      return { content, setTitle: vi.fn(), close: vi.fn() };
    });
    const f = fixture({}, { openLayer }); await waitUntilReady(f.primary); f.priorLink.click();
    const onBack = openLayer.mock.calls[0]![1];
    onBack(true, false);
    expect(openLayer).toHaveBeenCalledOnce(); expect(f.parent.contains(f.mounted.element)).toBe(true);
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-prior-panel")!.hidden).toBe(true);
    expect(f.mounted.back()).toBe(false);
  });

  it.each([
    ["workspace-location-occupied", "This folder is not empty and is not a verified reading library. Choose another location; its files are unchanged."],
    ["workspace-setup-pending", "Check the original unfinished operation before using this location."],
  ])("shows read-only location check reason %s without implying emptiness", async (tag, message) => {
    const inspect = vi.fn().mockResolvedValueOnce({ kind: "empty" as const, root: "GlossTrail" })
      .mockRejectedValue(new Error(tag));
    const f = fixture({}, { inspect }); await waitUntilReady(f.primary); f.locationLink.click(); f.primary.click();
    await vi.waitFor(() => expect(f.parent.querySelector(".obe-initialization-status")!.textContent).toBe(uiText(message)));
    expect(f.host.create).not.toHaveBeenCalled(); expect(f.host.associate).not.toHaveBeenCalled();
    expect(f.parent.querySelector<HTMLElement>(".obe-initialization-sample")!.hidden).toBe(true);
  });

  it("keeps only the sample process Return to Library control while automatic sample navigation is pending", async () => {
    const sampleHost = {
      isCurrent: vi.fn(() => true),
      add: vi.fn(async () => ({ ok: true as const, operationId: "sample", value: { kind: "ready" as const, bookId: "reader-id", existing: false } })),
      chooseExisting: vi.fn(async () => ({ ok: true as const, operationId: "sample", value: { kind: "ready" as const, bookId: "reader-id", existing: true } })),
      open: vi.fn(async () => false), enterLibrary: vi.fn(async () => undefined), refreshLibrary: vi.fn(async () => undefined), openBackup: vi.fn(),
    };
    const f = fixture({}, { sampleHost: () => sampleHost }); await waitUntilReady(f.primary); f.primary.click();
    await vi.waitFor(() => expect(sampleHost.open).toHaveBeenCalledOnce());
    expect(f.parent.querySelectorAll(".obe-initialization-enter-library:not([hidden])")).toHaveLength(0);
    const visible = Array.from(f.parent.querySelectorAll<HTMLButtonElement>(".obe-initialization-sample-process button")).filter(button => !button.hidden);
    expect(visible.some(button => button.textContent === uiText("Return to the library"))).toBe(true);
    expect(f.parent.querySelectorAll(".obe-initialization-enter-library:not([hidden])")).toHaveLength(0);
  });

  it("keeps a dispatched association owned when its native layer closes", async () => {
    const library = { kind: "existing" as const, root: "Books/Selected", workspaceId: "selected-id", books: 2 };
    const accepted = deferred<{ associationCommitted: true; runtimeReady: true }>();
    const associate = vi.fn<InitializationUiHost["associate"]>(() => accepted.promise);
    const ready = vi.fn<InitializationUiHost["ready"]>().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const openLayer = vi.fn((_title: string, _onBack: (nativeClosed?: boolean, restoreFocus?: boolean) => void) => {
      const content = document.createElement("div"); document.body.append(content);
      return { content, setTitle: vi.fn(), close: vi.fn() };
    });
    const f = fixture({}, { discoverExistingWorkspaces: vi.fn(async () => ({ workspaces: [library], uncertain: false })), associate, ready, openLayer });
    try {
      await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Use this reading library")));
      f.primary.click(); f.primary.click();
      expect(associate).toHaveBeenCalledExactlyOnceWith(library.root, expect.any(Function), library.workspaceId);
      const isCurrent = associate.mock.calls[0]![1];
      openLayer.mock.calls[0]![1](true, false);
      expect(f.parent.contains(f.mounted.element)).toBe(true);
      expect(isCurrent()).toBe(true);
      accepted.resolve({ associationCommitted: true, runtimeReady: true });
      const enter = f.mounted.element.querySelector<HTMLButtonElement>(".obe-initialization-enter-library")!;
      await vi.waitFor(() => expect(f.mounted.element.querySelector("[role=status]")?.textContent).toBe(
        uiText("The reading library is ready, but the library view did not open. You can retry entering it."),
      ));
      expect(ready).toHaveBeenCalledExactlyOnceWith(true);
      expect(f.primary.hidden).toBe(true);
      expect(enter.hidden).toBe(false);
      enter.click();
      await vi.waitFor(() => expect(enter.hidden).toBe(true));
      expect(ready.mock.calls).toEqual([[true], []]);
      expect(associate).toHaveBeenCalledOnce(); expect(f.host.create).not.toHaveBeenCalled();
      expect(openLayer).toHaveBeenCalledOnce();
    } finally { f.mounted.dispose(); }
  });

  it("keeps multiple discovered libraries read-only until the user confirms the exact choice", async () => {
    const libraries = [
      { kind: "existing" as const, root: "Books/Old", workspaceId: "old-id", books: 8, removed: 2 },
      { kind: "existing" as const, root: "Books/Second", workspaceId: "second-id", books: 4, removed: 1 },
    ];
    const discoverExistingWorkspaces = vi.fn(async () => ({ workspaces: libraries, uncertain: false }));
    const f = fixture({}, { discoverExistingWorkspaces });
    try {
      const choices = () => Array.from(f.mounted.element.querySelectorAll<HTMLButtonElement>(".obe-initialization-workspace-choice"));
      await vi.waitFor(() => expect(choices().map(button => button.textContent)).toEqual(libraries.map(v => v.root)));
      expect(f.primary.hidden).toBe(true);
      expect(f.host.inspect).not.toHaveBeenCalled(); expect(f.host.discoverImportableBooks).not.toHaveBeenCalled();
      choices()[1]!.click();
      expect(f.mounted.element.querySelector("[role=status]")?.textContent)
        .toBe(uiText("On shelf: {0}. Removed from shelf: {1}. Files will not move.", 3, 1));
      expect(f.host.associate).not.toHaveBeenCalled();
      f.primary.click();
      await vi.waitFor(() => expect(f.host.associate).toHaveBeenCalledExactlyOnceWith("Books/Second", expect.any(Function), "second-id"));
      expect(f.host.create).not.toHaveBeenCalled();
    } finally { f.mounted.dispose(); }
  });

  it("keeps switch-library label and summary native through mode and focus changes", () => {
    const f = fixture({ switchLibrary: true });
    try {
      const root = f.mounted.element, choice = root.querySelector<HTMLElement>(".obe-initialization-switch-choices")!;
      const [existing, create] = Array.from(choice.querySelectorAll("button"));
      const label = f.input.closest("label")!;
      expect(root.firstElementChild?.tagName).toBe("H2");
      expect(f.location.firstElementChild).toBe(f.locationSummary);
      expect(f.locationSummary.tagName).toBe("SUMMARY");
      expect(Array.from(label.children).map(child => child.tagName)).toEqual(["SPAN", "INPUT"]);
      expect(root.querySelector(":scope > span")).toBeNull();
      const status = root.querySelector<HTMLElement>('[role="status"]')!;
      expect(f.input.getAttribute("aria-describedby")).toBe(status.id);
      f.mounted.focus(); expect(document.activeElement).toBe(existing);
      create.click(); expect(document.activeElement).toBe(f.input);
      f.change("Books/New Draft");
      expect(f.mounted.back()).toBe(true); expect(document.activeElement).toBe(create);
      existing.click(); expect(f.input.value).toBe("");
      expect(f.mounted.back()).toBe(true); create.click();
      expect(f.input.value).toBe("Books/New Draft");
      expect(f.host.create).not.toHaveBeenCalled(); expect(f.host.associate).not.toHaveBeenCalled();
    } finally { f.mounted.dispose(); }
  });

  it("opens only remaining steps when explicit recheck finds a blocked saved association", async () => {
    const library = { kind: "existing" as const, root: "Books/Existing", workspaceId: "existing-id", books: 0 };
    const discoverExistingWorkspaces = vi.fn(async () => ({ workspaces: [library], uncertain: false }));
    const recheckWorkspaceBinding = vi.fn<NonNullable<InitializationUiHost["recheckWorkspaceBinding"]>>().mockResolvedValue("blocked");
    const f = fixture({ settingsSetup: true }, { discoverExistingWorkspaces, recheckWorkspaceBinding });
    try {
      await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Use this reading library")));
      const retry = f.mounted.element.querySelector<HTMLButtonElement>(".obe-initialization-workspace-retry")!;
      const enter = f.mounted.element.querySelector<HTMLButtonElement>(".obe-initialization-enter-library")!;
      expect(retry.hidden).toBe(false);
      retry.click();
      await vi.waitFor(() => expect(enter.hidden).toBe(false));
      expect(recheckWorkspaceBinding).toHaveBeenCalledExactlyOnceWith(expect.any(Function), [library]);
      expect(discoverExistingWorkspaces).toHaveBeenCalledOnce();
      expect(f.primary.hidden).toBe(true);
      expect(enter.textContent).toBe(uiText("View remaining steps"));
      enter.click();
      await vi.waitFor(() => expect(enter.hidden).toBe(true));
      expect(f.host.showRemaining).toHaveBeenCalledExactlyOnceWith();
      expect(f.host.ready).not.toHaveBeenCalled();
      expect(f.host.associate).not.toHaveBeenCalled(); expect(f.host.create).not.toHaveBeenCalled();
    } finally { f.mounted.dispose(); }
  });

  it("releases first-read existing-library priority only after a confirmed empty discovery", async () => {
    const discovered = deferred<{ workspaces: []; uncertain: false }>();
    const f = fixture({}, { discoverExistingWorkspaces: vi.fn(() => discovered.promise) });
    const root = f.mounted.element, status = root.querySelector<HTMLElement>("[role=status]")!;
    try {
      expect(root.children[1]).toBe(status);
      expect(f.input.getAttribute("aria-describedby")).toBe(status.id);
      expect(f.host.discoverImportableBooks).not.toHaveBeenCalled();
      discovered.resolve({ workspaces: [], uncertain: false });
      await vi.waitFor(() => expect(f.primary.textContent).toBe(uiText("Start reading the sample")));
      expect(f.host.discoverImportableBooks).toHaveBeenCalledExactlyOnceWith("GlossTrail", expect.any(AbortSignal));
      expect(f.host.create).not.toHaveBeenCalled(); expect(f.host.associate).not.toHaveBeenCalled();
    } finally { f.mounted.dispose(); }
  });

  it("retires a pending maintenance lookup without publishing its old candidate", async () => {
    const held = deferred<{ kind: "existing"; root: string; workspaceId: string }>();
    const inspect = vi.fn((_root: string, _signal: AbortSignal) => held.promise);
    const f = fixture({ switchLibrary: true }, { inspect });
    const existing = f.mounted.element.querySelector<HTMLButtonElement>(".obe-initialization-switch-choices > button")!;
    existing.click(); f.change("Books/Original"); f.primary.click();
    expect(inspect).toHaveBeenCalledExactlyOnceWith("Books/Original", expect.any(AbortSignal));
    const signal = inspect.mock.calls[0][1], primaryText = f.primary.textContent;
    const status = f.mounted.element.querySelector<HTMLElement>("[role=status]")!, statusText = status.textContent;
    f.mounted.dispose();
    expect(signal.aborted).toBe(true);
    held.resolve({ kind: "existing", root: "Books/Original", workspaceId: "known-library" });
    await held.promise;
    expect(f.primary.textContent).toBe(primaryText);
    expect(status.textContent).toBe(statusText);
    expect(f.mounted.element.isConnected).toBe(false);
    expect(f.host.associate).not.toHaveBeenCalled(); expect(f.host.create).not.toHaveBeenCalled();
  });

  it("returns to Home without refocus when the native layer loses ownership during inspection", async () => {
    const lookup = deferred<{ kind: "empty"; root: string }>();
    const inspect = vi.fn<InitializationUiHost["inspect"]>()
      .mockResolvedValueOnce({ kind: "empty", root: "GlossTrail" }).mockImplementationOnce(() => lookup.promise);
    const openLayer = vi.fn((_title: string, _onBack: (nativeClosed?: boolean, restoreFocus?: boolean) => void) => {
      const content = document.createElement("div"); document.body.append(content);
      return { content, setTitle: vi.fn(), close: vi.fn() };
    });
    const f = fixture({}, { inspect, openLayer });
    try {
      await waitUntilReady(f.primary);
      f.locationLink.click(); f.change("Books/Pending"); f.primary.click();
      expect(inspect).toHaveBeenCalledTimes(2);
      const signal = inspect.mock.calls[1]![1];
      const anotherOwner = document.createElement("button"); document.body.append(anotherOwner); anotherOwner.focus();
      openLayer.mock.calls[0]![1](true, false);
      expect(signal.aborted).toBe(true);
      expect(document.activeElement).toBe(anotherOwner);
      expect(f.parent.contains(f.mounted.element)).toBe(true);
      expect(f.location.hidden).toBe(true);
      lookup.resolve({ kind: "empty", root: "Books/Pending" });
      await lookup.promise;
      expect(document.activeElement).toBe(anotherOwner);
      expect(openLayer).toHaveBeenCalledOnce();
      expect(f.host.create).not.toHaveBeenCalled(); expect(f.host.associate).not.toHaveBeenCalled();
    } finally { f.mounted.dispose(); }
  });
});

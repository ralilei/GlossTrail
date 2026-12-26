import { describe, expect, it } from "vitest";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import { createG4RuntimeFixture, G4_FIXTURE_VARIANTS, g4FixtureContext, g4FixturePorts } from "./helpers/g4-runtime-fixtures";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
function freshVault(fixture: Awaited<ReturnType<typeof createG4RuntimeFixture>>) {
  const vault = new G3MemoryVault();
  for (const { path, bytes } of fixture.files) {
    vault.files.set(path, Uint8Array.from(bytes));
    let parent = path.slice(0, path.lastIndexOf("/"));
    while (parent) { vault.dirs.add(parent); parent = parent.includes("/") ? parent.slice(0, parent.lastIndexOf("/")) : ""; }
  }
  return vault;
}

describe("G4 disposable runtime fixtures", () => {
  it.each(G4_FIXTURE_VARIANTS)("builds %s and verifies its explicit-reconcile result from active bytes in a new instance", async (variant) => {
    const fixture = await createG4RuntimeFixture(variant);
    expect(fixture.files.every((file) => file.path.startsWith(`${V3_ROOT}/`))).toBe(true);
    expect(validateBookDocumentV3(fixture.book).ok).toBe(true);
    const snapshot = new Map(fixture.files.map((file) => [file.path, Uint8Array.from(file.bytes)]));
    const vault = freshVault(fixture);
    const ports = g4FixturePorts(vault);
    const context = g4FixtureContext(fixture.bookId);
    expect((await ports.service.initialize(g4FixtureContext())).ok).toBe(true);
    const before = await ports.store.readBook(fixture.bookId, context);
    expect(before).toMatchObject({ ok: true, value: fixture.book });
    const books = await ports.service.listBooks(g4FixtureContext());
    expect(books.ok && books.value.map((book) => book.bookId)).toEqual(expect.arrayContaining([fixture.bookId, fixture.otherBookId]));
    for (const [path, raw] of snapshot) expect(Array.from(vault.files.get(path)!)).toEqual(Array.from(raw));
    const initial = await ports.notes.load(fixture.bookId, context);
    expect(initial.ok).toBe(true);
    if (!initial.ok) throw new Error(JSON.stringify(initial));
    const target = initial.value.units.filter((unit) => unit.annotationId === fixture.annotationId);
    expect(target).toHaveLength(variant === "pending-create-missing" || variant === "pending-delete-absent" ? 0 : 1);
    if (variant.startsWith("pending-create")) {
      expect(fixture.failureCode).toBe("partial");
      expect(fixture.book.annotations.find((item) => item.annotationId === fixture.annotationId)?.projectionState).toBe("pending");
    } else if (variant.startsWith("pending-delete")) {
      expect(fixture.failureCode).toBe("partial");
      expect(fixture.book.tombstones?.find((item) => item.annotationId === fixture.annotationId)?.status).toBe("pending");
    }
    // Merely querying/opening a fixture must not perform U7's explicit Confirm operation.
    await ports.service.queryBook!(fixture.bookId, context);
    for (const [path, raw] of snapshot) expect(Array.from(vault.files.get(path)!)).toEqual(Array.from(raw));
    const reconciliation = await ports.service.reconcile(fixture.bookId, context);
    expect(reconciliation.ok).toBe(true);
    const repaired = await ports.store.readBook(fixture.bookId, context);
    expect(repaired.ok).toBe(true);
    if (!repaired.ok) throw new Error(JSON.stringify(repaired));
    const checked = validateBookDocumentV3(repaired.value);
    expect(checked.ok).toBe(true);
    if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
    const repairedBook = checked.value;
    const aggregate = await ports.notes.load(fixture.bookId, context);
    expect(aggregate.ok).toBe(true);
    if (!aggregate.ok) throw new Error(JSON.stringify(aggregate));
    if (variant.startsWith("pending-delete")) {
      expect(repairedBook.annotations.some((item) => item.annotationId === fixture.annotationId)).toBe(false);
      expect(repairedBook.tombstones?.find((item) => item.annotationId === fixture.annotationId)?.status).toBe("finalized");
      expect(aggregate.value.units.some((unit) => unit.annotationId === fixture.annotationId)).toBe(false);
    } else if (variant === "pending-create-missing") {
      expect(reconciliation).toMatchObject({ ok: true, value: { diagnostics: expect.arrayContaining([
        { kind: "pending-missing-projection", annotationId: fixture.annotationId },
      ]) } });
      expect(repairedBook.annotations.find((item) => item.annotationId === fixture.annotationId)?.projectionState).toBe("pending");
      expect(aggregate.value.units.some((unit) => unit.annotationId === fixture.annotationId)).toBe(false);
      for (const [path, raw] of snapshot) expect(Array.from(vault.files.get(path)!)).toEqual(Array.from(raw));
    } else {
      expect(repairedBook.annotations.find((item) => item.annotationId === fixture.annotationId)?.projectionState).toBe("consistent");
      expect(aggregate.value.units.filter((unit) => unit.annotationId === fixture.annotationId)).toHaveLength(1);
    }
    expect(text(vault.files.get(fixture.notePath)!)).toContain(fixture.freeArea);
    for (const [path, raw] of snapshot) {
      if (path.includes(`/workspace/books/${fixture.bookId}.json`) || path === fixture.notePath) continue;
      expect(Array.from(vault.files.get(path)!)).toEqual(Array.from(raw));
    }
    // The immutable exported baseline can be reused without reading the repaired instance's memory.
    const reset = g4FixturePorts(freshVault(fixture));
    expect((await reset.service.initialize(g4FixtureContext())).ok).toBe(true);
    expect(await reset.store.readBook(fixture.bookId, context)).toMatchObject({ ok: true, value: fixture.book });
  });

  it.each([0, 1, 10001, 2.5])("rejects invalid source size %s before generating data", async (size) => {
    await expect(createG4RuntimeFixture("normal", size)).rejects.toThrow("invalid G4 fixture");
  });
});

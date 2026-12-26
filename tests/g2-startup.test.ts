import { describe, expect, it, vi } from "vitest";
import { startG2AfterLayoutReady } from "../src/data/g2-startup";

describe("G2 enabled startup readiness", () => {
  it("does not initialize before layout ready, and resolves only after initialization completes", async () => {
    let ready!: () => void;
    let finish!: () => void;
    const initialize = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const startup = startG2AfterLayoutReady({ onLayoutReady: (callback) => { ready = callback; } }, initialize);
    expect(initialize).not.toHaveBeenCalled();
    let settled = false;
    void startup.then(() => { settled = true; });
    ready();
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    finish();
    await startup;
    expect(settled).toBe(true);
  });

  it("honors an already-ready SDK host without turning initialization-started into data-ready", async () => {
    let finish!: () => void;
    const initialize = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const workspace = { layoutReady: true, onLayoutReady(callback: () => void) { if (this.layoutReady) callback(); } };
    const startup = startG2AfterLayoutReady(workspace, initialize);
    let settled = false;
    void startup.then(() => { settled = true; });
    expect(initialize).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(settled).toBe(false);
    finish(); await startup;
    expect(settled).toBe(true);
  });

  it("preserves startup rejection after layout rather than publishing false readiness", async () => {
    let ready!: () => void;
    const failure = new Error("initialize failed");
    const initialize = vi.fn(async () => { throw failure; });
    const startup = startG2AfterLayoutReady({ onLayoutReady: (callback) => { ready = callback; } }, initialize);
    const rejected = expect(startup).rejects.toBe(failure);
    expect(initialize).not.toHaveBeenCalled();
    ready(); await rejected;
    expect(initialize).toHaveBeenCalledOnce();
  });
});

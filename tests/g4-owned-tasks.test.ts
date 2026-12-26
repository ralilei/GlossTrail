import { describe, expect, it } from "vitest";
import { observeG4OwnedTasks } from "./helpers/g4-owned-tasks";

function clock() {
  let next = 0;
  const callbacks = new Map<number, { callback: (...args: any[]) => void; args: any[]; interval: boolean }>();
  const host: any = {
    setTimeout(callback: any, _delay: number, ...args: any[]) { callbacks.set(++next, { callback, args, interval: false }); return next; },
    clearTimeout(id: number) { callbacks.delete(id); },
    setInterval(callback: any, _delay: number, ...args: any[]) { callbacks.set(++next, { callback, args, interval: true }); return next; },
    clearInterval(id: number) { callbacks.delete(id); },
    requestAnimationFrame(callback: any) { callbacks.set(++next, { callback, args: [16], interval: false }); return next; },
    cancelAnimationFrame(id: number) { callbacks.delete(id); },
  };
  const fire = (id: number) => {
    const job = callbacks.get(id)!;
    if (!job.interval) callbacks.delete(id);
    job.callback.apply(host, job.args);
  };
  return { host, callbacks, fire };
}

describe("G4 scoped task observation", () => {
  it("preserves timer arguments and descendants and settles only after the last actual callback", async () => {
    const f = clock(), observed = observeG4OwnedTasks(f.host), received: unknown[] = [];
    await observed.during("synthetic-library", async () => {
      f.host.setTimeout(function (this: any, value: string) {
        received.push(value, this === f.host);
        f.host.requestAnimationFrame((at: number) => received.push(at));
      }, 120, "argument");
    });
    expect(observed.snapshot()).toMatchObject([{ owner: "synthetic-library", kind: "timeout", delayMs: 120 }]);
    let settled = false; const waiting = observed.waitForIdle().then(() => { settled = true; });
    f.fire(observed.snapshot()[0].id); await Promise.resolve();
    expect(settled).toBe(false); expect(observed.snapshot()).toMatchObject([{ owner: "synthetic-library", kind: "frame" }]);
    f.fire(observed.snapshot()[0].id); await waiting;
    expect(received).toEqual(["argument", true, 16]); expect(f.callbacks.size).toBe(0);
    observed.restore();
  });

  it("does not resolve idle during a cancellation followed by synchronous rescheduling", async () => {
    const f = clock(), observed = observeG4OwnedTasks(f.host);
    let other = 0;
    await observed.during("synthetic-reader", async () => {
      f.host.setTimeout(() => { f.host.clearTimeout(other); f.host.setTimeout(() => undefined, 50); }, 20);
      other = f.host.setTimeout(() => undefined, 100);
    });
    let settled = false; const waiting = observed.waitForIdle().then(() => { settled = true; });
    f.fire(observed.snapshot()[0].id); await Promise.resolve();
    expect(settled).toBe(false); expect(observed.snapshot()).toMatchObject([{ delayMs: 50 }]);
    f.fire(observed.snapshot()[0].id); await waiting;
    expect(settled).toBe(true); expect(observed.snapshot()).toEqual([]); observed.restore();
  });

  it("observes cancellation and the shared timer namespace without storing callbacks or owners", async () => {
    const f = clock(), observed = observeG4OwnedTasks(f.host);
    await observed.during("synthetic-reader", async () => { f.host.setInterval(() => undefined, 200); });
    const record = observed.snapshot()[0];
    expect(Object.keys(record).sort()).toEqual(["delayMs", "id", "kind", "owner"]);
    const waiting = observed.waitForIdle(); f.host.clearTimeout(record.id); await waiting;
    expect(observed.snapshot()).toEqual([]); expect(f.callbacks.size).toBe(0); observed.restore();
  });

  it("leaves unobserved tasks and pending product callbacks intact when the observer is restored", async () => {
    const f = clock(), original = f.host.setTimeout, observed = observeG4OwnedTasks(f.host);
    f.host.setTimeout(() => undefined, 25);
    await observed.during("synthetic-library", async () => { f.host.setTimeout(() => undefined, 650); });
    expect(observed.snapshot()).toHaveLength(1);
    observed.restore(); expect(f.host.setTimeout).toBe(original); expect(f.callbacks.size).toBe(2);
    f.fire(observed.snapshot()[0].id); expect(observed.snapshot()).toEqual([]);
    expect(f.callbacks.size).toBe(1);
  });

  it("waits for the precise live background interval and observes its cancellation on unload", async () => {
    const f = clock(), observed = observeG4OwnedTasks(f.host);
    try {
      const interval = await observed.during("plugin", async () => f.host.setInterval(() => undefined, 5000));
      const steady = observed.snapshot();
      expect(steady).toEqual([{ id: interval, owner: "plugin", kind: "interval", delayMs: 5000 }]);
      await observed.waitForIdle(steady);
      f.host.clearInterval(interval);
      await observed.waitForIdle();
      expect(observed.snapshot()).toEqual([]);
    } finally {
      observed.restore();
    }
  });

  it.each(["extra timer", "replaced interval"] as const)("refuses a %s during steady state", async kind => {
    const f = clock(), observed = observeG4OwnedTasks(f.host);
    try {
      const original = await observed.during("plugin", async () => f.host.setInterval(() => undefined, 5000));
      const steady = observed.snapshot();
      if (kind === "replaced interval") f.host.clearInterval(original);
      const unexpected = await observed.during("plugin", async () => f.host.setInterval(() => undefined, 5000));
      const refused = expect(observed.waitForIdle(steady)).rejects.toThrow(/did not settle within the tool watchdog/);
      const watchdog = [...f.callbacks].filter(([, timer]) => !timer.interval).map(([id]) => id);
      expect(watchdog).toHaveLength(1);
      f.fire(watchdog[0]);
      await refused;
      expect(observed.snapshot().some(task => task.id === unexpected)).toBe(true);
    } finally {
      observed.restore();
    }
  });
});

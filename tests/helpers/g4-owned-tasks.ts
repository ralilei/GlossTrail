type TaskKind = "timeout" | "interval" | "frame";
type Task = { owner: string; kind: TaskKind; id: number; delayMs: number; statisticsHost?: true };

/** Observe tasks scheduled within isolated UI actions without retaining callback/owner objects in the registry. */
export function observeG4OwnedTasks(host: any) {
  const names = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] as const;
  const original = Object.fromEntries(names.map((name) => [name, host[name]]));
  const tasks = new Map<string, Task>(), idle = new Set<() => void>();
  let owner: string | null = null, activeCallbacks = 0;
  const key = (kind: TaskKind, id: number) => `${kind}:${id}`;
  const isIdle = (allowed: readonly Task[]) => activeCallbacks === 0 && tasks.size === allowed.length
    && allowed.every(task => {
      const observed = tasks.get(key(task.kind, task.id));
      return observed?.owner === task.owner && observed.delayMs === task.delayMs
        && observed.statisticsHost === task.statisticsHost;
    });
  const notify = () => { for (const listener of [...idle]) listener(); };
  const within = <T>(label: string, action: () => T): T => {
    const previous = owner; owner = label;
    try { return action(); } finally { owner = previous; }
  };
  const schedule = (name: "setTimeout" | "setInterval" | "requestAnimationFrame", kind: TaskKind) =>
    function (this: any, callback: any, delay?: number, ...args: any[]) {
      if (owner === null || typeof callback !== "function") return original[name].call(host, callback, delay, ...args);
      const label = owner;
      let id: number;
      const invoke = function (this: any, ...received: any[]) {
        activeCallbacks++;
        if (kind !== "interval") tasks.delete(key(kind, id));
        try { return within(label, () => callback.apply(this, received)); }
        finally { activeCallbacks--; notify(); }
      };
      id = kind === "frame" ? original[name].call(host, invoke) : original[name].call(host, invoke, delay, ...args);
      const stack = kind === "interval" ? new Error().stack ?? "" : "";
      const statisticsHost = stack.includes("at createLocalReadingStatsHost") && stack.includes("._getV3LocalReadingStats");
      tasks.set(key(kind, id), { ...(statisticsHost ? { statisticsHost: true as const } : {}), owner: label, kind, id, delayMs: kind === "frame" ? 0 : Math.max(0, Number(delay) || 0) });
      return id;
    };
  host.setTimeout = schedule("setTimeout", "timeout");
  host.setInterval = schedule("setInterval", "interval");
  host.requestAnimationFrame = schedule("requestAnimationFrame", "frame");
  for (const name of ["clearTimeout", "clearInterval"] as const) host[name] = (id: number) => {
    tasks.delete(key("timeout", id)); tasks.delete(key("interval", id));
    const result = original[name].call(host, id); notify(); return result;
  };
  host.cancelAnimationFrame = (id: number) => {
    tasks.delete(key("frame", id)); const result = original.cancelAnimationFrame.call(host, id); notify(); return result;
  };
  return {
    async during<T>(label: string, action: () => Promise<T>): Promise<T> {
      const previous = owner; owner = label;
      try { return await action(); } finally { owner = previous; }
    },
    snapshot: () => [...tasks.values()].map((task) => ({ ...task })),
    waitForIdle: (allowed: readonly Task[] = []) => isIdle(allowed) ? Promise.resolve() : new Promise<void>((resolve, reject) => {
      // Hang detection only: completion is driven by observed cancellation/callback events, not a guessed sleep/heap budget.
      const guard = original.setTimeout.call(host, () => { idle.delete(finish); reject(new Error("G4 observed tasks did not settle within the tool watchdog: " + JSON.stringify({ tasks: [...tasks.values()], activeCallbacks, allowed }))); }, 10000);
      const finish = () => { if (isIdle(allowed)) { idle.delete(finish); original.clearTimeout.call(host, guard); resolve(); } };
      idle.add(finish); finish();
    }),
    restore() { for (const name of names) host[name] = original[name]; },
  };
}

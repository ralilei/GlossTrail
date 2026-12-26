import type { App, EventRef } from "obsidian";
import { createSharedReadingStats, type SharedReadingStatsView } from "./data/shared-reading-stats";
import { createWebLocksReadingStatsOwnership, type LocalReadingStatsApiVersionGuard } from "./data/obsidian-local-reading-stats";
import { obsidianSharedStatsPorts } from "./data/obsidian-shared-reading-stats";
import type { LocalReadingStatsHost } from "./local-reading-stats-host";
import type { SharedReadingStatsUiPort, SharedReadingStatsUiResult, SharedReadingStatsUiView } from "./shared-reading-stats-ui-port";

export function sharedReadingStatsHost(
  app: App,
  host: LocalReadingStatsHost,
  workspaceId: string,
  root: string,
  view: Window,
  current: () => boolean,
  api: LocalReadingStatsApiVersionGuard,
): { ui: SharedReadingStatsUiPort; dispose(): Promise<void> } {
  let live = true;
  let ready = false;
  let retryOutgoing = false;
  let localVersion = "";
  let send = false;
  let receive = false;
  let running = false;
  let timer: number | undefined;
  const refs: EventRef[] = [];
  const listeners = new Set<(s: SharedReadingStatsUiView) => void>();

  const active = () => live && current();
  const recording = () => active() && host.stats.recordingEnabledForSync;
  const ports = obsidianSharedStatsPorts(
    app,
    workspaceId,
    root,
    active,
    api,
    recording,
  );
  const lock = createWebLocksReadingStatsOwnership(
    view.navigator.locks,
    workspaceId,
    true,
  );
  const core = createSharedReadingStats({
    ...ports,
    workspaceKey: workspaceId,
    ownership: {
      acquire: () =>
        active() && host.stats.confirmedForSharing()
          ? lock.acquire()
          : Promise.resolve(null),
    },
    readLocal: () => active() ? host.stats.confirmedForSharing() : null,
  });

  const present = (s: SharedReadingStatsView): SharedReadingStatsUiView => {
    const membership: SharedReadingStatsUiView["membership"] =
      s.status === "paused"
        ? "paused"
        : s.status === "active"
          ? "active"
          : s.status === "local"
            ? "none"
            : "unknown";
    const unsaved = s.unsaved || (membership === "active" && retryOutgoing);
    const status: SharedReadingStatsUiView["status"] =
      s.status === "loading" || s.status === "unavailable"
        ? s.status
        : s.error
          ? "issue"
          : s.cached ||
              unsaved ||
              (membership === "active" && s.participantCount < 2)
            ? "partial"
            : "ready";

    return {
      membership,
      status,
      today: s.today,
      data: s.data && s.participantCount ? s.data : null,
      groupId: s.control?.groupId,
      participantCount: s.participantCount,
      canEditGoal: !!s.goalEdit,
      goalEdit: s.goalEdit ?? undefined,
      unsaved,
      syncNotice: unsaved
        ? "pending-send"
        : s.error
          ? "conflict"
          : status === "partial"
            ? "remote-pending"
            : undefined,
    };
  };

  const result = (ok: boolean): SharedReadingStatsUiResult => ({
    status: !active() ? "stale-owner" : ok ? "saved" : "failed",
    view: present(core.snapshot()),
  });

  const notifyListeners = () => {
    for (const listener of listeners) {
      try { listener(present(core.snapshot())); }
      catch (error) { console.warn("Statistics exchange subscriber failed", error); }
    }
  };

  const checkpoint = async (): Promise<boolean> => {
    const ok = await core.checkpoint();
    const pending = !ok;
    if (retryOutgoing !== pending && active()) {
      retryOutgoing = pending;
      notifyListeners();
    }
    return ok;
  };

  const schedule = (outgoing: boolean) => {
    if (
      !recording() ||
      !ready ||
      core.snapshot().status !== "active"
    ) {
      return;
    }

    send = send || outgoing;
    receive = true;
    if (running || timer !== undefined) return;

    timer = view.setTimeout(() => {
      timer = undefined;
      if (!recording()) {
        send = false;
        receive = false;
        return;
      }
      const write = send;
      send = false;
      receive = false;
      running = true;
      const task = write || retryOutgoing ? checkpoint() : core.refresh();
      void task.finally(() => {
        running = false;
        if (receive) schedule(send);
      });
    }, 180);
  };

  const refreshCore = async (): Promise<boolean> => {
    const refreshed = await core.refresh();
    if (!refreshed.writable) return !refreshed.error;
    if (refreshed.status === "active" || refreshed.unsaved) {
      if (!(await core.retryPending())) return false;
    }
    return (await checkpoint()) && !core.snapshot().error;
  };

  async function action(run: () => Promise<boolean>): Promise<SharedReadingStatsUiResult> {
    await startup;
    if (!active()) return result(false);
    return result(await run());
  }

  function subscribe(listener: (view: SharedReadingStatsUiView) => void): () => void {
    listeners.add(listener);
    const off = core.subscribe(state => listener(present(state)));
    return () => { listeners.delete(listener); off(); };
  }

  const unsubscribe = host.subscribe((s) => {
    if (!ready || !active()) return;
    if (!recording()) {
      localVersion = "";
      return;
    }
    if (core.snapshot().status !== "active") return;

    const confirmed = host.stats.confirmedForSharing();
    if (!confirmed) return;
    const token = `${confirmed.deviceScope}:${confirmed.epoch}:${confirmed.revision}:${s.today}`;
    if (token !== localVersion) {
      localVersion = token;
      schedule(true);
    }
  });

  const onVaultPath = (path: string) => {
    if (path === ports.root || path.startsWith(`${ports.root}/`)) schedule(false);
  };

  const onFile = (file: { path: string }) => onVaultPath(file.path);
  refs.push(app.vault.on("create", onFile), app.vault.on("modify", onFile), app.vault.on("delete", onFile));
  refs.push(app.vault.on("rename", (file, oldPath) => {
    onVaultPath(oldPath);
    onVaultPath(file.path);
  }));

  const onVisibilityChange = () => {
    if (view.document.visibilityState === "visible") schedule(true);
  };
  view.document.addEventListener("visibilitychange", onVisibilityChange);

  const startup = host.ready.then(async () => {
    if (!active()) return;
    const s = await core.initialize();
    ready = true;
    if (recording() && s.writable && s.unsaved) await core.retryPending();
    schedule(true);
  });

  const refresh = () => action(refreshCore);

  const setSyncEnabled = (enabled: boolean) =>
    action(() => {
      if (!recording()) return Promise.resolve(false);
      if (enabled) return core.enableSync();

      const s = core.snapshot();
      if (!s.control || s.status !== "active") return Promise.resolve(s.status === "local" || s.status === "paused");
      return core.setPaused(true, {
        groupId: s.control.groupId,
        membership: s.status,
      });
    });

  const saveGoal = async (
    minutes: Parameters<SharedReadingStatsUiPort["saveGoal"]>[0],
    revision: Parameters<SharedReadingStatsUiPort["saveGoal"]>[1],
    edit: Parameters<SharedReadingStatsUiPort["saveGoal"]>[2],
  ): Promise<SharedReadingStatsUiResult> => {
    await startup;
    const s = core.snapshot();
    if (!active() || !edit) return { ...result(false), status: "stale-owner" };
    if (s.control?.goal.revision !== revision) return { ...result(false), status: "conflict" };
    const saved = await core.saveGoal(minutes, edit);
    return { status: saved.status, view: present(saved.view) };
  };

  const ui: SharedReadingStatsUiPort = {
    snapshot: () => present(core.snapshot()),
    subscribe,
    refresh,
    setSyncEnabled,
    saveGoal,
  };

  return {
    ui,
    dispose: async () => {
      live = false;
      unsubscribe();
      listeners.clear();
      for (const ref of refs) app.vault.offref(ref);
      view.document.removeEventListener("visibilitychange", onVisibilityChange);
      if (timer !== undefined) view.clearTimeout(timer);
      await core.dispose();
    },
  };
}

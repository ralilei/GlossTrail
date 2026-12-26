import { Notice } from "obsidian";
import { isStableId } from "./data/contracts";
import { V3DesktopReaderBase } from "./reader-host/v3-hosts";
import { V3_VIEW_TYPE, SAVED_READER_WORKSPACE_UNAVAILABLE, adoptV3ReaderLoading, canResumeV3Backlink, failV3ReaderOpening, openV3SourceFile, resolveV3ReaderLayout, setV3ReaderStatus, startV3ReaderHost, v3OrdinaryOpeningIsCancelled, v3SourceFileRequestIsCurrent, verifiedV3ReaderWorkspaceId } from "./v3-reader-orchestration.js";
import { beginV3OpeningEvidence, recordV3OpeningException } from "./v3-plugin-orchestration.js";
import { uiText } from "./i18n";

export const V3ReaderView = class extends V3DesktopReaderBase {
  getViewType() { return V3_VIEW_TYPE; }
  getState() {
    // A saved constraint can outlive the Session and is rechecked on each open.
    return this._v3ReaderViewState ? { ...this._v3ReaderViewState } : { bookId: null };
  }
  onPaneMenu() { /* No file actions for a V3 BookDocument. */ }
  async onOpen() {
    if (v3OrdinaryOpeningIsCancelled(this)) return;
    if (this.plugin._v3RuntimeState?.reason === "flag-off") {
      this.contentEl.empty();
      const status = this.contentEl.createDiv("obe-lib-noresult");
      status.setAttribute("role", "status");
      status.textContent = uiText("The reading library is disabled in this Vault. Books and notes are unchanged.");
      return;
    }
    const resolveLayout = this._v3ResolveLayoutReady;
    const resolveRoute = this._v3ResolveRouteReady;
    const switchRequest = this._v3SwitchRequest;
    const token = this._v3Token;
    const opening = this.plugin._v3OrdinaryOpening;
    const bookId = this._v3BookId || (opening?.target === this.leaf && opening.request?.reader === this ? opening.bookId : null);
    if (bookId) adoptV3ReaderLoading(this, bookId, switchRequest);
    const evidence = beginV3OpeningEvidence(this, bookId);
    try { await super.onOpen(); }
    catch (error) {
      recordV3OpeningException(this, error, "desktop-original-ui", evidence);
      const settle = () => resolveV3ReaderLayout(this, null, resolveLayout, resolveRoute);
      if (this._v3SwitchRequest !== switchRequest || this._v3Token !== token) { settle(); return; }
      failV3ReaderOpening(this, error, settle);
    }
  }
  onResize() {
    super.onResize?.();
    this._v3RestoredTab?.resume();
  }
  _waitForRestoredTab(saved) {
    // An SDK can call setState while the leaf still holds a DeferredView.
    // Keep the identity, but let only this concrete view start the Reader.
    const leaf = this.leaf, plugin = this.plugin, app = this.app;
    const { workspace, vault } = app;
    const placeholder = leaf.view;
    this._v3ReaderViewState = saved;
    const cancel = () => {
      if (this._v3RestoredTab?.resume !== resume) return;
      this._v3RestoredTab = null;
      workspace.offref(ref);
    };
    const resume = () => {
      if (this._v3RestoredTab?.resume !== resume) return;
      if (leaf.view === placeholder) return;
      cancel();
      const owner = app.plugins?.plugins?.["glosstrail"];
      if (leaf.view !== this || this.leaf !== leaf || this.plugin !== plugin || plugin._dataDisposed
        || owner && owner !== plugin || this.app !== app || plugin.app !== app || app.workspace !== workspace
        || app.vault !== vault || this._v3ReaderViewState !== saved || this._v3HostClosePromise
        || this._v3BookId || this._v3FileRequest || this._v3Session || this._v3SwitchRequest) return;
      void this.setState(saved).catch(error => console.error("GlossTrail: delayed tab restore failed", error));
    };
    const ref = workspace.on("layout-change", resume);
    this._v3RestoredTab = { resume, cancel };
    if (workspace.layoutReady === false) workspace.onLayoutReady(resume);
  }
  onClose() {
    this._v3RestoredTab?.cancel();
    this._v3LibraryPrompt = null;
    this._v3ConfirmedTab = null;
    if (this._v3FileRequest) this._v3FileRequest.cancelled = true;
    if (!this._v3HostClosePromise) {
      this._v3HostClosePromise = (async () => {
        try { await super.onClose(); }
        finally { this.contentEl.empty(); this.plugin._g2Readers?.delete(this); }
      })();
      void this._v3HostClosePromise.catch((error) => {
        console.error("GlossTrail: V3 reader host cleanup failed", error);
        new Notice(uiText("Reader unavailable"));
      });
    }
    return this._v3HostClosePromise;
  }
  async setState(state, result = null) {
    // The SDK's optional second argument is a ViewStateResult, never a file-route capability.
    const fileRequest = result === this._v3FileRequest ? result : null;
    if (this.plugin._dataDisposed || this._v3HostClosePromise) return;
    const bookId = state?.bookId, route = state?._v3OpeningRoute;
    const routeOwner = this.leaf?._v3RouteOwner;
    const scoped = state != null && "workspaceId" in Object(state);
    if (state?.file !== undefined && (typeof state.file !== "string" || bookId !== undefined)) return;
    // SDK state can be replayed after reload. A route number alone never releases a known
    // workspace constraint. Only a current opening on this leaf owns that transition.
    const linkId = state?._v3BacklinkRoute;
    const intent = routeOwner?.kind === "backlink" ? this.leaf._v3BacklinkOpening : this.plugin._v3OrdinaryOpening;
    // A DeferredView can deliver a concrete SDK hook after the URI was
    // cancelled. Neither the old request number nor the saved scope grants
    // permission to revive that operation as an ordinary book open.
    const currentLink = () => routeOwner?.kind === "backlink" && this.leaf._v3RouteOwner === routeOwner
      && !routeOwner.retired && this.leaf._v3BacklinkOpening === intent
      // A repeated SDK handoff must not turn an in-flight link into an
      // independent tab open. Only its captured DeferredView can resume.
      && (!intent.request || canResumeV3Backlink(this, intent))
      && intent?.backlinkRequest?.id === linkId && linkId === this.plugin._v3BacklinkRequest
      && intent.runtime === this.plugin._v3RuntimeState && intent.application === intent.runtime?.application
      && intent.service === intent.application?.readerDataService && intent.backlinkRequest.workspaceId === state?.workspaceId
      && verifiedV3ReaderWorkspaceId(this.plugin) === state?.workspaceId;
    const liveRoute = routeOwner?.plugin === this.plugin && !routeOwner.retired && routeOwner.leaf === this.leaf
      && intent?.plugin === this.plugin && intent.target === this.leaf && intent.bookId === bookId
      && intent.routeToken === routeOwner.token && !intent.cancelled
      && (routeOwner.kind === "backlink" ? linkId !== undefined && route === undefined && currentLink()
        : linkId === undefined && intent === this.leaf._v3OrdinaryRouteIntent
          && intent.route === route && this.plugin._readerUiRoute === route);
    if (linkId !== undefined && !liveRoute) return;
    const legacyRestore = !scoped && !fileRequest && state?.file === undefined && !liveRoute;
    const previousState = this._v3ReaderViewState;
    const workspaceId = scoped ? state.workspaceId
      : legacyRestore && previousState?.bookId === bookId ? previousState?.workspaceId : undefined;
    const validScope = scoped && Object.hasOwn(state, "workspaceId") && Object.hasOwn(state, "bookId")
      && isStableId(workspaceId) && isStableId(bookId) && state.file === undefined;
    const scopedState = validScope ? Object.freeze({ bookId, workspaceId }) : null;
    const restored = scopedState || (legacyRestore && isStableId(bookId) && Object.hasOwn(state, "bookId")
      ? workspaceId === undefined ? Object.freeze({ bookId }) : previousState : null);
    if (restored || liveRoute || fileRequest || typeof state?.file === "string") this._v3RestoredTab?.cancel();
    const retainEmptyScope = () => {
      if (scopedState && !this._v3BookId && this.leaf?.view === this) this._v3ReaderViewState = scopedState;
    };
    if (this.plugin.settings.v3DataEnabled !== true) {
      if (!this._v3BookId && !liveRoute && restored && (restored.workspaceId || !previousState?.workspaceId)) {
        this._v3ReaderViewState = restored;
      }
      return;
    }
    if (restored && !liveRoute && !this._v3BookId && !this._v3SwitchRequest && !this._v3FileRequest
      && this.leaf && this.leaf.view !== this) {
      this._waitForRestoredTab(restored);
      return;
    }
    if ((scoped && !validScope) || (workspaceId !== undefined && this.plugin._v3RuntimeState?.enabled
      && verifiedV3ReaderWorkspaceId(this.plugin) !== workspaceId)) {
      retainEmptyScope();
      if (!this._v3BookId && this.leaf?.view === this) setV3ReaderStatus(this, SAVED_READER_WORKSPACE_UNAVAILABLE);
      return;
    }
    if (typeof state?.file === "string") {
      this._v3ConfirmedTab = null;
      const task = openV3SourceFile(this, state.file, fileRequest ? null : result);
      // Release the SDK file-open hook before lookup/layout work can finish.
      // Its caller may activate this leaf when the hook resolves. Background
      // readiness belongs to the fenced _v3RouteReady task, not that activation.
      void task.catch((error) => console.error("GlossTrail: EPUB route failed", error));
      return;
    }
    if (!isStableId(bookId)) return;
    const previousIntent = this._v3OrdinaryRouteIntent;
    if (routeOwner?.plugin === this.plugin && !routeOwner.retired && routeOwner.kind === "backlink") {
      this._v3RouteOwner = routeOwner;
    }
    if (v3OrdinaryOpeningIsCancelled(this, bookId, route)) return;
    if (routeOwner?.plugin === this.plugin && !routeOwner.retired
      && this._v3OrdinaryRouteIntent?.routeToken === routeOwner.token) this._v3RouteOwner = routeOwner;
    if (previousIntent?.cancelled && previousIntent !== this._v3OrdinaryRouteIntent && !this.areaEl) {
      // The SDK may reuse an empty cancelled host for a genuinely new route on the same leaf.
      await this.onOpen();
      if (v3OrdinaryOpeningIsCancelled(this, bookId, route)
        || linkId !== undefined && !currentLink()
        || fileRequest && !v3SourceFileRequestIsCurrent(fileRequest)) return;
    }
    if (!fileRequest) {
      const session = this._v3Session, origin = this._v3PositionOrigin;
      const ready = this._v3PresentationReady, loading = this._v3Loading;
      const source = this._v3FileRequest;
      const sameBook = !this._v3Closing && this._v3BookId === bookId && session?.currentBookId === bookId
        && origin?.session === session && origin.hostToken === this._v3Token
        && origin.runtime === this.plugin._v3RuntimeState?.application
        && origin.service === origin.runtime?.readerDataService
        && (workspaceId === undefined || origin.workspaceId === workspaceId);
      if (sameBook) {
        // The SDK can echo getState() during a file open. Keep that exact
        // opening alive until its page and projection are both installed.
        if (!liveRoute && loading?.session === session && loading.token === this._v3Token
          && !loading.failed && !loading.disposed && !loading.hostSettled
          && (!loading.scopeIsCurrent || loading.scopeIsCurrent())
          && (!source || source === loading.fileRequest && v3SourceFileRequestIsCurrent(source))) return;
      }
      if (source) source.cancelled = true;
      this._v3FileRequest = null;
      // Reusing a displayed tab still supersedes a different pending file lookup.
      if (sameBook && ready?.session === session && ready.hostToken === this._v3Token
        && session.isCurrent(ready.generation) && !loading) return;
    }
    if (fileRequest) {
      if (!v3SourceFileRequestIsCurrent(fileRequest)) return;
      fileRequest.switchRequest = (this._v3SwitchRequest || 0) + 1;
    }
    const approval = this._v3ConfirmedTab;
    if (approval && (liveRoute || fileRequest || approval.bookId !== bookId || approval.workspaceId !== workspaceId)) {
      this._v3ConfirmedTab = null;
    }
    const opening = startV3ReaderHost(this, bookId, workspaceId, legacyRestore);
    if (this.app.workspace.layoutReady === false) {
      // Obsidian may await restored setState before emitting layout-ready. The host task
      // retains its switch/token, failure handling and real _v3LayoutReady settlement.
      void opening.catch((error) => console.error("GlossTrail: restored V3 reader task failed", error));
      return;
    }
    await opening;
  }
};

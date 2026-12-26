interface ReaderPanelHost {
  panelOpen: string | null;
  settPan?: HTMLElement | null;
  tocPan?: HTMLElement | null;
  findPan?: HTMLElement | null;
  hlPan?: HTMLElement | null;
  overlayEl?: HTMLElement | null;
}

interface OpenPanelActions {
  delegate(name: string): boolean;
  close(): void;
  permit(): boolean;
  begin(name: string): void;
  buildHighlights(): void;
  drawToc(): void;
  drawFind(): void;
  sync(): void;
}

interface ClosePanelActions {
  retire(): void;
  release(): void;
}

function setOpenPanel(host: ReaderPanelHost, name: string | null): void {
  host.panelOpen = name;
  host.settPan?.classList.toggle('obe-panel-open', name === 'settings');
  host.tocPan?.classList.toggle('obe-panel-open', name === 'toc');
  host.findPan?.classList.toggle('obe-panel-open', name === 'find');
  host.hlPan?.classList.toggle('obe-panel-open', name === 'highlights');
}

export function toggleReaderPanel(host: ReaderPanelHost, name: string, actions: OpenPanelActions): void {
  if (actions.delegate(name)) return;
  if (host.panelOpen === name) {
    actions.close();
    return;
  }
  if (!actions.permit()) return;

  actions.begin(name);
  if (name === 'highlights') actions.buildHighlights();
  setOpenPanel(host, name);
  if (name === 'toc') actions.drawToc();
  if (name === 'find') actions.drawFind();
  host.overlayEl?.classList.add('obe-overlay-on');
  actions.sync();
}

export function closeReaderPanel(host: ReaderPanelHost, actions: ClosePanelActions): void {
  actions.retire();
  setOpenPanel(host, null);
  host.overlayEl?.classList.remove('obe-overlay-on');
  actions.release();
}

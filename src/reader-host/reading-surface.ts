import { createEl } from "../document-elements";
type ReadingSurfaceOptions = {
  mobile: boolean;
  tapZones: boolean;
  jumpLabel: string;
  decorate: (element: HTMLElement, icon: string) => void;
  turn: (direction: 'prev' | 'next') => void;
  jump: () => void;
  dismiss: () => void;
};

export function buildReadingSurface(root: HTMLElement, options: ReadingSurfaceOptions) {
  const { mobile, tapZones, jumpLabel, decorate, turn, jump, dismiss } = options;
  const ownerDocument = root.ownerDocument;

  function div(className: string): HTMLElement {
    const element = createEl(ownerDocument, 'div');
    element.className = className;
    return element;
  }

  function navigationButton(direction: 'prev' | 'next', icon: string): HTMLElement {
    const button = div('obe-navbtn');
    decorate(button, icon);
    button.addEventListener('click', () => turn(direction));
    return button;
  }

  const areaEl = div(mobile ? 'obe-area obe-marea' : 'obe-area');
  const bot = div('obe-bot');
  const center = div('obe-bot-center');
  const locEl = div('obe-loc obe-loc-clickable');
  locEl.setAttribute('aria-label', jumpLabel);
  locEl.addEventListener('click', () => jump());
  const pctEl = div('obe-pct');
  pctEl.textContent = '0%';
  center.append(locEl, pctEl);
  bot.append(
    navigationButton('prev', 'chevron-left'),
    center,
    navigationButton('next', 'chevron-right'),
  );

  const overlayEl = div('obe-overlay');
  overlayEl.addEventListener('click', () => dismiss());
  const settPan = div('obe-panel');
  const tocPan = div('obe-panel obe-toc-panel');
  const hlPan = div('obe-panel obe-toc-panel obe-hl-panel');
  const findPan = div('obe-panel obe-toc-panel obe-find-panel');

  if (tapZones) {
    root.classList.add('obe-navclick');
  }
  root.append(areaEl, bot, overlayEl, settPan, tocPan, hlPan, findPan);

  return { areaEl, overlayEl, settPan, tocPan, hlPan, findPan, locEl, pctEl };
}

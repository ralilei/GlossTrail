/** Color tokens applied to reader surfaces and dialogs. */
export interface ReaderThemePalette {
  readonly bg: string;
  readonly text: string;
  readonly ui: string;
  readonly border: string;
  readonly accent: string;
  readonly muted: string;
}

export type ReaderThemeMode = "auto" | "light" | "dark" | "sepia" | "eink";
export type ReaderLibraryThemeMode = ReaderThemeMode | "reader";
export type ReaderFontFamily = "georgia" | "lora" | "inter";

export interface ReaderHighlightPaletteEntry {
  readonly id: string;
  readonly css: string;
}

export interface DeviceProfileValues {
  theme?: ReaderThemeMode;
  libTheme?: ReaderLibraryThemeMode;
  fontSize?: number;
  fontFamily?: ReaderFontFamily;
  lineHeight?: number;
  columns?: "1" | "2" | "auto";
  textAlign?: "left" | "justify" | "center" | "right";
  vAlign?: "top" | "center" | "bottom";
  einkMode?: boolean;
  readMode?: "pages" | "scroll";
  maxLineCh?: number;
}

export interface DeviceProfileSnapshot {
  readonly key: string;
  readonly values: DeviceProfileValues;
}

export interface ReaderLayoutSettings extends DeviceProfileValues {
  pageTurnAnimation?: boolean;
  mobileTopInset?: number;
  deviceProfiles?: Record<string, DeviceProfileValues>;
  perDevice?: boolean;
}

/** Paged and scroll layout engine contract decoupled from any single implementation. */
export interface ReaderLayoutEngine {
  spread: number;
  total: number;
  sw: number;
  scrollMode?: boolean;
  cols?: number;
  widthMatchesAuto?: boolean;
  builtWidth?: number;
  clip?: HTMLElement | null;
  flow?: HTMLElement | null;
  onSpreadChange?: ((current: number, total: number, pageChanged: boolean) => void) | null;
  build(
    container: HTMLElement,
    html: string,
    settings: ReaderLayoutSettings,
    savedSpread: number,
    isCurrent?: (() => boolean) | null,
  ): Promise<readonly [number, number] | null>;
  applyTransform(animate?: boolean): void;
  next(): readonly [number, number];
  prev(): readonly [number, number];
  goTo(spread: number, animate?: boolean): readonly [number, number];
  jumpTo(spread: number): readonly [number, number];
  currentBlockIndex(): number;
  spreadForBlock(blockIndex: number): number;
  blockEl(blockIndex: number): Element | null;
  readonly currentSpread: number;
  readonly currentPct: number;
  readonly totalSpreads: number;
}

export interface VeilController {
  show(target: { areaEl?: HTMLElement | null }, message?: string): void;
  hide(target: { areaEl?: HTMLElement | null }): void;
}

export interface SelectionPaintController {
  paint(container: HTMLElement, range: Range): void;
  clear(container: HTMLElement): void;
}

export interface ReaderLayoutPrimitives {
  readonly deviceKeys: readonly (keyof DeviceProfileValues)[];
  resolveReaderTheme(settings: ReaderLayoutSettings | null | undefined): ReaderThemePalette;
  resolveLibraryTheme(settings: ReaderLayoutSettings | null | undefined): ReaderThemePalette;
  detectDeviceKey(): string;
  applyDeviceProfile(settings: Record<string, unknown>, key?: string): void;
  captureDeviceProfile(settings: Record<string, unknown>, key?: string): DeviceProfileSnapshot | null;
  isMobileHost(app?: unknown): boolean;
  autoFocus(element: HTMLElement | null | undefined, delayMs?: number): void;
  selectionRect(range: Range | null | undefined): DOMRect | null;
  veil: VeilController;
  selectionPaint: SelectionPaintController;
}

export type ReaderFirstLineIndent = 'auto' | 'none' | 'two';
export type ReaderSettingsTab = 'appearance' | 'layout';

export interface ReaderStylePreferences {
  theme: 'auto' | 'light' | 'dark' | 'sepia' | 'eink';
  einkMode: boolean;
  fontFamily: 'georgia' | 'lora' | 'inter';
  fontSize: number;
  lineHeight: number;
  readMode: 'pages' | 'scroll';
  columns: '1' | '2';
  maxLineCh: number;
  firstLineIndent: ReaderFirstLineIndent;
  textAlign: 'left' | 'justify' | 'center' | 'right';
  vAlign: 'top' | 'center' | 'bottom';
}

export interface ReaderPreferences extends ReaderStylePreferences {
  timerEnabled: boolean;
  dailyGoalMin: number;
}

export type ReaderPreferencePatch = Partial<ReaderStylePreferences>;

export const READER_STYLE_KEYS = [
  'theme',
  'einkMode',
  'fontFamily',
  'fontSize',
  'lineHeight',
  'readMode',
  'columns',
  'maxLineCh',
  'firstLineIndent',
  'textAlign',
  'vAlign',
] as const satisfies readonly (keyof ReaderStylePreferences)[];

export const READER_FONT_FAMILIES = Object.freeze({
  georgia: 'Georgia,"Noto Serif CJK SC","Songti SC",STSong,"Times New Roman",serif',
  lora: 'Lora,Georgia,"Noto Serif CJK SC","Songti SC",STSong,serif',
  inter: 'Inter,"Noto Sans CJK SC","Microsoft YaHei",system-ui,sans-serif',
} as const);

export const READER_RECOMMENDED_STYLE: Readonly<ReaderStylePreferences> = Object.freeze({
  theme: 'auto',
  einkMode: false,
  fontFamily: 'georgia',
  fontSize: 18,
  lineHeight: 1.6,
  readMode: 'pages',
  columns: '1',
  maxLineCh: 0,
  firstLineIndent: 'auto',
  textAlign: 'left',
  vAlign: 'top',
} as const satisfies ReaderStylePreferences);

function isTheme(value: unknown): value is ReaderStylePreferences['theme'] {
  return value === 'auto' || value === 'light' || value === 'dark' || value === 'sepia' || value === 'eink';
}

function isFontFamily(value: unknown): value is ReaderStylePreferences['fontFamily'] {
  return value === 'georgia' || value === 'lora' || value === 'inter';
}

function isReadMode(value: unknown): value is ReaderStylePreferences['readMode'] {
  return value === 'pages' || value === 'scroll';
}

function isColumns(value: unknown): value is ReaderStylePreferences['columns'] {
  return value === '1' || value === '2';
}

function isFirstLineIndent(value: unknown): value is ReaderFirstLineIndent {
  return value === 'auto' || value === 'none' || value === 'two';
}

function isTextAlign(value: unknown): value is ReaderStylePreferences['textAlign'] {
  return value === 'left' || value === 'justify' || value === 'center' || value === 'right';
}

function isVAlign(value: unknown): value is ReaderStylePreferences['vAlign'] {
  return value === 'top' || value === 'center' || value === 'bottom';
}

function optionOr<T>(value: unknown, valid: (input: unknown) => input is T, fallback: T): T {
  return valid(value) ? value : fallback;
}

function finiteNumberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function readReaderPreferences(
  source: Readonly<Record<string, unknown>>,
): ReaderPreferences {
  const theme = source.einkMode === true
    ? 'eink'
    : optionOr(source.theme, isTheme, 'auto');

  return {
    theme,
    einkMode: theme === 'eink',
    fontFamily: optionOr(source.fontFamily, isFontFamily, 'georgia'),
    fontSize: finiteNumberOr(source.fontSize, 18),
    lineHeight: finiteNumberOr(source.lineHeight, 1.8),
    readMode: optionOr(source.readMode, isReadMode, 'pages'),
    columns: optionOr(source.columns, isColumns, '2'),
    maxLineCh: finiteNumberOr(source.maxLineCh, 0),
    firstLineIndent: optionOr(source.firstLineIndent, isFirstLineIndent, 'none'),
    textAlign: optionOr(source.textAlign, isTextAlign, 'left'),
    vAlign: optionOr(source.vAlign, isVAlign, 'top'),
    timerEnabled: source.timerEnabled !== false,
    dailyGoalMin: finiteNumberOr(source.dailyGoalMin, 15),
  };
}

export function captureReaderStyle(
  preferences: ReaderStylePreferences,
  source?: Readonly<Record<string, unknown>>,
): ReaderStylePreferences {
  const theme = source?.einkMode === true
    ? optionOr(source.theme, isTheme, preferences.theme)
    : preferences.theme;

  return {
    theme,
    einkMode: preferences.einkMode,
    fontFamily: preferences.fontFamily,
    fontSize: preferences.fontSize,
    lineHeight: preferences.lineHeight,
    readMode: preferences.readMode,
    columns: preferences.columns,
    maxLineCh: preferences.maxLineCh,
    firstLineIndent: preferences.firstLineIndent,
    textAlign: preferences.textAlign,
    vAlign: preferences.vAlign,
  };
}

export function readerThemePatch(theme: ReaderStylePreferences['theme']): ReaderPreferencePatch {
  return { theme, einkMode: theme === 'eink' };
}

export function readerFontSizeStep(current: number, delta: -1 | 1): number {
  return Math.min(36, Math.max(12, current + delta));
}

export function applyReaderBookStyle(element: HTMLElement, prefs: ReaderStylePreferences): void {
  element.style.fontFamily = READER_FONT_FAMILIES[prefs.fontFamily];
  element.style.fontSize = `${prefs.fontSize}px`;
  element.style.lineHeight = String(prefs.lineHeight);
  element.style.setProperty('--obe-epub-text-align', prefs.textAlign);
  element.dataset.firstLineIndent = prefs.firstLineIndent;
}

export interface ReaderSettingsLayoutState {
  actualColumns?: 1 | 2;
  pageReady?: boolean;
  widthMatchesAuto?: boolean;
}

export function readerSettingsDependencies(
  prefs: ReaderStylePreferences,
  state?: ReaderSettingsLayoutState,
): {
  paginated: boolean;
  singlePageFallback: boolean;
  canDecrease: boolean;
  canIncrease: boolean;
} {
  return {
    paginated: prefs.readMode === 'pages',
    singlePageFallback:
      prefs.readMode === 'pages' && prefs.columns === '2' && state?.actualColumns === 1,
    canDecrease: prefs.fontSize > 12,
    canIncrease: prefs.fontSize < 36,
  };
}

export function applyCoverWidth(
  grid: HTMLElement | null | undefined,
  value: unknown,
): void {
  if (!grid) return;

  let width: number;
  try {
    width = Number(value);
  } catch {
    width = NaN;
  }

  const coverWidth = Number.isFinite(width) && width > 0
    ? Math.min(300, Math.max(110, width))
    : 176;
  grid.style.setProperty("--obe-cover-width", `${coverWidth}px`);
  grid.classList.add("obe-sized-cover-grid");
}

import {
  HOME_LIBRARY_DISPLAY_ICON,
  HOME_LIBRARY_DISPLAY_ICON_FALLBACK,
} from "./home-library-lucide-fallback";

export {
  HOME_LIBRARY_DISPLAY_ICON,
  HOME_LIBRARY_DISPLAY_ICON_FALLBACK,
};

export interface HomeLibraryIconSdk {
  setIcon(element: HTMLElement, iconId: string): void;
  addIcon(iconId: string, svgContent: string): void;
}

const RENDERABLE_ICON_SELECTOR =
  "svg path,svg circle,svg rect,svg line,svg polyline,svg polygon,svg ellipse,svg use";

function hasRenderableGraphic(element: HTMLElement): boolean {
  return element.querySelector(RENDERABLE_ICON_SELECTOR) !== null;
}

function throwAsError(value: unknown): never {
  if (value instanceof Error) {
    throw value;
  }
  throw new Error(String(value));
}

export function setHomeLibraryIcon(
  element: HTMLElement,
  name: string,
  sdk: HomeLibraryIconSdk,
): void {
  let initialSetIconThrew = false;
  let initialSetIconError: unknown;

  try {
    sdk.setIcon(element, name);
  } catch (error: unknown) {
    initialSetIconThrew = true;
    initialSetIconError = error;
  }

  if (hasRenderableGraphic(element)) {
    return;
  }

  if (name !== HOME_LIBRARY_DISPLAY_ICON) {
    if (initialSetIconThrew) {
      throwAsError(initialSetIconError);
    }
    return;
  }

  sdk.addIcon(HOME_LIBRARY_DISPLAY_ICON, HOME_LIBRARY_DISPLAY_ICON_FALLBACK);
  element.replaceChildren();
  sdk.setIcon(element, HOME_LIBRARY_DISPLAY_ICON);

  const firstSvg = element.querySelector("svg");
  const fallbackRendered =
    hasRenderableGraphic(element) &&
    firstSvg !== null &&
    firstSvg.getAttribute("viewBox") === "0 0 100 100" &&
    firstSvg.querySelector("svg") === null;

  if (!fallbackRendered) {
    if (initialSetIconThrew) {
      throwAsError(initialSetIconError);
    }
    throw new Error(
      `Obsidian did not render the registered ${HOME_LIBRARY_DISPLAY_ICON} icon in its 0 0 100 100 viewBox.`,
    );
  }
}

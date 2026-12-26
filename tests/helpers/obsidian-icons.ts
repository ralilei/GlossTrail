// SDK boundary fixture: render actual SVG nodes in the caller's document, not icon-name placeholders.
const paths: Readonly<Record<string, string | readonly string[]>> = {
  "undo-2": "M9 14 4 9l5-5M4 9h9a7 7 0 0 1 0 14",
  "redo-2": "m15 14 5-5-5-5M20 9h-9a7 7 0 0 0 0 14",
  x: "m6 6 12 12M18 6 6 18",
  list: "M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01",
  highlighter: "m9 11-6 6v3h3l6-6m10-2-5 5-8-8 5-5 8 8Z",
  search: "m21 21-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0",
  copy: "M8 8h12v12H8zM4 16V4h12",
  "text-quote": "M8 11a2 2 0 0 1-2 2H4V9h2a2 2 0 0 1 2 2Zm0 0v2a2 2 0 0 1-2 2m16-4a2 2 0 0 1-2 2h-2V9h2a2 2 0 0 1 2 2Zm0 0v2a2 2 0 0 1-2 2",
  sparkles: "m12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3ZM5 3v4M3 5h4M19 14v5m-2.5-2.5h5",
  languages: "m5 8 6 6m-7 0 6-6 2-3M2 5h12M7 2h1m14 11-4-9-4 9m1-3h6m-3-6v-1",
  "sliders-horizontal": "M3 6h18M3 12h18M3 18h18M7 3v6M17 9v6M10 15v6",
  bookmark: "m19 21-7-5-7 5V5h14v16Z",
  "refresh-cw": "M21 4v6h-6M3 20v-6h6M4 8a9 9 0 0 1 15-3l2 5M3 14l2 5a9 9 0 0 0 15-3",
  ellipsis: "M5 12h.01M12 12h.01M19 12h.01",
  "arrow-left": "M19 12H5m7-7-7 7 7 7",
  check: "m20 6-11 11-5-5",
  "chevron-right": "m9 18 6-6-6-6",
  palette: "M12 3a9 9 0 1 0 0 18h1.5a2.5 2.5 0 0 0 0-5H12a2 2 0 0 1 0-4h2.5A6.5 6.5 0 0 0 21 5.5C18.8 3.8 15.5 3 12 3ZM7.5 9h.01M10 6.5h.01M15 6.5h.01M17.5 10h.01",
  "message-square": "M21 15a4 4 0 0 1-4 4H7l-4 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z",
  // Nonempty SDK-boundary test geometry; this is not an authoritative Obsidian/Lucide SVG export.
  "notebook-pen": [
    "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h9",
    "M8 3v18",
    "M11 7h3M11 11h2",
    "m17 3 4 4-8 8-4 1 1-4 7-7Z",
  ],
  eraser: "m7 21-4-4a2 2 0 0 1 0-3L13 4a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3l-9 9H7ZM7 10l8 8M12 21h9",
  "trash-2": "M3 6h18M19 6l-1 14H6L5 6M9 6V3h6v3M10 10v7M14 10v7",
  // Nonempty boundary geometry for this SDK icon, not an authoritative Lucide export.
  "archive-restore": "M3 3h18v5H3zM5 8v12h14V8M12 16v-6m-3 3 3-3 3 3",
};

const registered = new Map<string, string>();
export function addSdkIcon(name: string, contents: string): void { registered.set(name, contents); }
export function setSdkIcon(element: HTMLElement, name: string): void {
  const custom = registered.get(name);
  if (custom) {
    const doc = element.ownerDocument;
    const svg = new doc.defaultView!.DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${custom}</svg>`, 'image/svg+xml');
    element.replaceChildren(doc.importNode(svg.documentElement, true)); return;
  }
  const path = paths[name];
  if (!path) return;
  const svg = element.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", `svg-icon lucide-${name}`);
  svg.setAttribute("data-lucide", name);
  svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2"); svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  const geometries = typeof path === "string" ? [path] : path;
  for (const geometry of geometries) {
    const shape = element.ownerDocument.createElementNS(svg.namespaceURI, "path");
    shape.setAttribute("d", geometry); svg.append(shape);
  }
  element.replaceChildren(svg);
}

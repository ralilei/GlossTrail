import type { MessageCatalog } from "../index";

// Keep the historical Markdown vocabulary used by existing notes and links.
export const RU_CONTENT_CATALOG = /* @__PURE__ */ Object.freeze({
  "\n\n— from [[{0}]]": "\n\n— из [[{0}]]",
  " *(p. {0})*": " *(стр. {0})*",
  "## Notes from highlights": "## Заметки из выделений",
  "## Quotes": "## Цитаты",
  ", p. {0}": ", стр. {0}",
  "Note": "Заметка",
  "{0} — p. {1}": "{0} — стр. {1}",
  "— from [[{0}]], p. {1}": "— из [[{0}]], стр. {1}",
  "↪ to this spot in the book": "↪ к месту в книге",
}) satisfies MessageCatalog;

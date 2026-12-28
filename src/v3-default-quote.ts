export const DEFAULT_QUOTE_BACKLINK = "↩︎";

/** Assemble already-formatted fields. The editor passes slot names here so its empty-state
 * hint has the same punctuation, line breaks and optional sections as a real default quote. */
export function layoutDefaultV3Quote(
  text: string,
  note: string,
  noteLabel: string,
  attribution: string,
  link: string,
): string {
  // Indented code would display the trailing Markdown link literally.
  if (link) text = text.replace(/^[ \t]+/gm, indent => indent.replace(/ /g, "&#32;").replace(/\t/g, "&#9;"));
  const sections = [
    `${text}${link ? ` ${link}` : ''}`
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n'),
  ];

  if (note.trim()) {
    sections.push(`${noteLabel}\n${note.replace(/^\n+|\n+$/g, '')}`);
  }

  if (attribution) {
    sections.push(`— ${attribution}`);
  }

  return sections.join('\n\n');
}

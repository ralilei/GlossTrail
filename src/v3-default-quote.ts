/** Assemble already-formatted fields. The editor passes slot names here so its empty-state
 * hint has the same punctuation, line breaks and optional sections as a real default quote. */
export function layoutDefaultV3Quote(
  text: string,
  note: string,
  noteLabel: string,
  attribution: string,
  link: string,
): string {
  const sections = [
    text
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n'),
  ];

  if (note.trim()) {
    sections.push(`${noteLabel}\n${note.replace(/^\n+|\n+$/g, '')}`);
  }

  if (attribution) {
    sections.push(`— ${attribution}${link ? `\n${link}` : ''}`);
  } else if (link) {
    sections.push(link);
  }

  return sections.join('\n\n');
}

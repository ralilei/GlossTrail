/** All plugin windows write to the same system clipboard. A newer request
 * retires older fallbacks and feedback. A write already handed to the host
 * cannot be recalled. Never retain a Document, a caller or the copied text. */
let latest: object | undefined;

export function beginClipboardWrite(): () => boolean {
  const request = {};
  latest = request;
  return () => latest === request;
}

/** Some host keyboards report IME handling without setting isComposing. */
export function isComposingKey(event: KeyboardEvent, composing = false): boolean {
  return composing || event.isComposing || event.keyCode === 229;
}

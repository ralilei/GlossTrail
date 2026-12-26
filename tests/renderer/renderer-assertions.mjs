import assert from "node:assert/strict";

// Serialized into the test page; layout rectangles alone survive opacity: 0.
export function isElementPaintVisible(element) {
  if (!element?.isConnected) return false;
  const view = element.ownerDocument.defaultView;
  const visibility = view.getComputedStyle(element).visibility;
  if (visibility === "hidden" || visibility === "collapse") return false;
  for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
    const style = view.getComputedStyle(ancestor);
    if (style.display === "none" || style.contentVisibility === "hidden"
      || Number(style.opacity || "1") === 0) return false;
  }
  return true;
}

export function assertRendererClean(consoleLog, network, browserErrors) {
  const failures = consoleLog.filter((item) => item.type === "error" || item.type === "pageerror");
  assert.deepEqual(failures, [], `browser console/unhandled errors: ${JSON.stringify(failures)}`);
  assert.deepEqual(network.denied, [], `renderer attempted non-local network access: ${JSON.stringify(network.denied)}`);
  assert.deepEqual(browserErrors, [], `unhandled browser exceptions: ${JSON.stringify(browserErrors)}`);
}

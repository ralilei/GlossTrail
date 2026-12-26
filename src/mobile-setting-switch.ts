/** The title and track share a native label on both V3 settings surfaces. Descriptions,
 * selectors and destructive actions stay outside it so activating them cannot toggle a preference. */
export function mountMobileSettingSwitch(
  label: HTMLLabelElement,
  name: HTMLElement,
  input: HTMLInputElement,
): void {
  const doc = label.ownerDocument;
  const outer = doc.createElement('span');
  const track = doc.createElement('span');
  outer.className = 'obe-v3-setting-switch';
  track.className = 'obe-v3-setting-switch-track';
  track.setAttribute('aria-hidden', 'true');

  label.classList.add('obe-v3-switch-heading');
  outer.append(input, track);
  label.replaceChildren(name, outer);
}

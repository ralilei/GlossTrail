import { createEl } from "./document-elements";
/** The title and track share a native label on both V3 settings surfaces. Descriptions,
 * selectors and destructive actions stay outside it so activating them cannot toggle a preference. */
export function mountMobileSettingSwitch(
  label: HTMLLabelElement,
  name: HTMLElement,
  input: HTMLInputElement,
): void {
  const doc = label.ownerDocument;
  const outer = createEl(doc, 'span');
  const track = createEl(doc, 'span');
  outer.className = 'obe-v3-setting-switch';
  track.className = 'obe-v3-setting-switch-track';
  track.setAttribute('aria-hidden', 'true');

  label.classList.add('obe-v3-switch-heading');
  outer.append(input, track);
  label.replaceChildren(name, outer);
}

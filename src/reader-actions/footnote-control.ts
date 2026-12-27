import { createEl } from "../document-elements";
export function mountFootnoteReturn(
  area: HTMLElement,
  label: string,
  drawIcon: (el: HTMLElement) => void,
  activate: (button: HTMLButtonElement) => void,
): HTMLButtonElement {
  const document = area.ownerDocument;
  const button = createEl(document, 'button');
  button.type = 'button';
  button.className = 'obe-note-back';

  const icon = createEl(document, 'span');
  icon.className = 'obe-ico';
  drawIcon(icon);

  const text = createEl(document, 'span');
  text.textContent = label;
  button.append(icon, text);

  let activated = false;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (activated || !area.contains(button)) return;

    activated = true;
    activate(button);
  });

  area.append(button);
  return button;
}

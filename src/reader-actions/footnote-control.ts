export function mountFootnoteReturn(
  area: HTMLElement,
  label: string,
  drawIcon: (el: HTMLElement) => void,
  activate: (button: HTMLButtonElement) => void,
): HTMLButtonElement {
  const document = area.ownerDocument;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'obe-note-back';

  const icon = document.createElement('span');
  icon.className = 'obe-ico';
  drawIcon(icon);

  const text = document.createElement('span');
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

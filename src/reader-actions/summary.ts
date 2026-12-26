type SummaryData = {
  text: string;
  color: string;
  comment?: string;
  chapter?: string;
  page?: number;
  pageLabel?: string;
  unavailable?: string;
  date?: string;
};

export function appendSummary(item: HTMLElement, data: SummaryData): void {
  const doc = item.ownerDocument;
  const dot = doc.createElement("div");
  dot.className = "obe-hl-dot";
  dot.style.background = data.color;

  const button = doc.createElement("button");
  button.type = "button";
  button.className = "obe-hl-body";

  const lead = doc.createElement("div");
  lead.className = "obe-hl-lead";
  const excerpt = doc.createElement("div");
  excerpt.className = "obe-hl-text";
  excerpt.textContent = data.text.length > 160 ? `${data.text.slice(0, 160)}…` : data.text;
  lead.append(excerpt);

  if (data.page !== undefined) {
    const page = doc.createElement("span");
    page.className = "obe-hl-page obe-contents-page";
    page.textContent = String(data.page);
    if (data.pageLabel !== undefined) {
      page.setAttribute("aria-label", data.pageLabel);
    }
    lead.append(page);
  }
  button.append(lead);

  const details = [
    ["div", "obe-hl-comment", data.comment],
    ["div", "obe-hl-chapter", data.chapter],
    ["span", "obe-contents-unavailable", data.unavailable],
    ["div", "obe-hl-date obe-contents-date", data.date],
  ] as const;
  for (const [tag, className, content] of details) {
    if (content) {
      const detail = doc.createElement(tag);
      detail.className = className;
      detail.textContent = content;
      button.append(detail);
    }
  }

  item.append(dot, button);
}

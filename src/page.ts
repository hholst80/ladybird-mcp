// Runs in the page. Keep self-contained for serialization by both transports.
export function inspectPage(limit: number, offset: number) {
  let count = 0;
  const rows: { label: string; element?: Element }[] = [];
  const clean = (s?: string | null) =>
    s?.replace(/\s+/g, " ").trim().slice(0, 240) || "";
  const tags: Record<string, string> = {
    A: "link",
    INPUT: "textbox",
    TEXTAREA: "textbox",
    SELECT: "combobox",
    BUTTON: "button",
    SUMMARY: "summary",
    IMG: "image",
  };
  const selector =
    'h1,h2,h3,h4,h5,h6,a[href],button,input,textarea,select,summary,[role],[contenteditable="true"],p,li,pre,td,img[alt],[tabindex]';
  for (const el of document.querySelectorAll<HTMLElement>(selector)) {
    if (
      !el.getClientRects().length ||
      getComputedStyle(el).visibility === "hidden"
    )
      continue;
    const input = el as HTMLInputElement;
    const kind = el.tagName === "INPUT" ? input.type : "";
    const role =
      clean(el.getAttribute("role")) ||
      (/^(checkbox|radio|submit|reset|button|password|search|email|number|file)$/.test(
        kind,
      )
        ? kind
        : tags[el.tagName]) ||
      el.tagName.toLowerCase();
    const labelled = el
      .getAttribute("aria-labelledby")
      ?.split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent)
      .join(" ");
    const name =
      clean(labelled) ||
      clean(el.getAttribute("aria-label")) ||
      clean(input.labels?.[0]?.innerText) ||
      clean(el.getAttribute("alt")) ||
      clean(el.innerText) ||
      clean(input.placeholder) ||
      clean(el.title) ||
      (["submit", "button", "reset"].includes(kind) ? clean(input.value) : "");
    const flags = [
      input.disabled ? "disabled" : "",
      input.checked ? "checked" : "",
      el.getAttribute("aria-expanded") === "true" ? "expanded" : "",
    ].filter(Boolean);
    const interactive = el.matches(
      'a[href],button,input,textarea,select,summary,[tabindex],[contenteditable="true"],[role=button],[role=link],[role=checkbox]',
    );
    if ((name || interactive) && count++ >= offset)
      rows.push({
        label: [role, JSON.stringify(name), ...flags].join(" "),
        ...(interactive ? { element: el } : {}),
      });
    if (rows.length > limit) break;
  }
  const text = document.body?.innerText ?? "";
  return {
    url: location.href.slice(0, 1500),
    title: clean(document.title),
    text: text.slice(0, 4000),
    nextOffset: rows.length > limit ? offset + limit : null,
    rows: rows.slice(0, limit),
    truncated: rows.length > limit || text.length > 4000,
  };
}
export const snapshotScript =
  "return (" + inspectPage.toString() + ")(arguments[0], arguments[1])";

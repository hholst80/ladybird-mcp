// Runs in the page. Keep self-contained for serialization by both transports.
export function inspectPage(limit: number, offset: number, framePath = "") {
  let count = 0;
  const rows: { label: string; element?: Element }[] = [];
  const text = document.body?.innerText ?? "";
  const clean = (s?: string | null) =>
    s?.replace(/\s+/g, " ").trim().slice(0, 240) || "";
  const tags: Record<string, string> = {
    a: "link",
    input: "textbox",
    textarea: "textbox",
    select: "combobox",
    button: "button",
    summary: "summary",
    img: "image",
    iframe: "frame",
    frame: "frame",
  };
  const selector =
    'h1,h2,h3,h4,h5,h6,a[href],button,input,textarea,select,summary,iframe,frame,[role],[contenteditable="true"],p,li,pre,td,img[alt],[tabindex]';
  const header = {
    url: location.href.slice(0, 1500),
    title: clean(document.title),
    text: text.slice(0, 4000),
    ...(framePath ? { frame: framePath.slice(0, 500) } : {}),
  };
  // Reserve space for pagination fields and count escaped JSON, not DOM text.
  let remaining = 50000 - JSON.stringify(header).length - 100;
  let more = false;
  for (const el of document.querySelectorAll<HTMLElement>(selector)) {
    if (
      !el.getClientRects().length ||
      getComputedStyle(el).visibility === "hidden"
    )
      continue;
    const input = el as HTMLInputElement;
    const localName = el.localName.toLowerCase();
    const html = el.namespaceURI === "http://www.w3.org/1999/xhtml";
    const kind = html && localName === "input" ? input.type : "";
    const isFrame = html && (localName === "iframe" || localName === "frame");
    const role = isFrame
      ? "frame"
      : clean(el.getAttribute("role")) ||
        (/^(checkbox|radio|submit|reset|button|password|search|email|number|file)$/.test(
          kind,
        )
          ? kind
          : tags[localName]) ||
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
      (isFrame ? clean(el.title) : "") ||
      (isFrame ? clean(el.getAttribute("name")) : "") ||
      (isFrame ? clean(el.id) : "") ||
      (isFrame ? clean((el.getAttribute("src") || "").split(/[?#]/)[0]) : "") ||
      clean(el.innerText) ||
      clean(input.placeholder) ||
      clean(el.title) ||
      (["submit", "button", "reset"].includes(kind)
        ? clean(input.value)
        : "") ||
      (isFrame ? "frame" : "");
    const flags = [
      input.disabled ? "disabled" : "",
      input.checked ? "checked" : "",
      el.getAttribute("aria-expanded") === "true" ? "expanded" : "",
    ].filter(Boolean);
    const interactive =
      isFrame ||
      el.matches(
        'a[href],button,input,textarea,select,summary,iframe,frame,[tabindex],[contenteditable="true"],[role=button],[role=link],[role=checkbox]',
      );
    if (!name && !interactive) continue;
    if (count++ < offset) continue;
    const label = [role, JSON.stringify(name), ...flags].join(" ");
    // Allow room for the reference prefix or the inspector's label object.
    remaining -= JSON.stringify(label).length + 24;
    if (rows.length === limit || remaining < 0) {
      more = true;
      break;
    }
    rows.push({ label, ...(interactive ? { element: el } : {}) });
  }
  return {
    ...header,
    nextOffset: more ? offset + rows.length : null,
    rows,
    truncated: more || text.length > 4000,
  };
}
export const snapshotScript =
  "return (" +
  inspectPage.toString() +
  ")(arguments[0], arguments[1], arguments[2])";

// WebDriver's element send-keys command also accepts local file paths.
// Only browser_upload should ever issue that command.
function fillText(el: HTMLElement, text: string, append: boolean) {
  if (el instanceof HTMLInputElement && el.type === "file")
    return "Use browser_upload for file fields";
  if (el.matches(":disabled") || !el.getClientRects().length)
    return "Field is not interactable";
  el.focus();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (
      el.readOnly ||
      (el instanceof HTMLInputElement &&
        ![
          "text",
          "email",
          "url",
          "tel",
          "search",
          "password",
          "number",
        ].includes(el.type))
    )
      return "Expected an editable text field";
    const prototype =
      el instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLTextAreaElement.prototype;
    const set = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
    let value = append ? el.value + text : text;
    if (el.maxLength >= 0) value = value.slice(0, el.maxLength);
    set.call(el, value);
  } else if (el.isContentEditable) {
    if (append) el.append(text);
    else el.textContent = text;
  } else return "Expected an editable text field";
  el.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      composed: true,
      inputType: "insertText",
      data: text,
    }),
  );
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
export const fillScript = "return (" + fillText.toString() + ")(...arguments)";

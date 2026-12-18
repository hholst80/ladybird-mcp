// Page helpers are serialized and executed by WebDriver.
function mouseParent(element: Element) {
  return Object.getOwnPropertyDescriptor(
    Node.prototype,
    "parentElement",
  )!.get!.call(element) as HTMLElement | null;
}

function mouseMatches(element: Element | null, selectors: string) {
  return !!element && Element.prototype.matches.call(element, selectors);
}

function mouseAssignedSlot(element: Element) {
  return Object.getOwnPropertyDescriptor(
    Element.prototype,
    "assignedSlot",
  )!.get!.call(element) as HTMLSlotElement | null;
}

function mouseShadowRoot(element: Element) {
  return Object.getOwnPropertyDescriptor(
    Element.prototype,
    "shadowRoot",
  )!.get!.call(element);
}

function mouseHit(x: number, y: number) {
  let hit = document.elementFromPoint(x, y);
  // Document.elementFromPoint stops at a shadow host. Descend through every
  // accessible shadow root so a hosted frame cannot receive unchecked input.
  while (hit && mouseShadowRoot(hit)) {
    const inner = mouseShadowRoot(hit).elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

function mouseUnverifiableShadowHost(hit: Element) {
  // localName is namespace-independent and retains the parser's normalized
  // spelling. tagName is uppercase in HTML but not in XHTML and may include a
  // namespace prefix, neither of which determines shadow-host eligibility.
  const localName = hit.localName.toLowerCase();
  const canHostShadow =
    hit.namespaceURI === "http://www.w3.org/1999/xhtml" &&
    (/^(article|aside|blockquote|body|div|footer|h1|h2|h3|h4|h5|h6|header|main|nav|p|section|span)$/.test(
      localName,
    ) ||
      localName.includes("-"));
  return canHostShadow && !mouseShadowRoot(hit);
}

function mouseFileControl(hit: Element) {
  let current: Element | null = hit;
  while (current) {
    if (mouseMatches(current, "input[type=file]")) return true;
    if (
      mouseMatches(current, "label") &&
      mouseMatches((current as HTMLLabelElement).control, "input[type=file]")
    )
      return true;
    const assigned = mouseAssignedSlot(current);
    if (assigned) current = assigned;
    else if (mouseParent(current)) current = mouseParent(current);
    else {
      const root: Node = Node.prototype.getRootNode.call(current);
      current = root instanceof ShadowRoot ? root.host : null;
    }
  }
  return false;
}

function mouseContains(element: Element, hit: Element) {
  let current: Element | null = hit;
  while (current) {
    if (current === element) return true;
    const assigned = mouseAssignedSlot(current);
    if (assigned) current = assigned;
    else if (mouseParent(current)) current = mouseParent(current);
    else {
      const root: Node = Node.prototype.getRootNode.call(current);
      current = root instanceof ShadowRoot ? root.host : null;
    }
  }
  return false;
}

type MousePoint = { x: number; y: number };
type MouseHitPoint = MousePoint & { hit: Element };
type MousePointResult = MouseHitPoint | { error: string };

function mouseCandidates(element: Element) {
  const points: MousePoint[] = [];
  const seen = new Set<string>();
  const add = (x: number, y: number) => {
    const key = `${x},${y}`;
    if (!seen.has(key)) {
      seen.add(key);
      points.push({ x, y });
    }
  };
  for (const rect of Array.from(element.getClientRects())) {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(innerWidth, rect.right);
    const bottom = Math.min(innerHeight, rect.bottom);
    const minX = Math.ceil(left);
    const maxX = Math.ceil(right) - 1;
    const minY = Math.ceil(top);
    const maxY = Math.ceil(bottom) - 1;
    if (minX > maxX || minY > maxY) continue;
    const xs = [0.5, 0, 1, 0.25, 0.75].map((ratio) =>
      Math.round(minX + (maxX - minX) * ratio),
    );
    const ys = [0.5, 0, 1, 0.25, 0.75].map((ratio) =>
      Math.round(minY + (maxY - minY) * ratio),
    );
    for (const x of xs) for (const y of ys) add(x, y);
  }
  return points;
}

function mouseFindPoint(element: Element): MousePointResult {
  let frame = false;
  let uncertain = false;
  let covered = false;
  for (const point of mouseCandidates(element)) {
    const hit = mouseHit(point.x, point.y);
    if (mouseMatches(hit, "iframe,frame,object,embed")) {
      frame = true;
      continue;
    }
    if (!hit || !mouseContains(element, hit)) {
      covered = true;
      continue;
    }
    if (mouseUnverifiableShadowHost(hit)) {
      uncertain = true;
      continue;
    }
    if (mouseFileControl(hit))
      return { error: "File inputs must use browser_upload, not native input" };
    if (mouseMatches(hit, "input[type=range]"))
      return { error: "Ladybird range controls require keyboard input" };
    return { ...point, hit };
  }
  if (frame) return { error: "Mouse input would enter a descendant frame" };
  if (uncertain)
    return {
      error:
        "Mouse target could conceal a closed shadow frame; use browser_execute for a deliberate action",
    };
  if (covered)
    return { error: "The referenced element is covered by another element" };
  return { error: "The mouse target has no visible, unclipped intersection" };
}

function mouseLocate(element: Element, scroll: boolean): MousePointResult {
  const initial = mouseFindPoint(element);
  if (!("error" in initial) || !scroll) return initial;
  // A descendant frame, file control or range is a definite rejection, not a
  // reason to scroll the page. Other failures may be an offscreen fragment.
  if (/descendant frame|browser_upload|range controls/.test(initial.error))
    return initial;
  element.scrollIntoView({
    behavior: "instant",
    block: "nearest",
    inline: "nearest",
  });
  return mouseFindPoint(element);
}

export function mouseGeometry(source: Element, target?: Element) {
  // The browser already applies containing blocks, overflow, transforms and
  // viewport clipping in elementFromPoint. Sample exposed points instead of
  // maintaining a second, inevitably divergent implementation of CSS layout.
  let sourceCenter = mouseLocate(source, true);
  if ("error" in sourceCenter) return sourceCenter;
  if (!target) return { source: sourceCenter, target: null };
  let targetCenter = mouseLocate(target, true);
  if ("error" in targetCenter) return targetCenter;

  // Scrolling the destination can move the source. Recheck both without
  // further scrolling so the returned coordinates describe one viewport.
  sourceCenter = mouseFindPoint(source);
  if ("error" in sourceCenter) {
    sourceCenter = mouseLocate(source, true);
    if ("error" in sourceCenter) return sourceCenter;
  }
  targetCenter = mouseFindPoint(target);
  if ("error" in targetCenter) return targetCenter;
  return { source: sourceCenter, target: targetCenter };
}

export function mousePath(
  points: { x: number; y: number }[],
  contextToken: string,
  target?: Element,
) {
  if ((window as any).__ladybirdMcpContext !== contextToken)
    return { error: "The drag document changed during pointer input" };
  let skip = false;
  for (const point of points) {
    const hit = mouseHit(point.x, point.y);
    if (mouseMatches(hit, "iframe,frame,object,embed"))
      return { error: "Drag path would enter a descendant frame" };
    if (target && (!hit || !mouseContains(target, hit)))
      return {
        error: "Drag destination moved before final pointer positioning",
      };
    if (hit && mouseFileControl(hit))
      return { error: "File inputs must use browser_upload, not native input" };
    if (mouseMatches(hit, "input[type=range]"))
      return { error: "Ladybird range controls require keyboard input" };
    if (hit && mouseUnverifiableShadowHost(hit)) skip = true;
  }
  // Aggregate checks must keep looking for a definite frame after an uncertain
  // point; otherwise pointerDown could precede the frame error unnecessarily.
  return skip ? { skip: true } : { safe: true };
}

export function keyboardFocus(token?: string) {
  let active = document.activeElement;
  while (active && mouseShadowRoot(active)?.activeElement)
    active = mouseShadowRoot(active).activeElement;
  return {
    changed:
      token !== undefined && (window as any).__ladybirdMcpContext !== token,
    focused: document.hasFocus(),
    frame: !!mouseMatches(active, "iframe,frame,object,embed"),
    file: !!mouseMatches(active, "input[type=file]"),
    unverifiable:
      !!active &&
      (active !== document.body || mouseMatches(active, ":focus-within")) &&
      mouseUnverifiableShadowHost(active),
  };
}

export function checkDragMove(
  points: { x: number; y: number }[],
  contextToken: string,
  target?: Element,
) {
  const initial = mousePath(points, contextToken, target);
  if (initial.error || initial.skip) return initial;
  const routing = checkDragPointer();
  if (routing.error) return routing;
  // Hit test last in the same synchronous script, after capture verification.
  return mousePath(points, contextToken, target);
}

export function prepareDragPointer() {
  const w = window as any;
  w.__ladybirdMcpDragPointer?.cleanup();
  const state: any = { captured: false, pointerId: -1, timer: 0 };
  state.listener = (event: PointerEvent) => {
    if (event.isTrusted) state.pointerId = event.pointerId;
  };
  // Observe API calls directly, including deferred events and closed shadows.
  state.set = Element.prototype.setPointerCapture;
  state.release = Element.prototype.releasePointerCapture;
  state.has = Element.prototype.hasPointerCapture;
  state.shadowRoot = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "shadowRoot",
  )!.get;
  state.wrapper = function (this: Element, id: number) {
    const result = state.set.call(this, id);
    state.pointerId = id;
    state.captured = this.hasPointerCapture(id);
    state.captureElement = state.captured ? this : undefined;
    return result;
  };
  state.releaseWrapper = function (this: Element, id: number) {
    const result = state.release.call(this, id);
    if (state.captureElement === this)
      state.captured = this.hasPointerCapture(id);
    return result;
  };
  state.capture = (event: PointerEvent) => {
    if (!event.isTrusted) return;
    state.pointerId = event.pointerId;
    state.captured = true;
  };
  state.releaseEvent = (event: PointerEvent) => {
    if (event.isTrusted) state.captured = false;
  };
  Element.prototype.setPointerCapture = state.wrapper;
  Element.prototype.releasePointerCapture = state.releaseWrapper;
  state.cleanup = () => {
    window.clearTimeout(state.timer);
    window.removeEventListener("pointerdown", state.listener, true);
    window.removeEventListener("pointermove", state.listener, true);
    for (const target of [window, document]) {
      target.removeEventListener("gotpointercapture", state.capture, true);
      target.removeEventListener(
        "lostpointercapture",
        state.releaseEvent,
        true,
      );
    }
    if (Element.prototype.setPointerCapture === state.wrapper)
      Element.prototype.setPointerCapture = state.set;
    if (Element.prototype.releasePointerCapture === state.releaseWrapper)
      Element.prototype.releasePointerCapture = state.release;
    if (w.__ladybirdMcpDragPointer === state) delete w.__ladybirdMcpDragPointer;
  };
  window.addEventListener("pointerdown", state.listener, true);
  window.addEventListener("pointermove", state.listener, true);
  for (const target of [window, document]) {
    target.addEventListener("gotpointercapture", state.capture, true);
    target.addEventListener("lostpointercapture", state.releaseEvent, true);
  }
  w.__ladybirdMcpDragPointer = state;
  // Cancellation may prevent WebDriver cleanup; expire only local wrappers.
  state.timer = window.setTimeout(state.cleanup, 60000);
  return true;
}

export function cleanupDragPointer() {
  (window as any).__ladybirdMcpDragPointer?.cleanup();
  return true;
}

export function checkDragPointer() {
  const state = (window as any).__ladybirdMcpDragPointer;
  if (state?.captured && state.captureElement && state.pointerId >= 0)
    state.captured = state.has.call(state.captureElement, state.pointerId);
  let error = !state
    ? "The drag pointer state could not be verified"
    : state.pointerId < 0
      ? "The drag pointer ID could not be verified"
      : state.captured
        ? "The drag pointer is captured by an element"
        : "";
  if (state && !error) {
    const roots: (Document | ShadowRoot)[] = [document];
    while (roots.length && !error) {
      const root = roots.pop()!;
      for (const element of Array.from(root.querySelectorAll("*"))) {
        // Named form controls can shadow direct method access.
        if (state.has.call(element, state.pointerId)) {
          error = "The drag pointer is captured by an element";
          break;
        }
        const shadowRoot = state.shadowRoot.call(element);
        if (shadowRoot) roots.push(shadowRoot);
      }
    }
  }
  return error ? { error } : { safe: true };
}

export function preparePointerPress(
  target: Element,
  x: number,
  y: number,
  expectedHit?: Element,
  doubleToken?: string,
  requireSameHit = true,
) {
  const hit = mouseHit(x, y);
  let error = "";
  if (mouseMatches(hit, "iframe,frame,object,embed"))
    error = "Mouse input would enter a descendant frame";
  else if (!hit || !mouseContains(target, hit))
    error = "Mouse target moved before pointer down";
  else if (expectedHit && hit !== expectedHit)
    error = "Mouse target changed during hover";
  else if (mouseUnverifiableShadowHost(hit))
    error =
      "Mouse target could conceal a closed shadow frame; use browser_execute for a deliberate action";
  else if (mouseFileControl(hit))
    error = "File inputs must use browser_upload, not native input";
  else if (mouseMatches(hit, "input[type=range]"))
    error = "Ladybird range controls require keyboard input";
  const w = window as any;
  const doubleState = w.__ladybirdMcpDoubleClick;
  if (!error && doubleToken) {
    if (!doubleState || doubleState.token !== doubleToken)
      error = "The double-click state could not be verified";
    else if (doubleState.hit && doubleState.hit !== hit)
      error = "Double-click target changed after the first click";
    else doubleState.hit = hit;
  }
  const state = w.__ladybirdMcpDragPointer;
  if (!error && !state) error = "The pointer state could not be verified";
  if (!error) {
    state.pressHit = hit;
    state.requireSameHit = requireSameHit;
  }
  return error ? { error } : { safe: true };
}

export function finishDragPointer(target?: Element, x?: number, y?: number) {
  const state = (window as any).__ladybirdMcpDragPointer;
  const pressHit = state?.pressHit;
  const requireSameHit = state?.requireSameHit;
  let error = checkDragPointer().error || "";
  state?.cleanup();
  // Hit test last in the same synchronous script, after every capture check.
  if (!error && target !== undefined && x !== undefined && y !== undefined) {
    const hit = mouseHit(x, y);
    if (mouseMatches(hit, "iframe,frame,object,embed"))
      error = "Mouse input would enter a descendant frame";
    else if (!hit || !mouseContains(target, hit))
      error = "Drag destination moved before pointer release";
    else if (requireSameHit && hit !== pressHit)
      error = "Pointer target changed between press and release";
    else if (mouseUnverifiableShadowHost(hit))
      error =
        "Drag destination could conceal a closed shadow frame; use browser_execute for a deliberate action";
    else if (mouseFileControl(hit))
      error = "File inputs must use browser_upload, not native input";
    else if (mouseMatches(hit, "input[type=range]"))
      error = "Ladybird range controls require keyboard input";
  }
  return error ? { error } : { safe: true };
}

export function prepareClickNavigation() {
  const w = window as any;
  w.__ladybirdMcpClickNavigation?.cleanup();
  const state: any = { started: false, finished: false };
  state.start = () => {
    state.started = true;
    state.finished = false;
  };
  state.finish = () => {
    state.finished = true;
  };
  state.cleanup = () => {
    window.clearTimeout(state.timer);
    w.navigation?.removeEventListener("navigate", state.start);
    w.navigation?.removeEventListener("navigatesuccess", state.finish);
    w.navigation?.removeEventListener("navigateerror", state.finish);
    if (w.__ladybirdMcpClickNavigation === state)
      delete w.__ladybirdMcpClickNavigation;
  };
  // Unlike beforeunload, these events distinguish a committed navigation from
  // a cancelled navigation or a 204 response which retains this document.
  w.navigation?.addEventListener("navigate", state.start);
  w.navigation?.addEventListener("navigatesuccess", state.finish);
  w.navigation?.addEventListener("navigateerror", state.finish);
  w.__ladybirdMcpClickNavigation = state;
  state.timer = window.setTimeout(state.cleanup, 60000);
  return true;
}

export function clickNavigationState(token: string) {
  const w = window as any;
  const same = w.__ladybirdMcpContext === token;
  const state = w.__ladybirdMcpClickNavigation;
  const ready = document.readyState === "complete";
  if (same && (!state?.started || state.finished)) state?.cleanup();
  return {
    same,
    ready,
    started: !!state?.started,
    finished: !!state?.finished,
  };
}

export function prepareDoubleClick(element: Element, token: string) {
  const w = window as any;
  w.__ladybirdMcpDoubleClick?.cleanup();
  const state: any = { token, element, count: 0, timer: 0 };
  const containsTarget = (event: Event) =>
    event.target === element ||
    (event.target instanceof Node && element.contains(event.target));
  state.listener = (event: Event) => {
    if (event.isTrusted && containsTarget(event)) state.count++;
  };
  state.cleanup = () => {
    if (state.cleaned) return;
    state.cleaned = true;
    window.clearTimeout(state.timer);
    element.ownerDocument.removeEventListener("dblclick", state.listener, true);
    if (w.__ladybirdMcpDoubleClick === state) delete w.__ladybirdMcpDoubleClick;
  };
  element.ownerDocument.addEventListener("dblclick", state.listener, true);
  w.__ladybirdMcpDoubleClick = state;
  state.timer = window.setTimeout(state.cleanup, 60000);
  return true;
}

export function finishDoubleClick(token: string) {
  const w = window as any;
  const state = w.__ladybirdMcpDoubleClick;
  if (!state || state.token !== token) return { nativeCount: 0 };
  const nativeCount = state.count;
  state.cleanup();
  // Never synthesize a second event: page capture handlers can legitimately
  // hide a native event from this observer after they have already handled it.
  return { nativeCount };
}

const mouseHitHelpers =
  mouseParent.toString() +
  ";" +
  mouseMatches.toString() +
  ";" +
  mouseAssignedSlot.toString() +
  ";" +
  mouseShadowRoot.toString() +
  ";" +
  mouseHit.toString() +
  ";" +
  mouseUnverifiableShadowHost.toString() +
  ";" +
  mouseFileControl.toString() +
  ";" +
  mouseContains.toString() +
  ";";
export const mouseGeometryScript =
  mouseHitHelpers +
  mouseCandidates.toString() +
  ";" +
  mouseFindPoint.toString() +
  ";" +
  mouseLocate.toString() +
  ";return (" +
  mouseGeometry.toString() +
  ")(...arguments)";
export const mousePathScript =
  mouseHitHelpers + "return (" + mousePath.toString() + ")(...arguments)";
export const keyboardFocusScript =
  mouseParent.toString() +
  ";" +
  mouseMatches.toString() +
  ";" +
  mouseShadowRoot.toString() +
  ";" +
  mouseUnverifiableShadowHost.toString() +
  ";return (" +
  keyboardFocus.toString() +
  ")(...arguments)";
export const prepareDragPointerScript =
  "return (" + prepareDragPointer.toString() + ")(...arguments)";
export const cleanupDragPointerScript =
  "return (" + cleanupDragPointer.toString() + ")()";
export const checkDragMoveScript =
  mouseHitHelpers +
  checkDragPointer.toString() +
  ";" +
  mousePath.toString() +
  ";return (" +
  checkDragMove.toString() +
  ")(...arguments)";
export const preparePointerPressScript =
  mouseHitHelpers +
  "return (" +
  preparePointerPress.toString() +
  ")(...arguments)";
export const finishDragPointerScript =
  mouseHitHelpers +
  checkDragPointer.toString() +
  ";return (" +
  finishDragPointer.toString() +
  ")(...arguments)";
export const prepareClickNavigationScript =
  "return (" + prepareClickNavigation.toString() + ")()";
export const clickNavigationStateScript =
  "return (" + clickNavigationState.toString() + ")(...arguments)";
export const prepareDoubleClickScript =
  "return (" + prepareDoubleClick.toString() + ")(...arguments)";
export const finishDoubleClickScript =
  "return (" + finishDoubleClick.toString() + ")(...arguments)";

import { randomUUID } from "node:crypto";
import { WebDriverError, type Driver } from "./driver.js";

export type DialogRecord = {
  type: "alert" | "confirm" | "prompt";
  message: string;
  answer: "shown" | "cancelled";
};

// Runs in the page. The token and descriptors make cleanup operation-specific.
export function installDialogGuard(token: string) {
  const key = "__ladybirdMcpDialogGuard";
  const w = window as any;
  const replaced = w[key]?.token;
  w[key]?.restore();
  const names = ["alert", "confirm", "prompt"];
  const state: any = {
    token,
    descriptors: Object.create(null),
    originals: Object.create(null),
    wrappers: Object.create(null),
    events: [],
    timer: 0,
  };
  const record = (type: string, message: unknown, answer: string) => {
    if (state.events.length < 20)
      state.events.push({
        type,
        message: String(message ?? "").slice(0, 1000),
        answer,
      });
    else if (state.events.length === 20)
      state.events.push({
        type: "alert",
        message: "Additional dialogs were not recorded",
        answer: "cancelled",
      });
  };
  state.restore = () => {
    if (state.restored) return;
    state.restored = true;
    window.clearTimeout(state.timer);
    for (const name of names) {
      try {
        if (w[name] !== state.wrappers[name]) continue;
        const descriptor = state.descriptors[name];
        if (descriptor) Object.defineProperty(window, name, descriptor);
        else delete w[name];
      } catch {
        // A page-defined throwing getter must not prevent other restorations.
      }
    }
    if (w[key] === state) delete w[key];
  };
  let activeName = names[0];
  try {
    for (const name of names) {
      activeName = name;
      const descriptor = Object.getOwnPropertyDescriptor(window, name);
      state.descriptors[name] = descriptor;
      state.originals[name] = w[name];
      // Bound application functions also stringify as native code, but their
      // names start with "bound" rather than the native dialog's lowercase name.
      if (
        typeof state.originals[name] !== "function" ||
        state.originals[name].name !== name ||
        !/^function\s+[A-Za-z_$][\w$]*\(\s*\)\s*\{\s*\[native code\]\s*\}$/.test(
          Function.prototype.toString.call(state.originals[name]),
        )
      ) {
        // Page-defined functions may implement dialogs without native UI.
        // Leave their application behavior intact instead of suppressing it.
        state.wrappers[name] = state.originals[name];
        continue;
      }
      state.wrappers[name] = (...args: unknown[]) => {
        // A page may have retained the wrapper in a timer callback. After cleanup
        // it must behave exactly like the original native function.
        if (state.restored) return state.originals[name].apply(window, args);
        if (name === "alert") {
          record("alert", args[0], "shown");
          return undefined;
        }
        record(name, args[0], "cancelled");
        return name === "confirm" ? false : null;
      };
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: descriptor?.enumerable ?? false,
        writable: true,
        value: state.wrappers[name],
      });
    }
  } catch {
    state.restore();
    return {
      error: `Could not install dialog protection for ${activeName}()`,
      replaced,
    };
  }
  w[key] = state;
  // A cancelled WebDriver operation cannot issue a cleanup command.
  state.timer = window.setTimeout(state.restore, 60000);
  return { token, replaced };
}

export function restoreDialogGuard(token: string) {
  const w = window as any;
  const state = w.__ladybirdMcpDialogGuard;
  if (!state || state.token !== token) return { events: [], found: false };
  const events = state.events;
  state.restore();
  return { events, found: true };
}

export const installDialogScript =
  "return (" + installDialogGuard.toString() + ")(...arguments)";
export const restoreDialogScript =
  "return (" + restoreDialogGuard.toString() + ")(...arguments)";

// Tokens are tried only in the current browsing context. A token that is not
// found there may still belong to another tab, frame or asynchronous document.
const pendingGuardTokens = new Map<string, number>();
export async function restorePendingDialogGuard(d: Driver) {
  for (const [token, expires] of [...pendingGuardTokens]) {
    // Allow one extra second for the in-page 60-second restoration timer.
    if (expires <= Date.now()) {
      pendingGuardTokens.delete(token);
      continue;
    }
    const restored = await d.script(restoreDialogScript, token);
    if (restored?.found) pendingGuardTokens.delete(token);
  }
}

export async function withDialogGuard<T>(
  d: Driver,
  action: () => Promise<T>,
): Promise<{ value: T; events: DialogRecord[]; nativeDialog: boolean }> {
  const token = randomUUID();
  const installed = await d.script(installDialogScript, token);
  if (installed?.replaced) pendingGuardTokens.delete(installed.replaced);
  if (installed?.error) throw Error(installed.error);
  pendingGuardTokens.set(token, Date.now() + 61000);
  let value: T | undefined;
  let actionError: unknown;
  let nativeDialog = false;
  try {
    value = await action();
  } catch (error) {
    // An alert that interrupts the action itself is an unconfirmed action,
    // not a successful result. Only cleanup may set nativeDialog.
    actionError = error;
  }
  // Do not dispatch cleanup after cancellation. The in-page expiry and the next
  // guarded action reconcile the old wrapper without violating cancellation.
  if (d.operation?.aborted) {
    if (actionError) throw actionError;
    d.operation.throwIfAborted();
  }
  let events: DialogRecord[] = [];
  if (!nativeDialog)
    try {
      const restored = await d.script(restoreDialogScript, token);
      events = restored?.events ?? [];
      pendingGuardTokens.delete(token);
    } catch (cleanupError) {
      if (
        cleanupError instanceof WebDriverError &&
        cleanupError.code === "unexpected alert open"
      )
        nativeDialog = true;
      else if (
        cleanupError instanceof WebDriverError &&
        cleanupError.code === "no such window"
      )
        pendingGuardTokens.delete(token);
      else if (!actionError) throw cleanupError;
    }
  if (actionError) {
    if (events.length)
      throw Error(`${actionError}; Dialogs: ${dialogSummary(events)}`);
    throw actionError;
  }
  return { value: value as T, events, nativeDialog };
}

export function dialogCleanupFailure(error: unknown) {
  if (!(error instanceof WebDriverError)) return undefined;
  if (error.code === "unexpected alert open") return "deferred" as const;
  if (error.code === "no such window") return "closed" as const;
  return undefined;
}

export function dialogSummary(events: DialogRecord[]) {
  let summary = "";
  let truncated = false;
  for (const event of events) {
    const entry = `${event.type}(${JSON.stringify(event.message)}): ${event.answer}`;
    const candidate = summary + (summary ? "; " : "") + entry;
    if (candidate.length > 40000) {
      truncated = true;
      break;
    }
    summary = candidate;
  }
  if (truncated) summary += (summary ? "; " : "") + "Dialog summary truncated.";
  return summary;
}

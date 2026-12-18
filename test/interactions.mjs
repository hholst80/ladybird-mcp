import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { connect, openPage } from "./client.mjs";

async function fixture(t, routes, env = {}) {
  const http = createServer((req, res) => {
    const route = routes[req.url];
    if (!route) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    const body = typeof route === "string" ? route : route.body;
    res.setHeader(
      "Content-Type",
      typeof route === "string"
        ? "text/html; charset=utf-8"
        : route.type || "text/html; charset=utf-8",
    );
    res.end(body);
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  const session = await connect(t, env);
  return { url: "http://127.0.0.1:" + http.address().port, ...session };
}

function ref(page, role, name) {
  const row = page.rows.find((row) =>
    row.includes(`${role} ${JSON.stringify(name)}`),
  );
  assert.ok(row, `Missing ${role} ${name} in ${JSON.stringify(page.rows)}`);
  return row.match(/\[(e\d+)\]/)[1];
}

async function snapshot(call) {
  return JSON.parse(await call("snapshot"));
}

async function expectCancelledOrNative(call, result, message) {
  assert.doesNotMatch(result, /accepted/);
  if (/cancelled/.test(result)) return;
  for (let attempt = 0; attempt < 40; attempt++) {
    const native = await call("dialog");
    if (native !== "No dialog is open.") {
      assert.deepEqual(JSON.parse(native), { message });
      await call("dialog", { action: "dismiss" });
      return;
    }
    await delay(50);
  }
  throw Error(`No cancelled or native dialog reported for ${message}`);
}

async function readyRef(call, role, name) {
  let lastPage;
  for (let attempt = 0; attempt < 50; attempt++) {
    const page = (lastPage = await snapshot(call));
    if (
      page.rows.some((row) => row.includes(`${role} ${JSON.stringify(name)}`))
    )
      return ref(page, role, name);
    await delay(100);
  }
  throw Error(
    `Timed out waiting for ${role} ${name}: ${JSON.stringify(lastPage)}`,
  );
}

async function expectTabClosed(call, id) {
  let ids = [];
  for (let attempt = 0; attempt < 50; attempt++) {
    ids = JSON.parse(await call("list_tabs")).ids;
    if (!ids.includes(id)) return;
    await delay(50);
  }
  assert.fail(`Tab ${id} is still open: ${JSON.stringify(ids)}`);
}

test("frames control the real WebDriver context and invalidate refs", async (t) => {
  const { url, call } = await fixture(t, {
    "/frame": `<title>Frames</title><button>Top</button><iframe title="Outer" src="/outer"></iframe>`,
    "/outer": `<title>Outer document</title><p>Outer text</p><iframe title="Inner" src="/inner"></iframe>`,
    "/inner": `<title>Inner document</title><label>Code<input id="code" oninput="document.querySelector('p').textContent='Code '+this.value"></label><p></p>`,
  });
  await openPage(call, url + "/frame");
  await call("wait_for", { text: "Top" });
  let page = await snapshot(call);
  const top = ref(page, "button", "Top");
  await call("frame", { action: "enter", ref: ref(page, "frame", "Outer") });
  await call("wait_for", { text: "Outer text" });
  page = await snapshot(call);
  assert.equal(page.frame, "Outer");
  assert.match(page.text, /Outer text/);
  await call("frame", { action: "enter", ref: ref(page, "frame", "Inner") });
  await call("wait_for", { text: "Code" });
  page = await snapshot(call);
  assert.equal(page.frame, "Outer > Inner");
  await call("type", { ref: ref(page, "textbox", "Code"), text: "A7" });
  await call("wait_for", { text: "Code A7" });
  await assert.rejects(call("type", { ref: top, text: "x" }), /stale|unknown/i);
  assert.deepEqual(JSON.parse(await call("frame", { action: "exit" })), {
    frame: "Outer",
  });
  page = await snapshot(call);
  const tabs = JSON.parse(await call("list_tabs"));
  assert.equal(tabs.tabs[0].lastSeen.title, "Frames");
  assert.equal(tabs.tabs[0].lastSeen.url, url + "/frame");
  await assert.rejects(
    call("select_tab", { id: "missing" }),
    /no such window/i,
  );
  page = await snapshot(call);
  assert.equal(page.frame, "Outer");
  await call("frame", {
    action: "enter",
    ref: ref(page, "frame", "Inner"),
  });
  assert.deepEqual(JSON.parse(await call("frame", { action: "top" })), {
    frame: null,
  });
  page = await snapshot(call);
  assert.equal(page.frame, undefined);
  await call("frame", { action: "enter", ref: ref(page, "frame", "Outer") });
  await call("back");
  page = await snapshot(call);
  assert.equal(page.frame, undefined);
  await openPage(call, url + "/frame");
  await call("wait_for", { text: "Top" });
  page = await snapshot(call);
  await call("frame", { action: "enter", ref: ref(page, "frame", "Outer") });
  await openPage(call, url + "/frame");
  page = await snapshot(call);
  assert.equal(page.frame, undefined);
  assert.match(page.text, /Top/);
});

test("click waits for a delayed link navigation", async (t) => {
  const http = createServer((req, res) => {
    if (req.url === "/empty") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const body =
      req.url === "/next"
        ? "<title>Arrived</title>Next"
        : '<a href="/next">Next</a><a href="/empty">Empty</a>';
    setTimeout(() => res.end(body), req.url === "/next" ? 800 : 0);
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => http.close());
  const { call } = await connect(t);
  const url = "http://127.0.0.1:" + http.address().port;
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "link", "Next") });
  const page = await snapshot(call);
  assert.equal(page.url, url + "/next");
  assert.equal(page.title, "Arrived");
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "link", "Empty") });
  assert.equal((await snapshot(call)).url, url + "/");
});

test("completed click reports a native dialog on its destination", async (t) => {
  const { url, call } = await fixture(t, {
    "/": '<a href="/next">Dialog destination</a>',
    "/next": `<script>alert('Destination alert')</script><button onclick="document.title='after dialog'">After</button>`,
  });
  await openPage(call, url);
  const result = await call("click", {
    ref: await readyRef(call, "link", "Dialog destination"),
  });
  assert.match(result, /^Clicked\./);
  assert.match(result, /native dialog.*browser_dialog/);
  assert.deepEqual(JSON.parse(await call("dialog")), {
    message: "Destination alert",
  });
  await call("dialog", { action: "dismiss" });
  await call("click", { ref: await readyRef(call, "button", "After") });
  const page = await snapshot(call);
  assert.equal(page.url, url + "/next");
  assert.equal(page.title, "after dialog");
});

test("native input rejects file controls in favor of browser_upload", async (t) => {
  const { url, call } = await fixture(t, {
    "/": '<input id="attachment" type="file" aria-label="Attachment"><label for="attachment" tabindex="0">External file</label><label tabindex="0">Choose file<input type="file"></label><div id="keyhost"></div><script>keyhost.attachShadow({mode:"open"}).innerHTML="<input type=file>"</script>',
  });
  await openPage(call, url);
  const attachment = await readyRef(call, "file", "Attachment");
  await assert.rejects(call("click", { ref: attachment }), /browser_upload/);
  await assert.rejects(
    call("mouse", { action: "right_click", ref: attachment }),
    /browser_upload/,
  );
  await assert.rejects(
    call("click", { ref: await readyRef(call, "label", "External file") }),
    /browser_upload/,
  );
  await assert.rejects(
    call("click", { ref: await readyRef(call, "label", "Choose file") }),
    /browser_upload/,
  );
  await call("execute", {
    script: "document.querySelector('#attachment').focus(); return null",
  });
  await assert.rejects(call("press_key", { key: "Enter" }), /browser_upload/);
  await call("execute", {
    script:
      "document.querySelector('#keyhost').shadowRoot.querySelector('input').focus(); return null",
  });
  await assert.rejects(call("press_key", { key: "Space" }), /browser_upload/);
});

test("native input rejects file labels through assigned slots", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div id="host"><strong tabindex="0">Slotted file</strong></div><script>
      host.attachShadow({mode:'open'}).innerHTML='<label><slot></slot><input type=file style="display:none"></label>';
      host.shadowRoot.querySelector('input').onclick=event=>{document.title='file opened';event.preventDefault()};
    </script>`,
  });
  await openPage(call, url);
  const target = await readyRef(call, "strong", "Slotted file");
  await assert.rejects(call("click", { ref: target }), /browser_upload/);
  await assert.rejects(
    call("mouse", { action: "right_click", ref: target }),
    /browser_upload/,
  );
  assert.notEqual((await snapshot(call)).title, "file opened");
});

test("guarded and native dialogs recover without hanging the session", async (t) => {
  const page = `<title>Dialogs</title><p></p>
    <button id="confirm">Confirm</button>
    <button id="prompt">Prompt</button>
    <button id="alert">Alert</button>
    <button id="delayed">Delayed</button>
    <button id="native-confirm">Native confirm</button>
    <button id="async">Async confirm</button>
    <button id="nested">Nested</button><input id="nested-input">
    <input id="microtask-input" aria-label="Microtask"><input id="retained-input" aria-label="Retained">
    <form id="protected"><button>Submit protected</button></form>
    <button id="async-event">Async event</button><button id="async-target">Async target</button>
    <button id="async-focus">Async focus</button><input id="focus-target">
    <a id="navigate" href="/destination">Navigate</a>
    <script>
      const output = document.querySelector('p');
      document.addEventListener('click', event => {
        if (event.target.id === 'confirm')
          output.textContent = window.confirm('Continue?') ? 'confirmed' : 'cancelled';
      });
      document.querySelector('#prompt').onclick = () => output.textContent = String(window.prompt('Value?', 'fallback'));
      document.querySelector('#alert').onclick = () => { window.alert('Notice'); output.textContent = 'alert shown'; };
      document.querySelector('#delayed').onclick = () => setTimeout(() => window.alert('Later'), 200);
      document.querySelector('#native-confirm').onclick = () => setTimeout(() => output.textContent = window.confirm('Native choice') ? 'native accepted' : 'native cancelled', 200);
      document.querySelector('#async').onclick = () => setTimeout(() => window.confirm('Async?'), 0);
      document.querySelector('#nested').onclick = () => {
        document.querySelector('#nested-input').focus();
        output.textContent = window.confirm('Nested?') ? 'nested accepted' : 'nested cancelled';
      };
      document.querySelector('#microtask-input').oninput = () => Promise.resolve().then(() => output.textContent = window.confirm('Microtask?') ? 'microtask accepted' : 'microtask cancelled');
      document.querySelector('#retained-input').oninput = () => setTimeout(window.alert, 200, 'Retained');
      document.querySelector('#protected').onsubmit = event => {
        event.preventDefault();
        output.textContent = window.confirm('Submit?') ? 'submitted' : 'submit cancelled';
      };
      document.querySelector('#async-event').onclick = () => setTimeout(() => document.querySelector('#async-target').click(), 0);
      document.querySelector('#async-target').onclick = () => output.textContent = window.confirm('Async event?') ? 'async accepted' : 'async cancelled';
      document.querySelector('#async-focus').onclick = () => setTimeout(() => document.querySelector('#focus-target').focus(), 0);
      document.querySelector('#focus-target').onfocus = () => output.textContent = window.confirm('Focus?') ? 'focus accepted' : 'focus cancelled';
    </script>`;
  const { url, call } = await fixture(t, {
    "/": page,
    "/destination": "<title>Destination</title>Arrived",
  });
  await openPage(call, url);
  await call("wait_for", { text: "Confirm" });
  const view = await snapshot(call);
  const confirm = ref(view, "button", "Confirm");
  const prompt = ref(view, "button", "Prompt");
  const alert = ref(view, "button", "Alert");
  const delayed = ref(view, "button", "Delayed");
  const nested = ref(view, "button", "Nested");
  const submit = ref(view, "button", "Submit protected");
  const asyncEvent = ref(view, "button", "Async event");
  const asyncFocus = ref(view, "button", "Async focus");
  const microtask = ref(view, "textbox", "Microtask");
  const retained = ref(view, "textbox", "Retained");
  const cancelled = await call("click", { ref: confirm });
  assert.match(cancelled, /confirm.*cancelled/);
  await call("wait_for", { text: "cancelled" });
  const answered = await call("click", { ref: prompt });
  assert.match(answered, /prompt.*cancelled/);
  await call("wait_for", { text: "null" });
  const noticed = await call("click", { ref: alert });
  assert.match(noticed, /Notice/);
  await call("wait_for", { text: "alert shown" });
  const nestedResult = await call("click", {
    ref: nested,
  });
  assert.match(nestedResult, /confirm.*cancelled/);
  await call("wait_for", { text: "nested cancelled" });
  const submitResult = await call("click", {
    ref: submit,
  });
  assert.match(submitResult, /confirm.*cancelled/);
  await call("wait_for", { text: "submit cancelled" });
  const microtaskResult = await call("type", {
    ref: microtask,
    text: "x",
  });
  await expectCancelledOrNative(call, microtaskResult, "Microtask?");
  await call("wait_for", { text: "microtask cancelled" });
  await call("type", { ref: retained, text: "x" });
  await delay(400);
  assert.deepEqual(JSON.parse(await call("dialog")), { message: "Retained" });
  await call("dialog", { action: "accept" });
  const asyncEventResult = await call("click", {
    ref: asyncEvent,
  });
  await expectCancelledOrNative(call, asyncEventResult, "Async event?");
  await call("wait_for", { text: "async cancelled" });
  const asyncFocusResult = await call("click", {
    ref: asyncFocus,
  });
  await expectCancelledOrNative(call, asyncFocusResult, "Focus?");
  await call("wait_for", { text: "focus cancelled" });
  await call("click", { ref: delayed });
  await delay(400);
  assert.deepEqual(JSON.parse(await call("dialog")), { message: "Later" });
  await call("dialog", { action: "accept" });
  assert.equal((await snapshot(call)).title, "Dialogs");
  await call("click", {
    ref: ref(await snapshot(call), "button", "Native confirm"),
  });
  await delay(400);
  assert.deepEqual(JSON.parse(await call("dialog")), {
    message: "Native choice",
  });
  await call("dialog", { action: "accept" });
  await call("wait_for", { text: "native accepted" });
  assert.equal(await call("dialog"), "No dialog is open.");
  const asynchronous = await call("click", {
    ref: ref(await snapshot(call), "button", "Async confirm"),
  });
  await expectCancelledOrNative(call, asynchronous, "Async?");
  assert.equal(await call("dialog"), "No dialog is open.");
  await call("execute", {
    script:
      "setTimeout(() => alert(String.fromCharCode(1).repeat(9500)), 100); return null",
  });
  await delay(250);
  const longDialog = JSON.parse(await call("dialog"));
  assert.equal(longDialog.message.length, 4000);
  assert.equal(longDialog.truncated, true);
  const tabsDuringDialog = JSON.parse(await call("list_tabs"));
  assert.ok(tabsDuringDialog.current);
  assert.equal(tabsDuringDialog.ids.length, 1);
  const acceptedLong = JSON.parse(await call("dialog", { action: "accept" }));
  assert.equal(acceptedLong.truncated, true);
  await call("click", {
    ref: ref(await snapshot(call), "link", "Navigate"),
  });
  await call("wait_for", { text: "Arrived" });
  assert.equal((await snapshot(call)).title, "Destination");
});

test("page-defined dialog functions keep their application behavior", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onclick="window.alert('Custom alert')">Custom alert</button><button onclick="window.confirm('Bound confirm')">Bound confirm</button><button onclick="window.confirm('Commented confirm')">Commented confirm</button><script>window.alert = message => document.title = message; window.confirm = (message => { document.title = message; return true }).bind(window); window.confirm = function confirm(message) { /* [native code] */ document.title = message; return true }</script>`,
  });
  await openPage(call, url);
  const result = await call("click", {
    ref: await readyRef(call, "button", "Custom alert"),
  });
  assert.doesNotMatch(result, /Dialogs:/);
  assert.equal((await snapshot(call)).title, "Custom alert");
  const bound = await call("click", {
    ref: await readyRef(call, "button", "Bound confirm"),
  });
  assert.doesNotMatch(bound, /Dialogs:/);
  assert.equal((await snapshot(call)).title, "Bound confirm");
  const commented = await call("click", {
    ref: await readyRef(call, "button", "Commented confirm"),
  });
  assert.doesNotMatch(commented, /Dialogs:/);
  assert.equal((await snapshot(call)).title, "Commented confirm");
});

test("throwing dialog getters roll back partially installed guards", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button>Guarded</button><script>window.nativeAlert=window.alert;Object.defineProperty(window,'confirm',{get(){throw Error('getter')}})</script>`,
  });
  await openPage(call, url);
  await assert.rejects(
    call("click", { ref: await readyRef(call, "button", "Guarded") }),
    /Could not install dialog protection for confirm/,
  );
  const restored = JSON.parse(
    await call("execute", {
      script: "return window.alert === window.nativeAlert",
    }),
  );
  assert.equal(restored.result, true);
});

test("pending dialog guards survive cleanup in another tab", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onclick="const end=Date.now()+500;while(Date.now()<end){}">Slow</button>`,
    "/other": `<button>Other</button>`,
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const cancelled = client.callTool(
    {
      name: "browser_click",
      arguments: { ref: await readyRef(call, "button", "Slow") },
    },
    undefined,
    { signal: AbortSignal.timeout(100) },
  );
  await assert.rejects(cancelled, /abort|timeout/i);
  await call("new_tab", { url: url + "/other" });
  await call("click", { ref: await readyRef(call, "button", "Other") });
  await call("select_tab", { id: original });
  await call("execute", {
    script:
      "setTimeout(() => document.title = confirm('Pending context') ? 'accepted' : 'cancelled', 100); return null",
  });
  await delay(300);
  assert.deepEqual(JSON.parse(await call("dialog")), {
    message: "Pending context",
  });
  await call("dialog", { action: "accept" });
  await delay(100);
  assert.equal((await snapshot(call)).title, "accepted");
});

test("scroll restores a cancelled dialog guard before page events", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<div style="height:2000px"><button>Slow</button></div><script>document.querySelector('button').onclick=()=>{const end=Date.now()+500;while(Date.now()<end){}};window.onscroll=()=>{document.title=confirm('Scroll decision')?'accepted':'cancelled'}</script>`,
  });
  await openPage(call, url);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_click",
        arguments: { ref: await readyRef(call, "button", "Slow") },
      },
      undefined,
      { signal: AbortSignal.timeout(100) },
    ),
    /abort|timeout/i,
  );
  await call("scroll", { y: 1 });
  await delay(100);
  assert.deepEqual(JSON.parse(await call("dialog")), {
    message: "Scroll decision",
  });
  await call("dialog", { action: "accept" });
  await delay(100);
  assert.equal((await snapshot(call)).title, "accepted");
});

test("navigation restores a cancelled dialog guard before hashchange", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<input><iframe title="child" srcdoc="<p>Child</p>"></iframe><script>document.querySelector('input').oninput=()=>{const end=Date.now()+500;while(Date.now()<end){}};window.onhashchange=()=>document.title=confirm('Hash decision')?'accepted':'cancelled'</script>`,
  });
  const page = await openPage(call, url);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_type",
        arguments: { ref: ref(page, "textbox", ""), text: "Hi" },
      },
      undefined,
      { signal: AbortSignal.timeout(100) },
    ),
    /abort|timeout/i,
  );
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "child"),
  });
  await assert.rejects(
    call("navigate", { url: url + "#decision" }),
    /unexpected alert open/,
  );
  await delay(100);
  assert.deepEqual(JSON.parse(await call("dialog")), {
    message: "Hash decision",
  });
  await call("dialog", { action: "accept" });
  await delay(100);
  assert.equal((await snapshot(call)).title, "accepted");
});

test("dialog cleanup recovers a detached frame without reporting tab closure", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<input><button>Slow</button><script>document.querySelector('input').oninput=()=>{const end=Date.now()+500;while(Date.now()<end){}}</script>`,
  });
  const page = await openPage(call, url);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_type",
        arguments: { ref: ref(page, "textbox", ""), text: "Hi" },
      },
      undefined,
      { signal: AbortSignal.timeout(100) },
    ),
    /abort|timeout/i,
  );
  await call("new_tab", { url });
  await call("execute", {
    script:
      "document.body.innerHTML='<iframe title=abc></iframe>'; return true",
  });
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "abc"),
  });
  await call("execute", {
    script:
      "setTimeout(()=>{alert('Detached');frameElement.remove()},100); return true",
  });
  await delay(250);
  const result = JSON.parse(await call("dialog", { action: "accept" }));
  assert.equal(result.action, "accept");
  assert.equal(result.message, "Detached");
  assert.equal(result.contextChanged, true);
  assert.match(result.note, /top document.*select the intended frame/i);
  assert.doesNotMatch(result.note ?? "", /tab closed/);
  const recovered = await snapshot(call);
  assert.equal(recovered.frame, undefined);
  assert.equal(recovered.url, url + "/");
});

test("dialog decisions detect another dialog without pending guard tokens", async (t) => {
  const { url, call } = await fixture(t, { "/": "<p>Dialogs</p>" });
  await openPage(call, url);
  await call("execute", {
    script: "setTimeout(()=>{alert('First');alert('Second')},100); return true",
  });
  await delay(250);
  const accepted = JSON.parse(await call("dialog", { action: "accept" }));
  assert.equal(accepted.message, "First");
  assert.equal(accepted.cleanupDeferred, true);
  assert.deepEqual(JSON.parse(await call("dialog")), { message: "Second" });
  await call("dialog", { action: "dismiss" });
});

test("navigation recovers a detached frame before restoring guards", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<input><iframe title="test" srcdoc="Hello"></iframe><script>document.querySelector('input').oninput=()=>{const end=Date.now()+500;while(Date.now()<end){}}</script>`,
  });
  const page = await openPage(call, url);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_type",
        arguments: { ref: ref(page, "textbox", ""), text: "Hi" },
      },
      undefined,
      { signal: AbortSignal.timeout(100) },
    ),
    /abort|timeout/i,
  );
  await call("new_tab", { url });
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "test"),
  });
  await call("execute", {
    script: "setTimeout(()=>frameElement.remove(),100); return true",
  });
  await delay(250);
  await call("navigate", { url });
  assert.equal((await snapshot(call)).url, url + "/");
});

test("dialog decisions survive a blocked pending-guard cleanup", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onclick="const end=Date.now()+500;while(Date.now()<end){}">Slow</button>`,
    "/other": "Other",
  });
  await openPage(call, url);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_click",
        arguments: { ref: await readyRef(call, "button", "Slow") },
      },
      undefined,
      { signal: AbortSignal.timeout(100) },
    ),
    /abort|timeout/i,
  );
  await call("new_tab", { url: url + "/other" });
  await call("execute", {
    script: `setTimeout(() => { confirm('one'); confirm('two') }, 100); return true`,
  });
  await delay(300);
  const accepted = JSON.parse(await call("dialog", { action: "accept" }));
  assert.equal(accepted.action, "accept");
  assert.equal(accepted.message, "one");
  assert.equal(accepted.cleanupDeferred, true);
  const dismissed = JSON.parse(await call("dialog", { action: "dismiss" }));
  assert.equal(dismissed.action, "dismiss");
  assert.equal(dismissed.message, "two");
});

test("a removed iframe recovers to the top document", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Parent</title><iframe title="Removable" src="/child"></iframe>`,
    "/child": `<button onclick="window.frameElement.remove()">Remove frame</button>`,
  });
  await openPage(call, url);
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Removable"),
  });
  await call("execute", {
    script: "window.frameElement.remove(); return null",
  });
  const page = await snapshot(call);
  assert.equal(page.title, "Parent");
  assert.equal(page.frame, undefined);
});

test("execute reports its original error after recovering a removed frame", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Error parent</title><iframe title="Error frame" src="/child"></iframe>`,
    "/child": "Child",
  });
  await openPage(call, url);
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Error frame"),
  });
  await assert.rejects(
    call("execute", {
      script: "window.frameElement.remove(); throw Error('problem')",
    }),
    /javascript error: Script returned an error.*document or frame changed during execution/i,
  );
  const page = await snapshot(call);
  assert.equal(page.title, "Error parent");
  assert.equal(page.frame, undefined);
});

test("frame exit reconciles a detached context after top navigation", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<iframe title="Outer" src="/outer"></iframe>`,
    "/outer": `<iframe title="Inner" src="/inner"></iframe>`,
    "/inner": `Inner`,
    "/done": `<title>Top destination</title>Destination`,
  });
  await openPage(call, url);
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Outer"),
  });
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Inner"),
  });
  await call("execute", {
    script: "setTimeout(() => top.location.href = '/done', 100); return true",
  });
  await delay(400);
  assert.deepEqual(JSON.parse(await call("frame", { action: "exit" })), {
    frame: null,
  });
  assert.equal((await snapshot(call)).title, "Top destination");
});

test("completed input survives frame removal during dialog cleanup", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Cleanup parent</title><iframe title="Cleanup frame" src="/child"></iframe>`,
    "/child": `<input aria-label="Remove on input" oninput="parent.document.title='changed';window.frameElement.remove()">`,
  });
  await openPage(call, url);
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Cleanup frame"),
  });
  const result = await call("type", {
    ref: await readyRef(call, "textbox", "Remove on input"),
    text: "x",
  });
  assert.match(result, /document change/);
  const page = await snapshot(call);
  assert.equal(page.title, "changed");
  assert.equal(page.frame, undefined);
});

test("failed navigation preserves the selected frame", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Alert parent</title><iframe title="Native" src="/child"></iframe>`,
    "/child": "<title>Alert child</title>Child",
  });
  await openPage(call, url);
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Native"),
  });
  await call("wait_for", { text: "Child" });
  await call("execute", {
    script: "setTimeout(() => alert('blocking'), 100); return null",
  });
  await delay(250);
  await assert.rejects(call("navigate", { url }), /unexpected alert open/);
  await call("dialog", { action: "dismiss" });
  const page = await snapshot(call);
  assert.equal(page.title, "Alert child");
  assert.equal(page.frame, "Native");
});

test(
  "completed input is preserved when it closes the current tab",
  {
    skip:
      process.env.LADYBIRD_MODE === "launch"
        ? "Visible Ladybird does not reliably close this tab from page script"
        : false,
  },
  async (t) => {
    const { url, call } = await fixture(t, {
      "/": `<button onclick="window.close()">Close tab</button>`,
    });
    await openPage(call, url);
    const original = JSON.parse(await call("list_tabs")).current;
    await call("new_tab");
    await call("select_tab", { id: original });
    const result = await call("click", {
      ref: await readyRef(call, "button", "Close tab"),
    });
    assert.match(result, /^Clicked\./);
    await expectTabClosed(call, original);
  },
);

test(
  "keyboard cleanup preserves input that closes its tab",
  {
    skip:
      process.env.LADYBIRD_MODE === "launch"
        ? "Visible Ladybird does not close this tab from a keyup handler"
        : false,
  },
  async (t) => {
    const { url, call } = await fixture(t, {
      "/": `<button onkeyup="window.close()">Key close</button>`,
      "/other": "Other",
    });
    await openPage(call, url);
    const keyTab = JSON.parse(await call("list_tabs")).current;
    await call("new_tab", { url: url + "/other" });
    await call("select_tab", { id: keyTab });
    await readyRef(call, "button", "Key close");
    let focused = false;
    for (let attempt = 0; attempt < 50 && !focused; attempt++) {
      focused = JSON.parse(
        await call("execute", {
          script:
            "document.querySelector('button').focus(); return document.hasFocus()",
        }),
      ).result;
      if (!focused) await delay(50);
    }
    assert.ok(focused);
    const keyResult = await call("press_key", { key: "Enter" });
    assert.match(keyResult, /^Pressed Enter\./);
    await expectTabClosed(call, keyTab);
  },
);

test("top-level text waits continue across asynchronous navigation", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<script>setTimeout(() => location.href = '/done', 100)</script>`,
    "/done": "Done",
  });
  await openPage(call, url);
  await call("wait_for", { text: "Done" });
  assert.equal((await snapshot(call)).url, url + "/done");
});

test("frame references are rejected while verified host coordinates remain safe", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Frame target</title><iframe title="Not a button" src="/child"></iframe>`,
    "/child": `<body onclick="parent.document.title='wrong frame'"><button>Inside</button></body>`,
  });
  await openPage(call, url);
  const frameRef = await readyRef(call, "frame", "Not a button");
  await assert.rejects(call("click", { ref: frameRef }), /not input targets/);
  await assert.rejects(
    call("type", { ref: frameRef, text: "x" }),
    /not input targets/,
  );
  await call("execute", {
    script: `document.body.innerHTML='<button>Container<iframe title="Nested target" src="/child"></iframe></button>';
      document.querySelector('button').onclick=()=>document.title='container safe';return null`,
  });
  const container = await readyRef(call, "button", "Container");
  await call("mouse", { action: "hover", ref: container });
  await call("click", { ref: container });
  assert.equal((await snapshot(call)).title, "container safe");
});

test("object and embed documents are rejected as native input targets", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<object data="/child" type="text/html" tabindex="0" aria-label="Object"></object><embed type="text/html" src="/child" tabindex="0" aria-label="Embed">`,
    "/child": `<button onclick="parent.document.title='wrong click'" onkeydown="parent.document.title='wrong key'">Child</button>`,
  });
  await openPage(call, url);
  await assert.rejects(
    call("click", { ref: await readyRef(call, "object", "Object") }),
    /not input targets|descendant frame/,
  );
  await assert.rejects(
    call("click", { ref: await readyRef(call, "embed", "Embed") }),
    /not input targets|descendant frame/,
  );
  await call("execute", {
    script:
      "document.querySelector('object').contentDocument.querySelector('button').focus(); return null",
  });
  await assert.rejects(
    call("press_key", { key: "Backspace" }),
    /keyboard focus/,
  );
  assert.equal((await snapshot(call)).title, "");
});

test("keyboard navigation works from default document focus", async (t) => {
  const { url, call } = await fixture(t, { "/": "<button>First</button>" });
  await openPage(call, url);
  await call("press_key", { key: "Tab" });
  const focused = JSON.parse(
    await call("execute", {
      script: "return document.activeElement?.textContent",
    }),
  );
  assert.equal(focused.result, "First");
});

test("keyboard input rejects focus held by the parent frame", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Focus parent</title><button onkeydown="document.title='wrong key'">Parent key</button><iframe title="Focus child" src="/child"></iframe>`,
    "/child": `<button onkeydown="parent.document.title='wrong child key'">Child key</button>`,
  });
  await openPage(call, url);
  await call("click", {
    ref: await readyRef(call, "button", "Parent key"),
  });
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Focus child"),
  });
  await assert.rejects(call("press_key", { key: "Enter" }), /keyboard focus/);
  assert.notEqual((await snapshot(call)).title, "wrong key");
  await call("execute", {
    script: "document.querySelector('button').focus(); return null",
  });
  await call("frame", { action: "top" });
  await assert.rejects(call("press_key", { key: "Enter" }), /keyboard focus/);
  assert.equal((await snapshot(call)).title, "Focus parent");
});

test("keyboard input rejects focus in a shadow-hosted iframe", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div id="host"></div><script>host.attachShadow({mode:'open'}).innerHTML=\`<iframe srcdoc="<button onkeydown='parent.document.title=123'>Child</button>"></iframe>\`</script>`,
  });
  await openPage(call, url);
  await call("execute", {
    script:
      "document.querySelector('#host').shadowRoot.querySelector('iframe').contentDocument.querySelector('button').focus(); return null",
  });
  await assert.rejects(call("press_key", { key: "Enter" }), /keyboard focus/);
  assert.notEqual((await snapshot(call)).title, "123");
});

test("keyboard input rejects focus in a closed-shadow iframe", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div id="host"></div><script>window.root=host.attachShadow({mode:'closed'});root.innerHTML=\`<iframe srcdoc="<button onkeydown='parent.document.title=123'>Child</button>"></iframe>\`</script>`,
  });
  await openPage(call, url);
  await call("execute", {
    script:
      "root.querySelector('iframe').contentDocument.querySelector('button').focus(); return null",
  });
  await assert.rejects(call("press_key", { key: "Enter" }), /closed shadow/);
  assert.notEqual((await snapshot(call)).title, "123");
});

test("keyboard input rejects focus in a closed body shadow root", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<body><script>const root=document.body.attachShadow({mode:'closed'});root.innerHTML=\`<iframe srcdoc="<button onkeydown='parent.document.title=123'>Child</button>"></iframe>\`;window.child=root.firstChild</script>`,
  });
  await openPage(call, url);
  await call("execute", {
    script:
      "child.contentDocument.querySelector('button').focus(); return null",
  });
  await assert.rejects(call("press_key", { key: "Enter" }), /closed shadow/);
  assert.notEqual((await snapshot(call)).title, "123");
});

test(
  "keyboard keyup is withheld after Tab enters an iframe",
  {
    skip:
      process.env.LADYBIRD_MODE === "launch"
        ? "Visible Ladybird does not reliably close the failed keyboard tab"
        : false,
  },
  async (t) => {
    const { url, call } = await fixture(t, {
      "/": `<button>Before</button><iframe src="/child"></iframe>`,
      "/child": `<button onkeyup="localStorage.setItem('wrong','keyup')">Child</button>`,
      "/other": "Other",
    });
    await openPage(call, url);
    const original = JSON.parse(await call("list_tabs")).current;
    const other = await call("new_tab", { url: url + "/other" });
    await call("select_tab", { id: original });
    await call("execute", {
      script: "document.querySelector('button').focus(); return null",
    });
    await assert.rejects(call("press_key", { key: "Tab" }), /keyboard focus/);
    await expectTabClosed(call, original);
    assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
    await call("select_tab", { id: other });
    const wrong = JSON.parse(
      await call("execute", { script: "return localStorage.getItem('wrong')" }),
    );
    assert.equal(wrong.result, null);
  },
);

test("clicks use the visible intersection of oversized elements", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button style="width:200vw" onclick="document.title='wide clicked'">Wide</button>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Wide") });
  assert.equal((await snapshot(call)).title, "wide clicked");
});

test("click does not center a visible target underneath a fixed overlay", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="height:75vh"></div><button onclick="document.title='visible clicked'">Visible</button><div style="position:fixed;top:45vh;height:10vh;left:0;right:0;z-index:10"></div><div style="height:200vh"></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Visible") });
  assert.equal((await snapshot(call)).title, "visible clicked");
});

test("click scrolls an element clipped by a scrollable ancestor", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="overflow:auto;height:60px"><div style="height:180px"></div><button onclick="document.title='nested clicked'">Nested</button></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Nested") });
  assert.equal((await snapshot(call)).title, "nested clicked");
});

test("click does not clip against the scrolled root border box", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<style>html{overflow-y:scroll}</style><div style="height:1500px"></div><button onclick="document.title='root clicked'">Root</button>`,
  });
  await openPage(call, url);
  await call("execute", { script: "window.scrollBy(0, 1200); return true" });
  await call("click", { ref: await readyRef(call, "button", "Root") });
  assert.equal((await snapshot(call)).title, "root clicked");
});

test("click supports native controls with nested markup and SVG", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onclick="document.title='nested markup'"><strong>Save</strong></button><button aria-label="Icon" onclick="document.title='svg icon'"><svg width="40" height="20"><rect width="40" height="20"></rect></svg></button><button onclick="document.title='nested span'"><span>Span</span></button>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Save") });
  assert.equal((await snapshot(call)).title, "nested markup");
  await call("click", { ref: await readyRef(call, "button", "Icon") });
  assert.equal((await snapshot(call)).title, "svg icon");
  await call("click", { ref: await readyRef(call, "button", "Span") });
  assert.equal((await snapshot(call)).title, "nested span");
});

test("click uses the coordinates validated outside a clipped iframe", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="overflow:hidden;width:120px;height:120px"><button aria-label="Safe" style="width:200px;height:100px" onclick="document.title='safe click'">Safe<iframe style="position:absolute;left:90px;width:25px;height:90px" srcdoc="<body onclick='parent.document.title=123'>child</body>"></iframe></button></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Safe") });
  assert.equal((await snapshot(call)).title, "safe click");
});

test("click samples outside an iframe inside an open shadow root", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div role="button" aria-label="Shadow" onclick="document.title='safe shadow'" style="width:300px;height:140px"></div><script>document.querySelector('div').attachShadow({mode:'open'}).innerHTML=\`<iframe style="width:200px;height:100px" srcdoc="<body style='height:100px' onclick='parent.document.title=123'>child</body>"></iframe>\`</script>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Shadow") });
  assert.equal((await snapshot(call)).title, "safe shadow");
});

test("click rejects a possible closed-shadow frame host", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div role="button" aria-label="Closed shadow" style="width:300px;height:140px"></div><script>document.querySelector('div').attachShadow({mode:'closed'}).innerHTML=\`<iframe style="width:200px;height:100px" srcdoc="<body style='height:100px' onclick='parent.document.title=123'>child</body>"></iframe>\`</script>`,
  });
  await openPage(call, url);
  await assert.rejects(
    call("click", { ref: await readyRef(call, "button", "Closed shadow") }),
    /closed shadow frame/,
  );
  assert.notEqual((await snapshot(call)).title, "123");
});

test("native input rejects XHTML and namespace-prefixed closed shadow hosts", async (t) => {
  const { url, call } = await fixture(t, {
    "/": {
      type: "application/xhtml+xml; charset=utf-8",
      body: `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:h="http://www.w3.org/1999/xhtml"><head><title>XHTML shadow</title></head><body>
        <div id="plain" role="button" aria-label="XHTML closed" style="display:block;width:200px;height:100px" />
        <h:div id="prefixed" role="button" aria-label="Prefixed closed" style="display:block;width:200px;height:100px" />
        <script><![CDATA[
          for (const id of ['plain', 'prefixed']) {
            const root = document.getElementById(id).attachShadow({mode:'closed'});
            root.innerHTML = '<iframe style="width:180px;height:80px" srcdoc="&lt;body onclick=&quot;parent.document.title=123&quot;&gt;child&lt;/body&gt;"></iframe>';
          }
        ]]></script>
      </body></html>`,
    },
  });
  await openPage(call, url);
  for (const name of ["XHTML closed", "Prefixed closed"]) {
    const target = await readyRef(call, "button", name);
    await assert.rejects(call("click", { ref: target }), /closed shadow frame/);
    await assert.rejects(
      call("mouse", { action: "right_click", ref: target }),
      /closed shadow frame/,
    );
  }
  assert.notEqual((await snapshot(call)).title, "123");
});

test("XHTML and namespace-prefixed frames support snapshots and frame entry", async (t) => {
  const { url, call } = await fixture(t, {
    "/": {
      type: "application/xhtml+xml; charset=utf-8",
      body: `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:h="http://www.w3.org/1999/xhtml"><head><title>XHTML frames</title></head><body>
        <iframe title="XHTML frame" srcdoc="&lt;p&gt;Plain child&lt;/p&gt;"></iframe>
        <h:iframe title="Prefixed frame" srcdoc="&lt;p&gt;Prefixed child&lt;/p&gt;"></h:iframe>
      </body></html>`,
    },
  });
  await openPage(call, url);
  for (const [name, text] of [
    ["XHTML frame", "Plain child"],
    ["Prefixed frame", "Prefixed child"],
  ]) {
    const frameRef = await readyRef(call, "frame", name);
    await assert.rejects(call("click", { ref: frameRef }), /not input targets/);
    assert.deepEqual(
      JSON.parse(await call("frame", { action: "enter", ref: frameRef })),
      { frame: name },
    );
    await call("wait_for", { text });
    assert.equal((await snapshot(call)).frame, name);
    await call("frame", { action: "top" });
  }
});

test("click ignores body overflow propagated to the viewport", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<body style="height:0;overflow:hidden"><button onclick="document.title='body clicked'">Body</button>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Body") });
  assert.equal((await snapshot(call)).title, "body clicked");
});

test("click respects nested positioned containing blocks", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="overflow:hidden;width:10px;height:10px"><div style="position:fixed;left:200px;top:200px;width:200px;height:100px"><button style="position:absolute;left:0;top:0" onclick="document.title='nested fixed click'">Nested fixed</button></div></div>`,
  });
  await openPage(call, url);
  await call("click", {
    ref: await readyRef(call, "button", "Nested fixed"),
  });
  assert.equal((await snapshot(call)).title, "nested fixed click");
});

test("click preserves a fixed panel above a relative containing block", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="overflow:hidden;width:10px;height:10px"><div style="position:fixed;left:100px;top:100px"><div style="position:relative"><button style="position:absolute" onclick="document.title='nested hierarchy'">Hierarchy</button></div></div></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Hierarchy") });
  assert.equal((await snapshot(call)).title, "nested hierarchy");
});

test("click preserves overflow above a relative containing block", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="overflow:auto;height:60px"><div style="position:relative;height:400px"><button style="position:absolute;top:200px" onclick="document.title='relative scrolled'">Relative scroll</button></div></div>`,
  });
  await openPage(call, url);
  await call("click", {
    ref: await readyRef(call, "button", "Relative scroll"),
  });
  assert.equal((await snapshot(call)).title, "relative scrolled");
});

test("click respects fixed-position containing blocks", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="overflow:hidden;height:10px"><button style="position:fixed;top:100px;left:100px" onclick="document.title='floating clicked'">Floating</button></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Floating") });
  assert.equal((await snapshot(call)).title, "floating clicked");
});

test("click respects fixed-position ancestors of static targets", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="overflow:hidden;height:25px"><div style="position:fixed;top:200px"><button onclick="document.title='panel clicked'">Panel</button></div></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Panel") });
  assert.equal((await snapshot(call)).title, "panel clicked");
});

test("click scrolls inside a fixed-position panel", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="position:fixed;top:100px"><div style="height:50px;overflow:auto"><div style="height:100px"></div><button onclick="document.title='panel scrolled'">Panel scroll</button></div></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Panel scroll") });
  assert.equal((await snapshot(call)).title, "panel scrolled");
});

test("mouse geometry clips overflow independently per axis", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="width:200px;height:20px;overflow-x:clip;overflow-y:visible"><button style="margin-top:55px;width:100px" onclick="document.title='axis clicked'">Axis</button></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Axis") });
  assert.equal((await snapshot(call)).title, "axis clicked");
});

test("mouse geometry uses the scrollport rather than border box", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="overflow:auto;height:60px;border:30px solid red"><div style="height:65px"></div><button onclick="document.title='border clicked'">Border</button></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Border") });
  assert.equal((await snapshot(call)).title, "border clicked");
});

test("mouse geometry includes individual CSS transforms in clipping", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="translate:1px;overflow:auto;width:150px;height:60px"><div style="height:150px"></div><button style="position:absolute" onclick="document.title='translated click'">Translated</button></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Translated") });
  assert.equal((await snapshot(call)).title, "translated click");
});

test("mouse geometry scales scrollport bounds with transforms", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="overflow:auto;height:50px;width:100px;transform:scale(2);transform-origin:top left"><div style="height:70px"></div><button onclick="document.title='scaled clicked'">Scaled</button></div>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Scaled") });
  assert.equal((await snapshot(call)).title, "scaled clicked");
});

test("geometry supports wrapped links and one-pixel targets", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="width:300px">some text before a <a href="#" onclick="document.title='wrapped'">long link that wraps</a></div><button style="width:1px;padding:0;border:none" onclick="document.title='narrow'">A</button><iframe src="/child"></iframe>`,
    "/child": "Child",
  });
  await openPage(call, url);
  await call("click", {
    ref: await readyRef(call, "link", "long link that wraps"),
  });
  assert.equal((await snapshot(call)).title, "wrapped");
  await call("click", { ref: await readyRef(call, "button", "A") });
  assert.equal((await snapshot(call)).title, "narrow");
});

test("mouse geometry uses instant scrolling on smooth-scroll pages", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<style>html{scroll-behavior:smooth}</style><div style="height:3000px"></div><button onmouseenter="document.title='smooth hover'">Hit</button>`,
  });
  await openPage(call, url);
  await call("mouse", {
    action: "hover",
    ref: await readyRef(call, "button", "Hit"),
  });
  await call("wait_for", { text: "Hit" });
  assert.equal((await snapshot(call)).title, "smooth hover");
});

test("mouse actions deliver hover, context, double-click and pointer drag", async (t) => {
  const page = `<title>Mouse</title><pre id="output"></pre>
    <button id="hover">Hover</button>
    <button id="hover-accept">Hover accept</button>
    <button id="double">Double</button>
    <button id="context">Context</button>
    <button id="disabled" disabled>Disabled</button>
    <form style="display:flex;gap:80px;margin-top:20px">
      <button id="source" style="width:80px;height:60px;background:red">Drag</button>
      <button id="target" style="width:100px;height:60px;background:blue">Drop</button>
    </form>
    <script>
      const output = document.querySelector('#output');
      window.record = value => output.textContent += value + ' ';
      document.querySelector('#hover').onmouseenter = () => record('hover');
      document.querySelector('#hover-accept').onmouseenter = () => record(window.confirm('Hover accept?') ? 'hover-accepted' : 'hover-cancelled');
      document.querySelector('#context').oncontextmenu = event => { event.preventDefault(); record('context'); };
      document.querySelector('#double').onclick = () => record('click');
      document.querySelector('#double').ondblclick = event => { event.stopImmediatePropagation(); record('dblclick'); };
      document.querySelector('#disabled').ondblclick = () => record('disabled-dblclick');
      document.querySelector('#source').onpointerdown = () => record('drag-start');
      document.querySelector('#target').onpointerup = () => record('drag-end');
    </script>`;
  const { url, call } = await fixture(t, { "/": page });
  await openPage(call, url);
  await call("wait_for", { text: "Hover" });
  const view = await snapshot(call);
  await call("mouse", {
    action: "hover",
    ref: ref(view, "button", "Hover"),
  });
  await call("wait_for", { text: "hover" });
  const hoverAccepted = await call("mouse", {
    action: "hover",
    ref: ref(view, "button", "Hover accept"),
  });
  assert.match(hoverAccepted, /confirm.*cancelled/);
  await call("wait_for", { text: "hover-cancelled" });
  const doubled = await call("mouse", {
    action: "double_click",
    ref: ref(view, "button", "Double"),
  });
  assert.match(doubled, /Native dblclick events observed:/);
  await call("wait_for", { text: "dblclick" });
  await call("mouse", {
    action: "right_click",
    ref: ref(view, "button", "Context"),
  });
  await call("wait_for", { text: "context" });
  await call("mouse", {
    action: "drag",
    ref: ref(view, "button", "Drag"),
    toRef: ref(view, "button", "Drop"),
  });
  await call("wait_for", { text: "drag-start" });
  await call("wait_for", { text: "drag-end" });
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(view, "button", "Drag"),
      toRef: ref(view, "button", "Drag"),
    }),
    /must differ/,
  );
  const disabled = await call("mouse", {
    action: "double_click",
    ref: ref(view, "button", "Disabled"),
  });
  assert.match(disabled, /Native dblclick events observed: 0/);
  const finalText = (await snapshot(call)).text;
  assert.doesNotMatch(finalText, /disabled-dblclick/);
  assert.equal([...finalText.matchAll(/\bdblclick\b/g)].length, 1);
});

test("synthetic pointerdown cannot replace the tracked real pointer", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button id="source">Act</button><button id="other" onpointerup="localStorage.setItem('wrong','up')">Other</button><script>source.onpointerdown=event=>{if(event.isTrusted){other.setPointerCapture(event.pointerId);source.dispatchEvent(new PointerEvent('pointerdown',{pointerId:999}))}}</script>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const otherTab = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  await assert.rejects(
    call("click", { ref: await readyRef(call, "button", "Act") }),
    /captured|current tab was closed/,
  );
  await expectTabClosed(call, original);
  await call("select_tab", { id: otherTab });
  const wrong = JSON.parse(
    await call("execute", { script: "return localStorage.getItem('wrong')" }),
  );
  assert.equal(wrong.result, null);
});

test("pointer capture blocks every click action before release", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button id="source">Act</button><button id="other" onpointerup="localStorage.setItem('wrong','up')" onclick="localStorage.setItem('wrong','click')">Other</button><script>source.onpointerdown=event=>other.setPointerCapture(event.pointerId)</script>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const otherTab = await call("new_tab", { url: url + "/other" });
  let targetTab = original;
  for (const action of ["click", "right_click", "double_click"]) {
    await call("select_tab", { id: targetTab });
    const actionRef = await readyRef(call, "button", "Act");
    const result =
      action === "click"
        ? call("click", { ref: actionRef })
        : call("mouse", { action, ref: actionRef });
    await assert.rejects(result, /captured|current tab was closed/);
    await expectTabClosed(call, targetTab);
    assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [otherTab]);
    await call("select_tab", { id: otherTab });
    const wrong = JSON.parse(
      await call("execute", {
        script:
          "const value=localStorage.getItem('wrong');localStorage.removeItem('wrong');return value",
      }),
    );
    assert.equal(wrong.result, null);
    if (action !== "double_click") targetTab = await call("new_tab", { url });
  }
});

test("named form controls do not break capture verification", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onclick="document.title='ordinary click'">Act</button><form><input name="hasPointerCapture"></form><form><input name="shadowRoot"><input name="shadowRoot"><input name="parentElement"><input name="matches"></form>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Act") });
  assert.equal((await snapshot(call)).title, "ordinary click");
});

test("window propagation stopping does not hide an ordinary pointer press", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onclick="document.title='propagated click'">Act</button><script>window.addEventListener('pointerdown',event=>event.stopPropagation(),true)</script>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Act") });
  assert.equal((await snapshot(call)).title, "propagated click");
});

test("immediate propagation stopping without capture preserves the session", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onclick="document.title='immediate click'">Act</button><script>window.addEventListener('pointerdown',event=>event.stopImmediatePropagation(),true)</script>`,
  });
  await openPage(call, url);
  await call("click", { ref: await readyRef(call, "button", "Act") });
  assert.equal((await snapshot(call)).title, "immediate click");
});

test("range pointer input is rejected without closing the session", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<input type="range" aria-label="Volume">`,
  });
  await openPage(call, url);
  const range = await readyRef(call, "textbox", "Volume");
  await assert.rejects(call("click", { ref: range }), /range controls/);
  await assert.rejects(
    call("mouse", { action: "double_click", ref: range }),
    /range controls/,
  );
  assert.equal((await snapshot(call)).url, url + "/");
});

test(
  "completed double-click survives closing its own tab",
  {
    skip:
      process.env.LADYBIRD_MODE === "launch"
        ? "Visible Ladybird does not reliably close this tab from page script"
        : false,
  },
  async (t) => {
    const { url, call } = await fixture(t, {
      "/": `<button ondblclick="window.close()">Close</button>`,
      "/other": "Other",
    });
    await openPage(call, url);
    const original = JSON.parse(await call("list_tabs")).current;
    const other = await call("new_tab", { url: url + "/other" });
    await call("select_tab", { id: original });
    const result = await call("mouse", {
      action: "double_click",
      ref: await readyRef(call, "button", "Close"),
    });
    assert.match(result, /^Completed double_click\./);
    assert.match(result, /current tab closed/);
    assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
  },
);

test("mouse actions reject overlays in ancestor documents", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Overlay parent</title><iframe title="Covered frame" src="/child"></iframe><div style="position:fixed;inset:0;background:white"></div>`,
    "/child": `<title>Overlay child</title><button onmouseenter="document.title='wrong target'">Inside</button>`,
  });
  await openPage(call, url);
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Covered frame"),
  });
  await assert.rejects(
    call("mouse", {
      action: "hover",
      ref: await readyRef(call, "button", "Inside"),
    }),
    /top-level/,
  );
  assert.equal((await snapshot(call)).title, "Overlay child");
});

test("mouse actions reject transformed frames", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<iframe title="Scaled" style="transform:scale(2);transform-origin:top left" src="/child"></iframe>`,
    "/child": "<button>Inside scaled frame</button>",
  });
  await openPage(call, url);
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Scaled"),
  });
  await assert.rejects(
    call("mouse", {
      action: "hover",
      ref: await readyRef(call, "button", "Inside scaled frame"),
    }),
    /top-level/,
  );
});

test("pointer input revalidates the target before pressing a button", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onmouseenter="this.remove()">First</button><button oncontextmenu="document.title='wrong target'">Other</button>`,
  });
  await openPage(call, url);
  await assert.rejects(
    call("mouse", {
      action: "right_click",
      ref: await readyRef(call, "button", "First"),
    }),
    /stale|element/i,
  );
  assert.notEqual((await snapshot(call)).title, "wrong target");
});

test("drag rejects coincident coordinates after hover revalidation", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<a href="#" style="display:block;width:500px"><button style="box-sizing:border-box" onmouseenter="this.style.width='500px'" onclick="document.title='wrong drag'">Drag</button></a>`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "link", "Drag"),
    }),
    /must differ/,
  );
  assert.notEqual((await snapshot(call)).title, "wrong drag");
});

test("drag rejects a path through a descendant frame", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onpointerdown="const end=Date.now()+300;while(Date.now()<end){}">Drag</button><iframe style="position:absolute;left:100px;top:0;width:150px;height:80px" src="/child"></iframe><button style="position:absolute;left:300px">Drop</button>`,
    "/child": `<body onpointermove="parent.document.title='entered child'">Child</body>`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /descendant frame/,
  );
  assert.notEqual((await snapshot(call)).title, "entered child");
});

test("drag rejects a path through an open-shadow iframe", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button>Drag</button><div id="host" style="position:absolute;left:100px;top:0"></div><button style="position:absolute;left:300px">Drop</button><script>host.attachShadow({mode:'open'}).innerHTML=\`<iframe style="width:150px;height:80px" srcdoc="<body style='height:80px' onpointermove='parent.document.title=123'>child</body>"></iframe>\`</script>`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /descendant frame/,
  );
  assert.notEqual((await snapshot(call)).title, "123");
});

test("drag rejects a path through a closed-shadow iframe host", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button>Drag</button><div id="host" style="position:absolute;left:100px;top:0"></div><button style="position:absolute;left:300px">Drop</button><script>host.attachShadow({mode:'closed'}).innerHTML=\`<iframe style="width:150px;height:80px" srcdoc="<body style='height:80px' onpointermove='parent.document.title=123'>child</body>"></iframe>\`</script>`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await call("mouse", {
    action: "drag",
    ref: ref(page, "button", "Drag"),
    toRef: ref(page, "button", "Drop"),
  });
  assert.notEqual((await snapshot(call)).title, "123");
});

test("drag revalidates the path after pointer-down handlers", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onpointerdown="document.querySelector('iframe').style.left='100px'">Drag</button><iframe style="position:absolute;left:500px;top:0;width:150px;height:80px" src="/child"></iframe><button style="position:absolute;left:300px">Drop</button>`,
    "/child": `<body onpointermove="parent.document.title='entered child'">Child</body>`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /descendant frame/,
  );
  await assert.rejects(call("snapshot"), /Session closed/);
});

test("drag stops when its owning document changes", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onpointerdown="location.href='/changed'">Drag</button><button>Drop</button>`,
    "/changed": `<body onpointermove="document.title='wrong document'">Changed</body>`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /document changed|session was closed/i,
  );
  await assert.rejects(call("snapshot"), /Session closed/);
});

test("captured drag is not reported as a verified destination drop", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button id="source" onpointerup="document.title='source'">Drag</button><button onpointermove="source.setPointerCapture(event.pointerId)" onpointerup="document.title='destination'">Drop</button>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /current tab was closed/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("released pointer capture permits a verified drop", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onpointerdown="this.setPointerCapture(event.pointerId);this.releasePointerCapture(event.pointerId)">Drag</button><button onpointerup="document.title='released capture'">Drop</button>`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await call("mouse", {
    action: "drag",
    ref: ref(page, "button", "Drag"),
    toRef: ref(page, "button", "Drop"),
  });
  assert.equal((await snapshot(call)).title, "released capture");
});

test("drag revalidates its destination before the final move and release", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<style>button{width:100px;height:80px}#drop,#wrong{position:absolute;left:300px;top:50px}</style><button onclick="document.title='wrong source'" onpointerdown="this.style.pointerEvents='none';document.querySelector('#drop').remove()">Drag</button><button id="wrong" onpointermove="localStorage.setItem('wrong',(localStorage.getItem('wrong')||'')+event.clientX+',')" onpointerup="localStorage.setItem('wrong','up')">Wrong</button><button id="drop">Drop</button>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /stale|element|intersection|covered|destination moved/i,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
  await call("select_tab", { id: other });
  const wrong = JSON.parse(
    await call("execute", { script: "return localStorage.getItem('wrong')" }),
  );
  assert.doesNotMatch(wrong.result ?? "", /(^|,)350(?:,|$)/);
  assert.notEqual(wrong.result, "up");
});

test("drag release rejects an iframe inserted in an open shadow root", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button>Drag</button><button style="position:absolute;left:300px;top:0" onpointermove="if(!host.shadowRoot)host.attachShadow({mode:'open'}).innerHTML=\`<iframe style='width:100px;height:80px' srcdoc='<body onpointerup=&quot;parent.document.title=123&quot;>child</body>'></iframe>\`">Drop</button><div id="host" style="position:absolute;left:300px;top:0"></div>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /descendant frame/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("drag never skips the final destination move", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onpointerdown="document.body.insertAdjacentHTML('beforeend','<div style=&quot;position:absolute;left:300px;top:0;width:100px;height:80px&quot;></div>')">Drag</button><button style="position:absolute;left:300px;top:0" onpointerup="document.title='wrong drop'">Drop</button>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /uninspectable shadow host|destination moved/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("pointer capture closes only the unsafe drag tab", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onpointerdown="event.currentTarget.setPointerCapture(event.pointerId);document.querySelector('#drop').remove()">Drag</button><button id="drop">Drop</button>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /current tab was closed/,
  );
  const tabs = JSON.parse(await call("list_tabs"));
  assert.deepEqual(tabs.ids, [other]);
});

test("closed-shadow pointer capture blocks unsafe recovery", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onpointerdown="setCap.call(cap,event.pointerId);document.querySelector('#drop').remove()">Drag</button><button id="drop">Drop</button><div id="host"></div><script>const cap=document.createElement('span');const setCap=Element.prototype.setPointerCapture;host.attachShadow({mode:'closed'}).append(cap);cap.onpointerup=()=>document.title='unsafe'</script>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /current tab was closed/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test(
  "a drag that already closed its tab preserves other tabs",
  {
    skip:
      process.env.LADYBIRD_MODE === "launch"
        ? "Visible Ladybird does not reliably close this tab from page script"
        : false,
  },
  async (t) => {
    const { url, call } = await fixture(t, {
      "/": `<button onpointerdown="window.close()">Drag</button><button>Drop</button>`,
      "/other": "Other",
    });
    await openPage(call, url);
    const original = JSON.parse(await call("list_tabs")).current;
    const other = await call("new_tab", { url: url + "/other" });
    await call("select_tab", { id: original });
    const page = await snapshot(call);
    await assert.rejects(
      call("mouse", {
        action: "drag",
        ref: ref(page, "button", "Drag"),
        toRef: ref(page, "button", "Drop"),
      }),
      /no such window|current tab closed/i,
    );
    assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
  },
);

test("element click safely closes a cancelled drag's owning tab", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onpointerdown="const end=Date.now()+300;while(Date.now()<end){}">Drag</button><button style="position:absolute;left:300px">Drop</button><button>Click</button>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_mouse",
        arguments: {
          action: "drag",
          ref: ref(page, "button", "Drag"),
          toRef: ref(page, "button", "Drop"),
        },
      },
      undefined,
      { signal: AbortSignal.timeout(180) },
    ),
    /abort|timeout/i,
  );
  await assert.rejects(
    call("click", { ref: ref(page, "button", "Click") }),
    /current tab was closed/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("hover failure before pointer-down does not close the session", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<main style="height:100vh"><button onmouseenter="this.remove()">Drag</button><button>Drop</button></main>`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await assert.rejects(
    call("mouse", {
      action: "drag",
      ref: ref(page, "button", "Drag"),
      toRef: ref(page, "button", "Drop"),
    }),
    /stale|element|intersection|covered/i,
  );
  assert.equal((await snapshot(call)).text, "Drop");
});

test("cancellation during click-guard installation does not mark input held", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button>Act</button><script>const add=window.addEventListener;window.addEventListener=function(type,...args){if(type==='pointerdown'){const end=Date.now()+450;while(Date.now()<end){}}return add.call(this,type,...args)}</script>`,
  });
  await openPage(call, url);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_click",
        arguments: { ref: await readyRef(call, "button", "Act") },
      },
      undefined,
      { signal: AbortSignal.timeout(150) },
    ),
    /abort|timeout/i,
  );
  await call("scroll", { y: 1 });
  assert.equal((await snapshot(call)).url, url + "/");
});

test("click recovery preserves the original target failure", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onpointerdown="this.remove()">Act</button>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  await assert.rejects(
    call("click", { ref: await readyRef(call, "button", "Act") }),
    /stale|element|intercept|not.*received/i,
  );
  await expectTabClosed(call, original);
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("cancellation before pointer-down does not mark a drag pending", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onpointerdown="const end=Date.now()+300;while(Date.now()<end){}">Drag</button><button style="position:absolute;left:300px">Drop</button>`,
    "/done": `<title>Done</title>Done`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await call("execute", {
    script: `const original=window.addEventListener;window.addEventListener=function(type,listener,options){if(type==='pointerdown'){const end=Date.now()+250;while(Date.now()<end){}}return original.call(this,type,listener,options)};return true`,
  });
  const current = await snapshot(call);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_mouse",
        arguments: {
          action: "drag",
          ref: ref(current, "button", "Drag"),
          toRef: ref(current, "button", "Drop"),
        },
      },
      undefined,
      { signal: AbortSignal.timeout(50) },
    ),
    /abort|timeout/i,
  );
  await call("navigate", { url: url + "/done" });
  assert.equal((await snapshot(call)).title, "Done");
});

test("typing never fills while a cancelled pointer is held", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onpointerdown="const end=Date.now()+300;while(Date.now()<end){}">Drag</button><button style="position:absolute;left:300px">Drop</button><input aria-label="Text">`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_mouse",
        arguments: {
          action: "drag",
          ref: ref(page, "button", "Drag"),
          toRef: ref(page, "button", "Drop"),
        },
      },
      undefined,
      { signal: AbortSignal.timeout(180) },
    ),
    /abort|timeout/i,
  );
  await assert.rejects(
    call("type", { ref: ref(page, "textbox", "Text"), text: "x" }),
    /current tab was closed/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("page JavaScript cannot discard a pending drag before recovery", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onpointerdown="const end=Date.now()+300;while(Date.now()<end){}">Drag</button><button style="position:absolute;left:300px">Drop</button>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_mouse",
        arguments: {
          action: "drag",
          ref: ref(page, "button", "Drag"),
          toRef: ref(page, "button", "Drop"),
        },
      },
      undefined,
      { signal: AbortSignal.timeout(180) },
    ),
    /abort|timeout/i,
  );
  await assert.rejects(
    call("execute", {
      script: "setTimeout(() => location.reload(), 25); return true",
    }),
    /current tab was closed/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("deferred drag recovery dispatches no page pointer events", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onpointerdown="const end=Date.now()+300;while(Date.now()<end){}">Drag</button><button style="position:absolute;left:300px">Drop</button><script>document.onpointermove=()=>document.title='unsafe move';document.onpointerup=()=>document.title='unsafe release'</script>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_mouse",
        arguments: {
          action: "drag",
          ref: ref(page, "button", "Drag"),
          toRef: ref(page, "button", "Drop"),
        },
      },
      undefined,
      { signal: AbortSignal.timeout(180) },
    ),
    /abort|timeout/i,
  );
  await assert.rejects(
    call("navigate", { url: url + "/other" }),
    /current tab was closed/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("navigation recovers a cancelled drag in its owning tab", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onpointerdown="const end=Date.now()+300;while(Date.now()<end){}">Drag</button><button style="position:absolute;left:300px">Drop</button>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_mouse",
        arguments: {
          action: "drag",
          ref: ref(page, "button", "Drag"),
          toRef: ref(page, "button", "Drop"),
        },
      },
      undefined,
      { signal: AbortSignal.timeout(180) },
    ),
    /abort|timeout/i,
  );
  await assert.rejects(
    call("navigate", { url: url + "/other" }),
    /current tab was closed/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("frame entry never recovers a top-level drag in the child", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onpointerdown="const end=Date.now()+300;while(Date.now()<end){}">Drag</button><button style="position:absolute;left:300px">Drop</button><iframe title="Child" src="/child" style="position:absolute;left:500px;top:200px"></iframe>`,
    "/child": `<input aria-label="Child input">`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  const page = await snapshot(call);
  await assert.rejects(
    client.callTool(
      {
        name: "browser_mouse",
        arguments: {
          action: "drag",
          ref: ref(page, "button", "Drag"),
          toRef: ref(page, "button", "Drop"),
        },
      },
      undefined,
      { signal: AbortSignal.timeout(180) },
    ),
    /abort|timeout/i,
  );
  await assert.rejects(
    call("frame", {
      action: "enter",
      ref: ref(page, "frame", "Child"),
    }),
    /current tab was closed/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("cancelled drag input is released in its owning tab", async (t) => {
  const { url, call, client } = await fixture(t, {
    "/": `<button onpointerdown="const end=Date.now()+300;while(Date.now()<end){}">Drag</button><button style="position:absolute;left:300px">Drop</button><script>document.onpointermove=event=>document.title=String(event.buttons)</script>`,
    "/other": `<button>Other</button>`,
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const page = await snapshot(call);
  const cancelled = client.callTool(
    {
      name: "browser_mouse",
      arguments: {
        action: "drag",
        ref: ref(page, "button", "Drag"),
        toRef: ref(page, "button", "Drop"),
      },
    },
    undefined,
    { signal: AbortSignal.timeout(180) },
  );
  await assert.rejects(cancelled, /abort|timeout/i);
  const other = await call("new_tab", { url: url + "/other" });
  await call("mouse", {
    action: "hover",
    ref: await readyRef(call, "button", "Other"),
  });
  await call("select_tab", { id: original });
  await assert.rejects(
    call("mouse", {
      action: "hover",
      ref: await readyRef(call, "button", "Drag"),
    }),
    /current tab was closed/,
  );
  assert.deepEqual(JSON.parse(await call("list_tabs")).ids, [other]);
});

test("drag drop validation does not require an interactable source", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<div style="display:flex;gap:100px"><button onpointerdown="this.style.pointerEvents='none'">Drag</button><button onpointerup="document.title='right drop'">Drop</button></div>`,
  });
  await openPage(call, url);
  const page = await snapshot(call);
  await call("mouse", {
    action: "drag",
    ref: ref(page, "button", "Drag"),
    toRef: ref(page, "button", "Drop"),
  });
  assert.equal((await snapshot(call)).title, "right drop");
});

test("click rejects an actionable descendant inserted during hover", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<a id="action" href="#" style="display:inline-block;width:200px;height:80px">Safe</a><script>
      action.onmouseenter=()=>{
        action.onmouseenter=null;
        action.innerHTML='<button style="width:200px;height:80px" onclick="localStorage.wrong=1">Delete</button>';
      };
    </script>`,
  });
  await openPage(call, url);
  await assert.rejects(
    call("click", { ref: await readyRef(call, "link", "Safe") }),
    /changed during hover|stale|element/i,
  );
  const wrong = JSON.parse(
    await call("execute", { script: "return localStorage.getItem('wrong')" }),
  );
  assert.equal(wrong.result, null);
});

test("click rejects a target whose validated coordinates changed on hover", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onmouseenter="this.style.marginLeft='200px'">Move</button><button style="position:absolute;left:8px;top:8px;z-index:-1" onclick="document.title='wrong click'">Wrong</button><script>window.originalSetPointerCapture=Element.prototype.setPointerCapture</script>`,
  });
  await openPage(call, url);
  await assert.rejects(
    call("click", { ref: await readyRef(call, "button", "Move") }),
    /moved after hover/,
  );
  assert.notEqual((await snapshot(call)).title, "wrong click");
  const restored = JSON.parse(
    await call("execute", {
      script:
        "return Element.prototype.setPointerCapture === window.originalSetPointerCapture",
    }),
  );
  assert.equal(restored.result, true);
});

test("pointer press revalidates after the final positioning move", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button style="position:absolute;left:100px">First</button><button style="position:absolute;left:300px" onmousedown="document.title='wrong target'">Other</button><script>const first=document.querySelector('button');first.onmouseenter=()=>{first.style.left=first.style.left==='100px'?'300px':'100px';first.style.zIndex=1}</script>`,
  });
  await openPage(call, url);
  await assert.rejects(
    call("mouse", {
      action: "double_click",
      ref: await readyRef(call, "button", "First"),
    }),
    /moved|stale|element|intersection|covered/i,
  );
  assert.notEqual((await snapshot(call)).title, "wrong target");
});

test("double-click revalidates the target before the second click", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onclick="window.confirm('Before stale target');this.remove()">First</button><button onclick="document.title='wrong second target'">Other</button>`,
  });
  await openPage(call, url);
  const failure = await call("mouse", {
    action: "double_click",
    ref: await readyRef(call, "button", "First"),
  }).catch(String);
  assert.match(failure, /stale|element|intersection|covered/i);
  assert.match(failure, /Before stale target/);
  assert.notEqual((await snapshot(call)).title, "wrong second target");
});

test("double-click checks again after the inter-click pause", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<button onclick="setTimeout(() => this.remove(), 25)">First</button><button onclick="document.title='wrong delayed target'">Other</button>`,
  });
  await openPage(call, url);
  await assert.rejects(
    call("mouse", {
      action: "double_click",
      ref: await readyRef(call, "button", "First"),
    }),
    /stale|element|intersection|covered/i,
  );
  assert.notEqual((await snapshot(call)).title, "wrong delayed target");
});

test("double-click rejects an actionable descendant inserted by the first click", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<a id="action" href="#" style="display:inline-block;width:200px;height:80px">First</a><script>
      action.onclick = () => {
        action.innerHTML = '<button id="delete" style="width:200px;height:80px" onclick="localStorage.wrong=1">Delete</button>';
      };
    </script>`,
    "/other": "Other",
  });
  await openPage(call, url);
  const original = JSON.parse(await call("list_tabs")).current;
  const other = await call("new_tab", { url: url + "/other" });
  await call("select_tab", { id: original });
  await assert.rejects(
    call("mouse", {
      action: "double_click",
      ref: await readyRef(call, "link", "First"),
    }),
    /target changed|stale|element|covered/i,
  );
  const wrong = JSON.parse(
    await call("execute", { script: "return localStorage.getItem('wrong')" }),
  );
  assert.equal(wrong.result, null);
  assert.deepEqual(
    JSON.parse(await call("list_tabs")).ids.sort(),
    [original, other].sort(),
  );
});

test("mouse actions reject covered elements before dispatch", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Covered</title><button onmouseenter="document.querySelector('p').textContent='wrong target'">Target</button><div style="position:absolute;inset:0;background:white"></div><p></p>`,
  });
  await openPage(call, url);
  await call("wait_for", { text: "Target" });
  const target = ref(await snapshot(call), "button", "Target");
  await assert.rejects(
    call("mouse", { action: "hover", ref: target }),
    /covered by another element/,
  );
  assert.doesNotMatch((await snapshot(call)).text, /wrong target/);
});

test("execute rejects a changed frame instead of running in the parent", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Moving parent</title><iframe title="Moving" src="/child"></iframe>`,
    "/child": "<title>Child</title>Child",
    "/changed": "<title>Changed child</title>Changed",
  });
  await openPage(call, url);
  await call("frame", {
    action: "enter",
    ref: await readyRef(call, "frame", "Moving"),
  });
  await call("wait_for", { text: "Child" });
  await call("execute", {
    script: "setTimeout(() => location.href = '/changed', 100); return null",
  });
  await delay(300);
  await assert.rejects(
    call("execute", { script: "return location.pathname" }),
    /document or frame changed/,
  );
  const page = await snapshot(call);
  assert.equal(page.title, "Moving parent");
  assert.equal(page.frame, undefined);
  await call("frame", {
    action: "enter",
    ref: ref(page, "frame", "Moving"),
  });
  await call("wait_for", { text: "Changed" });
  await call("execute", {
    script: "setTimeout(() => location.href = '/changed', 100); return null",
  });
  await delay(300);
  await assert.rejects(
    call("press_key", { key: "Enter" }),
    /document or frame changed/,
  );
  assert.equal((await snapshot(call)).title, "Moving parent");
});

test("execute returns structured results and bounds output by default", async (t) => {
  const { url, call } = await fixture(t, {
    "/": `<title>Execute</title><button>Action</button>`,
  });
  await openPage(call, url);
  await call("wait_for", { text: "Action" });
  const view = await snapshot(call);
  const action = ref(view, "button", "Action");
  const value = JSON.parse(
    await call("execute", {
      script:
        "return {text:arguments[0],count:document.querySelectorAll('button').length}",
      args: ["hello"],
    }),
  );
  assert.deepEqual(value, { result: { text: "hello", count: 1 } });
  const string = JSON.parse(
    await call("execute", { script: "return 'false'" }),
  );
  assert.equal(string.result, "false");
  const globalValue = JSON.parse(
    await call("execute", { script: "window.value = 7; return value" }),
  );
  assert.equal(globalValue.result, 7);
  const lineComment = JSON.parse(
    await call("execute", { script: "return 1; // trailing comment" }),
  );
  assert.equal(lineComment.result, 1);
  await assert.rejects(call("click", { ref: action }), /stale|unknown/i);
  const fresh = ref(await snapshot(call), "button", "Action");
  await assert.rejects(
    call("execute", {
      script:
        "document.body.insertAdjacentHTML('beforeend','Changed'); throw Error('boom')",
    }),
    /javascript error|Script returned an error/,
  );
  await assert.rejects(call("click", { ref: fresh }), /stale|unknown/i);
  await assert.rejects(
    call("execute", { script: "return )" }),
    /valid execution result|javascript error/,
  );
  await assert.rejects(
    call("execute", { script: "alert('Interrupted'); return 42" }),
    /native dialog/,
  );
  await call("dialog", { action: "accept" });
  await assert.rejects(
    call("execute", { script: "return 'x'.repeat(60000)" }),
    /50000/,
  );
});

/**
 * The decision inbox page: plain HTML, CSS and JavaScript, no build step.
 * Phase 7's React UI replaces it. Every piece of decision text goes into the
 * page with textContent, never as HTML.
 */

export const INBOX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Klyro decisions</title>
<link rel="stylesheet" href="/inbox.css">
<script src="/inbox.js" defer></script>
</head>
<body>
<header>
  <h1>Decisions</h1>
  <label class="all"><input type="checkbox" id="all"> Show past decisions</label>
</header>
<div id="passkey"></div>
<p id="status" role="status"></p>
<main id="list"></main>
</body>
</html>
`;

export const INBOX_CSS = `
:root { color-scheme: light dark; --line: #8884; --muted: #888; --accent: #3b6fd4; --warn: #c0392b; --ok: #2e8b57; }
* { box-sizing: border-box; }
body { font: 15px/1.5 system-ui, -apple-system, sans-serif; margin: 0 auto; max-width: 860px; padding: 24px 16px 64px; }
header { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; }
h1 { font-size: 22px; margin: 0 0 16px; }
h2 { font-size: 18px; margin: 0 0 4px; }
h3 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 16px 0 6px; }
.all { color: var(--muted); font-size: 14px; }
#status { min-height: 1.5em; color: var(--muted); }
#status.error { color: var(--warn); }
.card { border: 1px solid var(--line); border-radius: 10px; padding: 16px 18px; margin: 0 0 18px; }
.card.done { opacity: .7; }
.meta { color: var(--muted); font-size: 13px; }
.badge { display: inline-block; font-size: 12px; border-radius: 99px; padding: 1px 9px; margin-right: 6px; border: 1px solid var(--line); }
.badge.ask { border-color: var(--warn); color: var(--warn); }
.badge.agree { border-color: var(--ok); color: var(--ok); }
.badge.disagree { border-color: var(--warn); color: var(--warn); }
ul.evidence { margin: 0; padding-left: 18px; }
.source { color: var(--muted); font-size: 13px; }
.option { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; margin: 8px 0; }
.option.recommended { border-color: var(--accent); }
.option.chosen { border-width: 2px; border-color: var(--ok); }
.option p { margin: 4px 0; }
.option .label { font-weight: 600; }
.example { color: var(--muted); font-size: 14px; }
textarea { width: 100%; min-height: 3em; font: inherit; margin-top: 8px; }
button { font: inherit; padding: 6px 14px; border-radius: 7px; border: 1px solid var(--accent); background: var(--accent); color: white; cursor: pointer; }
button.secondary { background: none; color: var(--accent); }
button:disabled { opacity: .5; cursor: default; }
.answer { margin-top: 10px; }
`;

export const INBOX_JS = `"use strict";
(() => {
  const list = document.getElementById("list");
  const statusLine = document.getElementById("status");
  const passkeyBox = document.getElementById("passkey");
  const showAll = document.getElementById("all");
  let busy = false;

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (key === "class") node.className = value;
      else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function say(text, error) {
    statusLine.textContent = text;
    statusLine.className = error ? "error" : "";
  }

  async function api(path, body) {
    const response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Klyro": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "request failed (" + response.status + ")");
    return data;
  }

  function webauthnReady() {
    return typeof PublicKeyCredential !== "undefined" &&
      typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function" &&
      typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function";
  }

  async function registerPasskey() {
    if (!webauthnReady()) return say("This browser cannot create passkeys from this page; use a current Safari, Chrome or Firefox.", true);
    try {
      const options = await api("/api/passkey/options", {});
      const credential = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
      await api("/api/passkey/register", { response: credential.toJSON() });
      say("Passkey registered.");
      await load();
    } catch (error) {
      say("The passkey was not registered: " + error.message, true);
    }
  }

  async function answer(view, chosen, note) {
    if (busy) return;
    busy = true;
    const id = view.decision.posted.id;
    try {
      let assertion;
      if (view.needsSignature) {
        if (!webauthnReady()) throw new Error("this browser cannot sign with a passkey from this page");
        const options = await api("/api/decisions/" + id + "/challenge", { chosen, note });
        const credential = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
        assertion = credential.toJSON();
      }
      const result = await api("/api/decisions/" + id + "/answer", { chosen, note, digest: view.decision.digest, assertion });
      say("Answered " + id + (result.told ? "." : "; the track's manager could not be told, it finds the answer when it next looks."));
      await load();
    } catch (error) {
      say("Not answered: " + error.message, true);
    } finally {
      busy = false;
    }
  }

  function card(view) {
    const d = view.decision;
    const p = d.posted;
    const open = d.status !== "withdrawn" && !d.acted;
    const chosen = d.answer ? d.answer.chosen : null;
    const blind = d.blindPick;
    const badges = el("div", {},
      p.askFirst ? el("span", { class: "badge ask" }, "asks first: " + p.askFirst + (view.needsSignature ? " (passkey)" : "")) : null,
      p.important ? el("span", { class: "badge" }, "important") : null,
      blind && blind.state === "done"
        ? el("span", { class: "badge " + (blind.picked === p.recommended ? "agree" : "disagree") }, blind.picked === p.recommended ? "second pick agrees" : "second pick disagrees")
        : null,
      d.status === "withdrawn" ? el("span", { class: "badge" }, "withdrawn") : null,
      d.acted ? el("span", { class: "badge" }, "acted on") : null,
      d.answer && view.needsSignature ? el("span", { class: "badge " + (view.signature.state === "signed" ? "agree" : "disagree") }, view.signature.state === "signed" ? "signed" : "not signed") : null,
    );
    const note = el("textarea", { placeholder: "Note for the session (optional)" });
    if (d.answer) note.value = d.answer.note;
    const ordered = [...p.options].sort((a, b) => (a.id === p.recommended ? -1 : b.id === p.recommended ? 1 : 0));
    const options = ordered.map((o) =>
      el("div", { class: "option" + (o.id === p.recommended ? " recommended" : "") + (o.id === chosen ? " chosen" : "") },
        el("p", { class: "label" }, o.label, o.id === p.recommended ? " (recommended)" : "", o.id === chosen ? " (your answer)" : ""),
        el("p", {}, o.effect),
        el("p", { class: "example" }, "Example: " + o.example),
        open ? el("button", { class: o.id === p.recommended ? "" : "secondary", onclick: () => answer(view, o.id, note.value) },
          (view.needsSignature ? "Sign: " : "Choose: ") + o.label) : null,
      ),
    );
    return el("section", { class: "card" + (open ? "" : " done") },
      el("h2", {}, p.question),
      el("div", { class: "meta" }, p.track + (p.ticket ? " · " + p.ticket : "") + (p.pr ? " · PR " + p.pr : "") + " · asked by " + p.session + " · " + new Date(d.postedAt).toLocaleString()),
      badges,
      el("h3", {}, "Why you"), el("p", {}, p.why),
      el("h3", {}, "What was checked"),
      el("ul", { class: "evidence" }, p.evidence.map((e) => el("li", {}, e.fact, " ", el("span", { class: "source" }, "(" + e.source + ")")))),
      el("h3", {}, "Recommendation"), el("p", {}, p.recommendedBecause),
      blind && blind.state === "done" ? [el("h3", {}, "Second, blind pick"), el("p", {}, blind.picked + ": " + blind.reason)] : null,
      blind && blind.state === "pending" ? el("p", { class: "meta" }, "The second, blind pick is still running.") : null,
      blind && blind.state === "failed" ? el("p", { class: "meta" }, "The second pick failed: " + blind.error) : null,
      el("h3", {}, "Options"), options,
      open ? note : (d.answer && d.answer.note ? el("p", { class: "meta" }, "Note: " + d.answer.note) : null),
      el("p", { class: "meta" }, "Meanwhile: " + p.meanwhile),
      d.withdrawn ? el("p", { class: "meta" }, "Withdrawn: " + d.withdrawn.reason) : null,
    );
  }

  async function load() {
    try {
      const data = await api("/api/decisions" + (showAll.checked ? "?all=1" : ""));
      passkeyBox.replaceChildren(data.passkey ? "" : el("p", {}, "No passkey yet. Answers to risky decisions need one. ",
        el("button", { onclick: registerPasskey }, "Register a passkey")));
      list.replaceChildren(...(data.decisions.length === 0 ? [el("p", { class: "meta" }, "Nothing waits for you.")] : data.decisions.map(card)));
    } catch (error) {
      say("Could not load decisions: " + error.message, true);
    }
  }

  showAll.addEventListener("change", load);
  load();
  // Refreshes while visible, but never under a note being typed.
  setInterval(() => {
    const typing = document.activeElement && document.activeElement.tagName === "TEXTAREA";
    if (!busy && !typing && document.visibilityState === "visible") load();
  }, 15000);
})();
`;

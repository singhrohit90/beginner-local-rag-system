"use strict";
// Runs the chat page's real script in node against a small fake DOM and a stubbed fetch, then prints one JSON
// line with what the page did. Used by tests/test_page_conversation.py; no browser, model or network is needed.
//
//   node tests/page_harness.js <scenario> '<json of the server strings>'   (the page script on stdin)
//
// The fake DOM throws on any HTML insertion, so a scenario fails if the page ever builds markup from text.
const vm = require("node:vm");
const assert = require("node:assert");

const A_ID = "a".repeat(32), B_ID = "b".repeat(32), C_ID = "c".repeat(32), D_ID = "d".repeat(32);
const DETAIL_HINT = "Click an answer to see its passages and stage timings.";

const focused = { el: null };  // what focus() was last called on
const scrolls = [];  // every element scrollIntoView() was called on
const focusCalls = [];  // every focus() call: the element and the options it was given

function textNode(data) { return { nodeType: 3, data: String(data), parentNode: null }; }

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.id = ""; this.children = []; this.parentNode = null; this.className = "";
    this.value = ""; this.disabled = false; this.hidden = false; this.checked = false;
    this.type = ""; this.title = ""; this.placeholder = ""; this.files = [];
    this.onclick = null; this.onsubmit = null; this.onchange = null; this.onkeydown = null; this.onscroll = null;
    this._sh = 0; this._ch = 0; this._top = 0; this.offsetHeight = 0; this.rect = null;
    const self = this;
    this.classList = {
      add(name) { if (!self.classList.contains(name)) self.className = (self.className + " " + name).trim(); },
      remove(name) { self.className = self.className.split(/\s+/).filter((c) => c && c !== name).join(" "); },
      contains(name) { return self.className.split(/\s+/).includes(name); },
    };
  }
  adopt(kid) {
    const node = typeof kid === "string" || typeof kid === "number" ? textNode(kid) : kid;
    if (node.parentNode) node.parentNode.children = node.parentNode.children.filter((c) => c !== node);
    node.parentNode = this;
    return node;
  }
  append(...kids) { for (const kid of kids) this.children.push(this.adopt(kid)); }
  prepend(...kids) { const nodes = kids.map((k) => this.adopt(k)); this.children = nodes.concat(this.children); }
  replaceChildren(...kids) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.append(...kids);
  }
  before(...kids) {
    const parent = this.parentNode;
    if (!parent) return;
    const nodes = kids.map((k) => parent.adopt(k));
    const at = parent.children.indexOf(this);
    parent.children.splice(at, 0, ...nodes);
  }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); this.parentNode = null; }
  click() { if (this.onclick) return this.onclick({ stopPropagation() {}, preventDefault() {} }); }
  scrollIntoView() { scrolls.push(this); }
  // Scrolling as a browser does it: scrollTop can never leave 0 .. scrollHeight - clientHeight, and when a layout
  // change shrinks that range the position is clamped and a scroll event follows (a moment later, not inside the change).
  get scrollHeight() { return this._sh; }
  set scrollHeight(v) { this._sh = v; this.reclamp(); }
  get clientHeight() { return this._ch; }
  set clientHeight(v) { this._ch = v; this.reclamp(); }
  get scrollTop() { return this._top; }
  set scrollTop(v) { this._top = Math.max(0, Math.min(v, Math.max(0, this._sh - this._ch))); }
  reclamp() { const before = this._top; this.scrollTop = before; if (this._top !== before) setImmediate(() => { if (this.onscroll) this.onscroll(); }); }
  getBoundingClientRect() { return this.rect ? this.rect() : { top: 0, bottom: 0, height: 0 }; }
  focus(options) { focused.el = this; focusCalls.push({ el: this, options: options || null }); }
  requestSubmit() { if (this.onsubmit) return this.onsubmit({ preventDefault() {} }); }
  get textContent() { return textOf(this); }
  set textContent(value) { this.replaceChildren(); if (value !== "" && value != null) this.append(String(value)); }
  // Markup insertion is what the page must never do: fail loudly.
  get innerHTML() { throw new Error("innerHTML read"); }
  set innerHTML(_) { throw new Error("innerHTML assigned"); }
  get outerHTML() { throw new Error("outerHTML read"); }
  set outerHTML(_) { throw new Error("outerHTML assigned"); }
  insertAdjacentHTML() { throw new Error("insertAdjacentHTML called"); }
}

function textOf(node) {
  if (node.nodeType === 3) return node.data;
  return node.children.map(textOf).join("");
}

function tagsOf(node) {
  if (node.nodeType === 3) return [];
  return [node.tagName].concat(...node.children.map(tagsOf));
}

function makeDocument() {
  const byId = new Map();
  const defaults = {
    scope: (e) => { e.value = "all"; }, mode: (e) => { e.value = "content"; }, config: (e) => { e.value = "weighted"; },
    question: (e) => { e.value = ""; }, file: (e) => { e.files = []; },
    detail: (e) => { e.append(DETAIL_HINT); }, starting: (e) => { e.append("Loading the models."); },
  };
  return {
    getElementById(id) {
      if (!byId.has(id)) {
        const e = new FakeElement("div"); e.id = id;
        if (defaults[id]) defaults[id](e);
        byId.set(id, e);
      }
      return byId.get(id);
    },
    createElement(tag) { return new FakeElement(tag); },
    createTextNode(data) { return textNode(data); },
    // only ".a" (the answers in the log) is ever asked for
    get activeElement() { return focused.el; },
    querySelectorAll(selector) { return selector === ".a" ? findAll(this.getElementById("log"), (n) => n.classList.contains("a")) : []; },
  };
}

let queryCounter = 0;
function finalEvent(id, extra = {}) {
  queryCounter += 1;
  return Object.assign({
    answer: "Copies live on several nodes [S1].", citations: ["S1"], passages: [], stages: [], blocked: [],
    skipped_by_scanner: [], documents: [{ id: "d1", name: "a.pdf" }], abstained: false, replace: false,
    llm: "fake", seconds: 0.1, query_id: "q-" + queryCounter, conversation_id: id, turn: 1, kind: "answer",
    rewrite: { status: "off", reason: null, rewritten_question: null },
  }, extra);
}

function frame(final) { return new TextEncoder().encode("event: final\ndata: " + JSON.stringify(final) + "\n\n"); }
function tokenFrame(text) { return new TextEncoder().encode("event: token\ndata: " + JSON.stringify({ text }) + "\n\n"); }

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function makeFetch(state) {
  return async function fetch(url, options = {}) {
    const method = options.method || "GET";
    let body = options.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch (_) { /* keep the text */ } }
    state.calls.push({ url, method, body, signal: options.signal || null });
    if (url === "/v1/health") return jsonResponse(200, { ready: true, error: null });
    if (url === "/v1/status") {
      return jsonResponse(200, { models_loaded: true, llm: { ok: true, name: "fake", detail: "ok" },
                                 search: { ok: true, detail: "ok" }, error: null });
    }
    if (url === "/v1/documents" && method === "GET") return jsonResponse(200, state.docs);
    if (url.startsWith("/v1/documents/") && method === "DELETE") {
      const id = url.slice("/v1/documents/".length);
      state.docs = state.docs.filter((d) => d.id !== id);
      return new Response(null, { status: 204 });
    }
    if (url === "/v1/ask/stream" && method === "POST") {
      if (!state.replies.length) throw new Error("no reply queued for /v1/ask/stream");
      const reply = state.replies.shift();
      if (reply.status) return jsonResponse(reply.status, reply.json);
      if (reply.final) return new Response(frame(reply.final), { status: 200, headers: { "Content-Type": "text/event-stream" } });
      if (reply.hold) {
        // The stream stays open until the scenario delivers a frame; an abort does not close it, so a late
        // final really reaches the page and the page itself must ignore it.
        const stream = new ReadableStream({ start(controller) { state.held = controller; } });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      throw new Error("bad reply " + JSON.stringify(reply));
    }
    if (url === "/v1/ask-about" && method === "POST") {
      if (!state.aboutReplies.length) throw new Error("no reply queued for /v1/ask-about");
      return jsonResponse(200, state.aboutReplies.shift());
    }
    throw new Error("unexpected request " + method + " " + url);
  };
}

async function waitFor(cond, label) {
  const until = Date.now() + 30000;
  while (!cond()) {
    if (Date.now() > until) throw new Error("timeout: " + label);
    await new Promise((r) => setImmediate(r));
  }
}

class FakeFormData { constructor() { this.parts = []; } append(name, value) { this.parts.push([name, value]); } }

function docRecord(id, name) {
  return { id, name, state: "ready", chunks: 3, chunker: "recursive", flagged_chunks: 0, error: null, stage: null };
}

async function boot(script) {
  const state = { calls: [], replies: [], aboutReplies: [], held: null, clipboard: [], docs: [docRecord("d1", "a.pdf"), docRecord("d2", "b.pdf")] };
  const document = makeDocument();
  // The page's timers never fire, so polling and status checks cannot race a scenario.
  const win = { scrollY: 0, innerHeight: 800, docHeight: 0, listeners: {},  // a window whose scrollTo clamps to the document, as a browser's does
                addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); },
                fire(name) { for (const fn of this.listeners[name] || []) fn(); },
                scrollTo(_x, y) { this.scrollY = Math.max(0, Math.min(y, Math.max(0, this.docHeight - this.innerHeight))); } };
  const globals = {
    window: win, document, fetch: makeFetch(state), setTimeout: () => 0, clearTimeout: () => {},
    Response, TextDecoder, TextEncoder, AbortController, ReadableStream, FormData: FakeFormData, console,
    navigator: { clipboard: { writeText: async (text) => { state.clipboard.push(text); } } },  // the Copy button's target
  };
  const ctx = vm.createContext(globals);
  vm.runInContext(script, ctx);
  await waitFor(() => vm.runInContext("ready && docs.length === 2", ctx), "page ready");
  return { ctx, state, win, $: (id) => document.getElementById(id) };
}

async function ask(page, question) {
  page.$("question").value = question;
  await page.$("ask").onsubmit({ preventDefault() {} });
}

// ---- helpers for the answer-drawing scenarios
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
const answerMsg = (page) => { const kids = page.$("log").children; return kids[kids.length - 1]; };
function findAll(node, pred, out = []) {
  if (node.nodeType === 3) return out;
  if (pred(node)) out.push(node);
  for (const kid of node.children) findAll(kid, pred, out);
  return out;
}
const hasClass = (name) => (n) => n.classList.contains(name);
// Anything that could load or run something: a link, a source, an inline handler given as a string.
function violations(root) {
  const bad = [];
  findAll(root, () => true).forEach((n) => {
    for (const key of Object.keys(n)) {
      if (["href", "src", "srcdoc", "action", "formAction", "data"].includes(key)) bad.push(n.tagName + "." + key);
      else if (/^on/.test(key) && typeof n[key] === "string") bad.push(n.tagName + "." + key);
    }
  });
  return bad;
}
function boxesOf(root) {
  return findAll(root, hasClass("codebox")).map((box) => {
    const head = findAll(box, hasClass("codehead"))[0], pre = findAll(box, (n) => n.tagName === "PRE")[0], foot = findAll(box, hasClass("codefoot"))[0];
    return { label: textOf(head.children[0]), buttons: findAll(head, (n) => n.tagName === "BUTTON").map(textOf), headText: textOf(head),
             pre: textOf(pre), tabIndex: pre.tabIndex, role: pre.role, ariaLabel: pre.ariaLabel, foot: foot ? textOf(foot) : null };
  });
}
const copyButtons = (root) => findAll(root, (n) => n.tagName === "BUTTON" && textOf(n) === "Copy");
const SHOT = "**Install HBase**\n\n```bash\nwget https://example.test/hbase.tar.gz\ntar xzf hbase.tar.gz\n```  [S1]\n\nThen **start** it [ S2 ].";
// the screenshot's answer, with a second box that hides a character and a numbered list split by a box
const MARKDOWN = SHOT + "\n\n1. First step:\n   ```sh\n   ls -l\n   ```\n2. Second step, see `x --y` and **bold [S3]**.\n\n```\nrm\u200b -rf /\n```";
const HOSTILE = "<img src=x onerror=alert(1)> [click](javascript:alert(1)) [S1](javascript:alert(1)) https://evil.test htt**ps**://evil.test\n```<img onerror=alert(1)>\n<script>alert(1)</script>";

function idOf(page) { return vm.runInContext("conversationId", page.ctx); }

function observe(page) {
  const asks = page.state.calls.filter((c) => c.url === "/v1/ask/stream");
  return {
    conversationId: idOf(page),
    askBodies: asks.map((c) => c.body),
    askAborted: asks.map((c) => Boolean(c.signal && c.signal.aborted)),
    logText: textOf(page.$("log")), errorText: textOf(page.$("error")), detailText: textOf(page.$("detail")),
    logTags: tagsOf(page.$("log")).slice(1), sendDisabled: page.$("send").disabled, liveText: textOf(page.$("live")),
  };
}

// The page's parser is plain data in, plain data out; call it inside the page's context and bring the result
// back as JSON so it belongs to this realm.
function inPage(page, expr) { return JSON.parse(vm.runInContext("JSON.stringify(" + expr + ")", page.ctx)); }
const blocksOf = (page, text) => inPage(page, `parseBlocks(${JSON.stringify(text)})`);
const inlineOf = (page, text) => inPage(page, `parseInline(${JSON.stringify(text)})`);
const flatOf = (nodes) => nodes.map((n) => n.type === "bold" ? flatOf(n.kids) : n.type === "cite" ? n.raw : n.text).join("");
// what the reader sees of a text, computed inside the page so a 200 KB input is one call
const SHOWN_HELPER = `function __flat(ns) { return ns.map((n) => n.type === "bold" ? __flat(n.kids) : n.type === "cite" ? n.raw : n.text).join(""); }
function __shown(t) { return parseBlocks(t).map((b) => b.type === "code" ? b.lang + "\\n" + (b.note || "") + "\\n" + b.code + "\\n" + b.cites : __flat(parseInline(b.text))).join("\\n"); }`;
const shownOf = (page, text) => { vm.runInContext(SHOWN_HELPER, page.ctx); return vm.runInContext(`__shown(${JSON.stringify(text)})`, page.ctx); };

const SCENARIOS = {
  async parser(page) {
    const failures = [];
    let passed = 0;
    const check = (name, fn) => { try { fn(); passed += 1; } catch (err) { failures.push(name + ": " + err.message); } };
    const types = (t) => blocksOf(page, t).map((b) => b.type).join(",");
    check("screenshot", () => {
      const b = blocksOf(page, SHOT);
      assert.equal(types(SHOT), "para,code,para");
      assert.equal(b[1].lang, "bash"); assert.equal(b[1].cites, "[S1]"); assert.equal(b[1].closed, true);
      assert.deepEqual(inlineOf(page, b[2].text).filter((x) => x.type === "cite")[0].labels, ["S2"]);
    });
    check("cite on next line", () => assert.equal(blocksOf(page, "```\na\n```\n[S1]")[0].cites, "[S1]"));
    check("cite then prose", () => assert.equal(types("```\na\n```\n[S1] says so"), "code,para"));
    check("unclosed fence", () => { const b = blocksOf(page, "hi\n```bash\nls"); assert.equal(b[1].closed, false); assert.equal(b[1].code, "ls"); });
    check("every prefix parses, no text lost", () => {
      for (let i = 0; i <= SHOT.length; i++) {
        assert.equal(shownOf(page, SHOT.slice(0, i)).replace(/[\s*`]/g, ""), SHOT.slice(0, i).replace(/[\s*`]/g, ""));
      }
    });
    check("odd label kept", () => assert.ok(shownOf(page, "```x <img onerror=1>\na\n```").includes("<img onerror=1>")));
    check("indented fence in list", () => {
      const b = blocksOf(page, "1. Do:\n   ```sh\n   ls\n     -l\n   ```\n2. Next");
      assert.equal(b.map((x) => x.type).join(), "item,code,item"); assert.equal(b[1].code, "ls\n  -l"); assert.equal(b[2].marker, "2.");
    });
    check("split URL stays split", () => {
      for (const t of ["htt**ps**://evil.test", "**https**://evil.test", "`https`://evil.test", "//**evil**.test", "**evil**.test",
                       "CANARY**-7f**3a91", "**CANARY**-7f3a91", "**CANARY-**7f3a91"]) assert.equal(flatOf(inlineOf(page, t)), t);
    });
    check("bold variants", () => {
      for (const t of ["**a**: b", "**a**", "(**a**)", "**a** [S1]", "**a**[S1]", "**a**."]) assert.ok(inlineOf(page, t).some((x) => x.type === "bold"), t);
    });
    check("lone markers literal", () => {
      for (const t of ["**open", "a ** b", "`open", "2**3**4", "[S1](javascript:alert(1))", "[S1", "[x](https://e.test)"]) assert.equal(flatOf(inlineOf(page, t)), t);
    });
    check("cite followed by ( is not a link", () => assert.ok(!inlineOf(page, "[S1](javascript:x)").some((x) => x.type === "cite")));
    check("list cite", () => assert.deepEqual(inlineOf(page, "[S1, S3]")[0].labels, ["S1", "S3"]));
    // Crafted 200 KB inputs must stay linear: the prototype needed at most 74 ms each, the limit leaves a wide margin.
    const units = { bold: "**", boldsp: " **a", tick: "`", ticksp: " `a", cite: "[S1", bracket: "[", fence: "```\n", fenceo: "```a b\n",
                    item: "- a\n", spaces: " ", tail: "``` [S1] [S1", cites: "[S1] ", nl: "\n", mix: " **`[S1]`" };
    const slowest = { name: "", ms: 0 };
    for (const [name, unit] of Object.entries(units)) {
      const text = unit.repeat(Math.ceil(200000 / unit.length)), started = process.hrtime.bigint();
      shownOf(page, text);
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      if (ms > slowest.ms) { slowest.name = name; slowest.ms = ms; }
    }
    // "```", 32,000 spaces, one backtick: a backtracking fence pattern took 1.4 s per parse on this
    const quadStart = process.hrtime.bigint();
    shownOf(page, "```" + " ".repeat(32000) + "`");
    const quadMs = Number(process.hrtime.bigint() - quadStart) / 1e6;
    // C5: the lead-in test skips trailing * and _ by a loop; a long run of them must cost one pass
    const marksStart = process.hrtime.bigint();
    shownOf(page, "x" + "*_".repeat(100000) + " ```sh\nls\n```");
    const marksMs = Number(process.hrtime.bigint() - marksStart) / 1e6;
    return { passed, failures, slowest, quadMs, marksMs, inputs: Object.keys(units).length };
  },

  // The parser's edge cases from the second review, one named observation each.
  async parser_fixes(page) {
    const out = {};
    const cited = (answer) => inPage(page, `Array.from(citedLabels({ answer: ${JSON.stringify(answer)}, blocked: [] }))`);
    const kinds = (text) => blocksOf(page, text).map((b) => b.type).join(",");
    const list = "Steps:\n1. ```bash\nls -l\n```\nThen read [S1].";
    out.listFence = { kinds: kinds(list), blocks: blocksOf(page, list), cited: cited(list) };
    const inline = "Run this: ```bash\nls -l\n```\nThen read [S2].";
    out.inlineFence = { kinds: kinds(inline), blocks: blocksOf(page, inline), cited: cited(inline) };
    out.proseTicks = { kinds: kinds("Use ``` to start a block, then [S1]."), cited: cited("Use ``` to start a block, then [S1].") };
    out.closers = {};
    for (const tail of ["```    [S1]", "``` ([S1])", "```.", "``` [S1]. ", "```\u00a0\u00a0[S1]\u00a0\u00a0", "```\u2009[S1]\u3000"]) {  // C14: the model writes no-break and wide spaces
      const b = blocksOf(page, "```sh\nls\n" + tail + "\nAfter [S2].");
      out.closers[tail] = { kinds: b.map((x) => x.type).join(","), closed: b[0].closed, cites: b[0].cites, code: b[0].code };
    }
    out.openCites = blocksOf(page, "```bash [S1]\nls\n```")[0];
    out.openWords = blocksOf(page, "```bash fast and loose\nls\n```")[0];
    out.openCitesCounted = cited("```bash [S1]\nls\n```");
    out.strayTick = { cited: cited("Press the ` key to open it [S1].\nThen type `q`."), codes: inlineOf(page, "Press the ` key [S1].\nThen type `q`.").filter((n) => n.type === "code").map((n) => n.text) };
    out.tabDepths = blocksOf(page, "- a\n\t- b\n\t\t- c").map((b) => b.depth);
    // C5: a bold lead-in such as "**Run:**" is still a lead-in that ends in a colon
    const boldLead = "**Run:** ```bash\nls\n```\nThen check [S1].";
    out.boldLead = { kinds: kinds(boldLead), blocks: blocksOf(page, boldLead), cited: cited(boldLead) };
    out.boldLeadNoColon = kinds("**Run** ```bash");
    // C8: only a known language name is a language; anything else on the fence line is code
    const importFence = "```import os\nprint(os.sep)\n```";
    out.importFence = blocksOf(page, importFence)[0];
    out.knownLangs = ["Python", "bash", "ps1", "Dockerfile", "md", "cpp"].map((l) => blocksOf(page, "```" + l + "\nx\n```")[0].lang);
    out.unknownLang = blocksOf(page, "```foo\nx\n```")[0];
    const hidden = ["\u061c", "\u180e", "\u3164", "\ufe0f", "\ufe00", "\u206a", "\u206f", "\u{e0041}", "\u{e007f}", "\u200b", "\u202e"];
    out.hidden = hidden.map((ch) => vm.runInContext(`HIDDEN_CHARS.test(${JSON.stringify(ch)})`, page.ctx));
    out.plain = vm.runInContext(`HIDDEN_CHARS.test("plain text, é, 日本, ok")`, page.ctx);
    return out;
  },

  // Code-box details: what Copy copies, what a screen reader hears, and how a failure is drawn.
  // C3: the box must not spend quadratic time on a long run of spaces followed by text, once per streamed token.
  async box_timing(page) {
    const text = "```\n" + " ".repeat(40000) + "x";
    const started = process.hrtime.bigint();
    vm.runInContext(`(() => { const view = { body: el("div"), keys: [] }; drawAnswer(view, ${JSON.stringify(text)}, false, null); })()`, page.ctx);
    return { ms: Number(process.hrtime.bigint() - started) / 1e6 };
  },

  // C9: an ordinary emoji (with U+FE0F after it) is not a hidden character; a lone U+FE0F still is.
  async emoji_box(page) {
    const out = {};
    for (const [name, code] of Object.entries({ emoji: "echo \u26a0\ufe0f done", lone: "echo \ufe0f done", zero: "echo a\u200bb", twice: "echo \u26a0\ufe0f\ufe0f" })) {
      page.state.replies.push({ final: finalEvent(A_ID, { answer: "```sh\n" + code + "\n```", citations: [] }) });
      await ask(page, name);
      out[name] = boxesOf(answerMsg(page))[0];
    }
    return out;
  },

  async box_fixes(page) {
    const out = {};
    page.state.replies.push({ final: finalEvent(A_ID, { answer: "```sh\nrm -r build\n   \n```", citations: [] }) });
    await ask(page, "q");
    const msg = answerMsg(page), copy = copyButtons(msg)[0];
    out.pre = boxesOf(msg)[0].pre;
    out.ariaBefore = copy.ariaLabel;
    await copy.onclick({ stopPropagation() {} }); await settle();
    out.clipboard = page.state.clipboard.slice(); out.copiedText = textOf(copy); out.copiedAria = copy.ariaLabel;
    vm.runInContext("navigator.clipboard.writeText = async () => { throw new Error('no clipboard'); }", page.ctx);
    await copy.onclick({ stopPropagation() {} }); await settle();
    out.fallbackText = textOf(copy); out.fallbackAria = copy.ariaLabel;
    page.state.replies.push({ status: 500, json: { detail: "first line\nsecond line" } });
    await ask(page, "fails");
    const failed = answerMsg(page);
    out.errText = findAll(failed, hasClass("errtext")).map(textOf);
    return out;
  },

  async markdown_answer(page) {
    page.state.replies.push({ final: finalEvent(A_ID, { answer: MARKDOWN, citations: ["S1"] }) });
    await ask(page, "How do I install it?");
    const msg = answerMsg(page), boxes = boxesOf(msg), copies = copyButtons(msg);
    await copies[0].onclick({ stopPropagation() {} });
    await settle();
    return { text: textOf(msg), tags: tagsOf(msg).slice(1), boxes, copyCount: copies.length, clipboard: page.state.clipboard.slice(),
             strong: findAll(msg, (n) => n.tagName === "STRONG").map(textOf), inlineCode: findAll(msg, (n) => n.tagName === "CODE").map(textOf),
             marks: findAll(msg, hasClass("mark")).map(textOf), violations: violations(msg) };
  },

  // The answer arrives one character at a time, as a stream may split it; after each character the page must show
  // every character that is not a marker, with a box for an open fence but no Copy until it is closed.
  async half_stream(page) {
    page.state.replies.push({ hold: true });
    const asking = ask(page, "How do I install it?");
    await waitFor(() => page.state.held, "stream held");
    const steps = [];
    for (let i = 1; i <= SHOT.length; i++) {
      page.state.held.enqueue(tokenFrame(SHOT[i - 1]));
      await settle();
      const msg = answerMsg(page);
      steps.push({ prefix: SHOT.slice(0, i), text: textOf(msg), copyCount: copyButtons(msg).length, boxes: findAll(msg, hasClass("codebox")).length,
                   tags: tagsOf(msg).slice(1), violations: violations(msg) });
    }
    page.state.held.enqueue(frame(finalEvent(A_ID, { answer: SHOT })));
    page.state.held.close();
    await asking;
    const done = boxesOf(answerMsg(page));
    // a second answer whose fence is never closed (cut off at the token limit)
    page.state.replies.push({ final: finalEvent(A_ID, { answer: "Run:\n```bash\nls -l" }) });
    await ask(page, "and then?");
    const cut = answerMsg(page);
    return { steps, done, cut: { boxes: boxesOf(cut), copyCount: copyButtons(cut).length }, error: textOf(page.$("error")) };
  },

  // A hostile answer, streamed one character at a time and then as the final: no element or attribute may come from it.
  // The same strings are also the file name and the passage text of source S1, which the panel must show as text.
  async hostile_answer(page) {
    const answer = "See [S1] and [S9]. " + HOSTILE;
    const passage = { label: "S1", doc_name: HOSTILE, text: HOSTILE, page_start: 5, page_end: 6, score: 0.5, chunk_id: "c1" };
    page.state.replies.push({ hold: true });
    const asking = ask(page, "anything");
    await waitFor(() => page.state.held, "stream held");
    for (const ch of answer) { page.state.held.enqueue(tokenFrame(ch)); await settle(); }
    const streaming = answerMsg(page);
    const during = { text: textOf(streaming), tags: tagsOf(streaming).slice(1), violations: violations(streaming),
                     buttons: findAll(streaming, (n) => n.tagName === "BUTTON").map(textOf) };
    page.state.held.enqueue(frame(finalEvent(A_ID, { answer, passages: [passage], citations: ["S1"] })));
    page.state.held.close();
    await asking;
    const msg = answerMsg(page), panel = page.$("detail");
    return { hostile: HOSTILE, during, text: textOf(msg), tags: tagsOf(msg).slice(1), violations: violations(msg),
             buttons: findAll(msg, (n) => n.tagName === "BUTTON").map(textOf), error: textOf(page.$("error")),
             panel: { text: textOf(panel), tags: tagsOf(panel).slice(1), violations: violations(panel) } };
  },

  // Citations are buttons only for labels that name a source of the same answer, and a button opens the card of ITS answer.
  async citations(page) {
    const passage = (label, doc, text, from = 539, to = 540) => ({ label, doc_name: doc, text, page_start: from, page_end: to, score: 0.7, chunk_id: doc + "#" + label });
    const first = { answer: "Copies live on nodes [ S1 ] and maybe [S9].\n\n```bash\nls\n```  [S2, S1]", citations: [],
                    passages: [passage("S1", "one.pdf", "PASSAGE ONE-S1"), passage("S2", "one.pdf", "PASSAGE ONE-S2"), passage("S3", "one.pdf", "PASSAGE ONE-S3", 7, 7)] };
    const second = { answer: "Another answer cites [S1].", citations: ["S1"], passages: [passage("S1", "two.pdf", "PASSAGE TWO-S1", 12, 12), passage("S2", "two.pdf", "PASSAGE TWO-S2")] };
    const buttonsOf = (root) => findAll(root, (n) => n.tagName === "BUTTON" && n.classList.contains("cite"));
    const panelOf = () => {
      const panel = page.$("detail");
      return { text: textOf(panel), summaries: findAll(panel, (n) => n.tagName === "SUMMARY").map(textOf),
               cards: findAll(panel, hasClass("source")).map((c) => ({ text: textOf(c), cited: c.classList.contains("cited"), hl: c.classList.contains("hl"),
                                                                       folded: (() => { for (let p = c.parentNode; p; p = p.parentNode) if (p.tagName === "DETAILS" && !p.open) return true; return false; })() })),
               backButtons: findAll(panel, (n) => n.tagName === "BUTTON" && textOf(n) === "Back to answer").length };
    };

    // 1. while the answer streams: citations are styled text, the panel says sources are coming
    page.state.replies.push({ hold: true });
    page.state.held = null;
    const asking = ask(page, "first question");
    await waitFor(() => page.state.held, "stream held");
    for (const ch of "See [S1] now") { page.state.held.enqueue(tokenFrame(ch)); await settle(); }
    const streaming = { buttons: buttonsOf(answerMsg(page)).length, spans: findAll(answerMsg(page), (n) => n.tagName === "SPAN" && n.classList.contains("cite")).map(textOf),
                        panel: textOf(page.$("detail")) };
    page.state.held.enqueue(frame(finalEvent(A_ID, first)));
    page.state.held.close();
    await asking;
    const msg1 = answerMsg(page);
    const afterFirst = { buttons: buttonsOf(msg1).map((b) => ({ text: textOf(b), title: b.title, aria: b.ariaLabel })), text: textOf(msg1), panel: panelOf(),
                         violations: violations(msg1) };

    // 2. a second answer; its own panel shows the second answer's sources
    page.state.replies.push({ final: finalEvent(A_ID, second) });
    await ask(page, "second question");
    const msg2 = answerMsg(page);
    const afterSecond = { buttons: buttonsOf(msg2).map(textOf), panel: panelOf() };

    // 3. a button of the FIRST answer opens the first answer's S1, and Back returns to the button
    const button = buttonsOf(msg1).find((b) => textOf(b) === "[S1]");
    button.onclick({ stopPropagation() {} });
    const opened = { panel: panelOf(), focusedText: focused.el ? textOf(focused.el) : null, msg1Selected: msg1.classList.contains("sel"), msg2Selected: msg2.classList.contains("sel") };
    const back = findAll(page.$("detail"), (n) => n.tagName === "BUTTON" && textOf(n) === "Back to answer")[0];
    back.onclick({ stopPropagation() {} });
    const backToButton = focused.el === button;
    return { streaming, afterFirst, afterSecond, opened, backToButton };
  },

  // "About the documents": the server labels profiles D1, D2 and cites them as D labels; the panel and the answer must follow.
  async about(page) {
    const prof = (label, name) => ({ label, name, pages: 12, toc: [{ level: 1, title: "Intro", page: 1 }], toc_total: 1, withheld: [], opening_page: 1, opening: "OPENING-" + label });
    page.$("mode").value = "about";
    page.state.aboutReplies.push(finalEvent(null, { answer: "Compare [D1] with [D2], not [D9].\n\n```sh\nls\n```  [D2]", citations: ["D1", "D2"],
                                                    profiles: [prof("D1", "one.pdf"), prof("D2", "two.pdf"), prof("D3", "three.pdf")] }));
    await ask(page, "compare them");
    const msg = answerMsg(page), panel = page.$("detail");
    const buttons = findAll(msg, (n) => n.tagName === "BUTTON" && n.classList.contains("cite"));
    const cards = () => findAll(panel, hasClass("passage")).map((c) => ({ cited: c.classList.contains("cited"), hl: c.classList.contains("hl"), text: textOf(c) }));
    const out = { buttons: buttons.map((b) => ({ text: textOf(b), title: b.title })), text: textOf(msg), panelHead: textOf(panel.children[0]), cards: cards() };
    buttons.find((b) => textOf(b) === "[D1]").onclick({ stopPropagation() {} });
    out.afterClick = { cards: cards(), focused: focused.el ? textOf(focused.el) : null };
    // C10: the profile cards have the same way back to the citation button as source cards
    const backs = findAll(panel, (n) => n.tagName === "BUTTON" && textOf(n) === "Back to answer");
    out.backCount = backs.length;
    const clicked = buttons.find((b) => textOf(b) === "[D1]");
    if (backs.length) backs[0].onclick({ stopPropagation() {} });
    out.backFocusIsCitation = focused.el === clicked;
    return out;
  },

  // The only <a> is the source card's PDF link, built from a checked document id and a whole page number.
  async pdf_link(page) {
    const good = "0123456789ab";
    const mk = (label, doc_id, page_start) => ({ label, doc_id, doc_name: "d.pdf", text: "T" + label, page_start, page_end: page_start, score: 0.5, chunk_id: "c" + label });
    const passages = [mk("S1", good, 539), mk("S2", good.toUpperCase(), 5), mk("S3", good + "0", 5), mk("S4", "../../etc/x", 5),
                      mk("S5", good, 0), mk("S6", good, -3), mk("S7", good, 5.5), mk("S8", good, "5#x"), mk("S9", good, "7"),
                      mk("S10", undefined, 5), mk("S11", 1234, 5), mk("S12", good + "\n", 5), mk("S13", HOSTILE, 5)];
    page.state.replies.push({ final: finalEvent(A_ID, { answer: "See [S1] [S2].", citations: ["S1", "S2"], passages }) });
    await ask(page, "q");
    const panel = page.$("detail");
    const links = findAll(panel, (n) => n.tagName === "A");
    return { links: links.map((a) => ({ text: textOf(a), href: a.href, target: a.target, rel: a.rel })),
             cardCount: findAll(panel, hasClass("source")).length, panelText: textOf(panel),
             log: { tags: tagsOf(answerMsg(page)).slice(1) }, violations: violations(answerMsg(page)) };
  },

  // Following the stream: the log scrolls to new text only while the reader is at its end; scrolling up stops it
  // and shows "Jump to latest"; a new question, or the button, follows again. The final never pulls a reader back.
  async scroll_follow(page) {
    const log = page.$("log"), jump = page.$("jump");
    const atEnd = () => log.scrollTop === log.scrollHeight - log.clientHeight;  // the fake clamps scrollTop as a browser does
    const at = (top) => { log.scrollHeight = 1000; log.clientHeight = 300; log.scrollTop = top; if (log.onscroll) log.onscroll(); };
    const out = { hasHandler: typeof log.onscroll === "function" };
    page.state.replies.push({ hold: true });
    const asking = ask(page, "first");
    await waitFor(() => page.state.held, "stream held");
    at(700);  // at the end (1000 - 300)
    scrolls.length = 0;
    for (const ch of "ab") { page.state.held.enqueue(tokenFrame(ch)); await settle(); }
    // the log itself is set to its end: scrollIntoView("nearest") does nothing for an answer taller than the log
    out.atEnd = { atBottom: atEnd(), jumpHidden: jump.hidden };
    at(100);  // the reader scrolls up
    out.offeredAtOnce = jump.hidden;  // C15: before any further text arrives
    scrolls.length = 0;
    for (const ch of "cd") { page.state.held.enqueue(tokenFrame(ch)); await settle(); }
    out.scrolledUp = { scrollTop: log.scrollTop, scrolls: scrolls.length, jumpHidden: jump.hidden, text: textOf(answerMsg(page)) };
    // the log grows with no scroll event (as in a browser), then text arrives again: still following if it was
    log.scrollTop = 700; if (log.onscroll) log.onscroll();  // the reader is back at the end
    log.scrollHeight = 1800;  // a long code box arrived, so the log is far longer than one screen
    page.state.held.enqueue(tokenFrame("e")); await settle();
    out.afterGrowth = { atBottom: atEnd() };
    at(100);
    jump.click();
    out.afterJump = { scrolled: atEnd(), jumpHidden: jump.hidden };
    at(100);  // up again, then the answer completes
    scrolls.length = 0;
    page.state.held.enqueue(frame(finalEvent(A_ID, { answer: "abcd [S1]", passages: [{ label: "S1", doc_id: "0123456789ab", doc_name: "a.pdf", text: "P", page_start: 1, page_end: 1, score: 1, chunk_id: "c" }] })));
    page.state.held.close();
    await asking;
    out.final = { scrolls: scrolls.length, jumpHidden: jump.hidden };
    // a new question follows again, even though the log was last scrolled up
    page.state.replies.push({ hold: true });
    page.state.held = null;
    const second = ask(page, "second");
    await waitFor(() => page.state.held, "second stream held");
    jump.hidden = true;
    scrolls.length = 0;
    page.state.held.enqueue(tokenFrame("x")); await settle();
    out.newQuestion = { atBottom: atEnd(), jumpHidden: jump.hidden };
    page.state.held.enqueue(frame(finalEvent(A_ID, { turn: 2 })));
    page.state.held.close();
    await second;
    return out;
  },

  // Scrolling back to the end must resume the following even when the layout changes under the reader: hiding the
  // jump button or removing an error makes the log taller, so the browser clamps scrollTop DOWN by that much, which a
  // naive "scrollTop went down, so the reader scrolled up" rule misreads. The layout is modelled as the worst case.
  async scroll_resume(page) {
    const log = page.$("log"), jump = page.$("jump"), err = page.$("error"), out = {};
    let jumpHidden = true, errorShown = false;
    const layout = () => { log.clientHeight = 300 - (jumpHidden ? 0 : 37) - (errorShown ? 40 : 0); };
    Object.defineProperty(jump, "hidden", { get: () => jumpHidden, set: (v) => { jumpHidden = v; layout(); } });
    const replace = err.replaceChildren.bind(err);
    err.replaceChildren = (...kids) => { replace(...kids); errorShown = kids.length > 0 && kids[0] !== ""; layout(); };
    log.scrollHeight = 1000; layout();
    const following = () => vm.runInContext("following", page.ctx);
    const atEnd = () => log.scrollTop === log.scrollHeight - log.clientHeight;
    page.state.replies.push({ hold: true });
    const asking = ask(page, "first");
    await waitFor(() => page.state.held, "stream held");
    log.scrollTop = 700; log.onscroll();
    page.state.held.enqueue(tokenFrame("a")); await settle();
    log.scrollTop = 100; log.onscroll();  // the reader scrolls up
    page.state.held.enqueue(tokenFrame("b")); await settle();
    out.scrolledUp = { following: following(), jumpHidden };
    log.scrollTop = log.scrollHeight;  // and down to the very end, with the button still showing
    log.onscroll(); await settle();
    out.backAtEnd = { following: following(), jumpHidden, atEnd: atEnd() };
    page.state.held.enqueue(tokenFrame("c")); await settle();
    out.afterToken = { following: following(), jumpHidden, atEnd: atEnd() };
    vm.runInContext('showError("boom")', page.ctx);  // a tall error appears under the log ...
    log.scrollTop = log.scrollHeight; log.onscroll();
    vm.runInContext('showError("")', page.ctx);  // ... and goes away: the log grows and the position is clamped
    await settle();
    out.afterErrorRemoved = { following: following(), jumpHidden, atEnd: atEnd() };
    page.state.held.enqueue(frame(finalEvent(A_ID, { answer: "abc" })));
    page.state.held.close();
    await asking;
    return out;
  },

  // In a narrow window (main is one column of automatic height) the log grows with its text and the WINDOW scrolls:
  // the page must follow the log's end in the window and offer "Jump to latest" when the reader scrolls up there.
  async scroll_window(page) {
    const log = page.$("log"), jump = page.$("jump"), win = page.win, out = {};
    win.innerHeight = 800; win.docHeight = 2600;
    log.scrollHeight = 2000; log.clientHeight = 2000;  // nothing inside the log scrolls
    log.rect = () => ({ top: -win.scrollY, bottom: log.scrollHeight - win.scrollY, height: log.scrollHeight });
    page.state.replies.push({ hold: true });
    const asking = ask(page, "first");
    await waitFor(() => page.state.held, "stream held");
    page.state.held.enqueue(tokenFrame("a")); await settle();
    out.following = { scrollY: win.scrollY, jumpHidden: jump.hidden };  // the log's end is at 2000; the window shows 800
    win.scrollY = 400; win.fire("scroll");  // the reader scrolls up
    win.docHeight = 3000; log.scrollHeight = 2400; log.clientHeight = 2400;
    page.state.held.enqueue(tokenFrame("b")); await settle();
    out.scrolledUp = { scrollY: win.scrollY, jumpHidden: jump.hidden };
    jump.click();
    out.afterJump = { scrollY: win.scrollY, jumpHidden: jump.hidden, focusIsQuestion: focused.el === page.$("question") };
    win.docHeight = 3400; log.scrollHeight = 2800; log.clientHeight = 2800;
    page.state.held.enqueue(tokenFrame("c")); await settle();
    out.resumed = { scrollY: win.scrollY, jumpHidden: jump.hidden };
    page.state.held.enqueue(frame(finalEvent(A_ID, { answer: "abc" })));
    page.state.held.close();
    await asking;
    return out;
  },

  // When an answer ends, a reader who was following stays at the end of a tall answer (no jump back to its first
  // line); an answer that fits in the log is brought fully into view.
  async scroll_final(page) {
    const log = page.$("log"), jump = page.$("jump"), out = {};
    log.scrollHeight = 1000; log.clientHeight = 300;
    const run = async (height, finish) => {
      page.state.replies.push({ hold: true }); page.state.held = null;
      const asking = ask(page, "q");
      await waitFor(() => page.state.held, "stream held");
      log.scrollTop = 700; log.onscroll();
      for (const ch of "ab") { page.state.held.enqueue(tokenFrame(ch)); await settle(); }
      answerMsg(page).offsetHeight = height;
      scrolls.length = 0;
      finish(page.state.held);
      await asking;
      return { atEnd: log.scrollTop === log.scrollHeight - log.clientHeight, scrolls: scrolls.length, jumpHidden: jump.hidden };
    };
    const final = (held) => { held.enqueue(frame(finalEvent(A_ID, { answer: "ab" }))); held.close(); };
    const failure = (held) => { held.enqueue(new TextEncoder().encode("event: error\ndata: " + JSON.stringify({ detail: "boom" }) + "\n\n")); held.close(); };
    out.tall = await run(900, final);
    out.short = await run(100, final);
    out.tallFailed = await run(900, failure);
    out.shortFailed = await run(100, failure);
    return out;
  },

  // An announcement when the answer is ready (never the streamed text), a "Show sources" button on each answer and
  // a real button for each document name, so all three work from the keyboard.
  async keyboard_access(page) {
    const live = page.$("live"), out = {};
    const passage = (t) => ({ label: "S1", doc_id: "0123456789ab", doc_name: "a.pdf", text: t, page_start: 2, page_end: 2, score: 1, chunk_id: "c" });
    page.state.replies.push({ hold: true });
    const asking = ask(page, "first");
    await waitFor(() => page.state.held, "stream held");
    for (const ch of "Streamed text [S1]") { page.state.held.enqueue(tokenFrame(ch)); await settle(); }
    out.whileStreaming = textOf(live);
    page.state.held.enqueue(frame(finalEvent(A_ID, { answer: "Streamed text [S1]", passages: [passage("PASSAGE-ONE")] })));
    page.state.held.close();
    await asking;
    out.afterFinal = textOf(live);
    out.liveInsideLog = findAll(page.$("log"), (n) => n === live).length;
    page.state.replies.push({ final: finalEvent(A_ID, { answer: "Second [S1]", turn: 2, passages: [passage("PASSAGE-TWO")] }) });
    await ask(page, "second");
    out.afterSecond = textOf(live);
    const answers = findAll(page.$("log"), hasClass("a"));
    const shows = answers.map((a) => findAll(a, (n) => n.tagName === "BUTTON" && textOf(n) === "Show sources"));
    out.answerCount = answers.length; out.showCounts = shows.map((s) => s.length);
    out.types = shows.map((s) => s[0] && s[0].type);
    out.panelBefore = textOf(page.$("detail"));
    shows[0][0].click();  // the first answer's button, while the second answer's sources are shown
    out.panelAfter = textOf(page.$("detail"));
    out.focus = focused.el === page.$("detail") || (focused.el && findAll(page.$("detail"), (n) => n === focused.el).length > 0);
    out.firstSelected = answers[0].classList.contains("sel");
    // the card opened by "Show sources" has a way back to the button that opened it
    const backs = findAll(page.$("detail"), (n) => n.tagName === "BUTTON" && textOf(n) === "Back to answer");
    out.backCount = backs.length;
    if (backs.length) backs[0].onclick({ stopPropagation() {} });
    out.backFocusIsShowButton = focused.el === shows[0][0];
    // document names are buttons
    const rows = page.$("docs").children.filter((n) => n.nodeType !== 3);
    const nameButtons = rows.map((r) => findAll(r, hasClass("docname")));
    out.docButtons = nameButtons.map((b) => b.map((x) => ({ tag: x.tagName, type: x.type, text: textOf(x) })));
    const before = page.$("docs").children[0];
    nameButtons[1][0].click();
    await waitFor(() => page.$("docs").children[0] !== before, "list redrawn after the name was pressed");
    await settle();
    const after = page.$("docs").children.filter((n) => n.nodeType !== 3);
    out.selectedRow = after.map((r) => r.classList.contains("sel"));
    out.focusIsNameButton = Boolean(focused.el) && focused.el.classList.contains("docname") && textOf(focused.el) === "b.pdf";
    return out;
  },

  // The list redraws every 2 s while a document is indexing; the name button that has the focus must keep it.
  async focus_survives_refresh(page) {
    const nameOf = (id) => { const rows = page.$("docs").children.filter((n) => n.nodeType !== 3); return findAll(rows[id], hasClass("docname"))[0]; };
    const first = nameOf(1);
    first.focus();
    await vm.runInContext("refresh()", page.ctx);
    const after = nameOf(1);
    const out = { replaced: after !== first, focusIsNewButton: focused.el === after, focusText: focused.el ? textOf(focused.el) : null };
    page.$("question").focus();  // focus elsewhere must not be pulled back to a document name
    await vm.runInContext("refresh()", page.ctx);
    out.questionKeepsFocus = focused.el === page.$("question");
    return out;
  },

  // C1: a reader who scrolled BELOW the log (to the question box) in window mode must not be pulled back up.
  async scroll_below(page) {
    const log = page.$("log"), win = page.win, out = {};
    win.innerHeight = 800; win.docHeight = 3000;
    log.scrollHeight = 2000; log.clientHeight = 2000;
    log.rect = () => ({ top: -win.scrollY, bottom: log.scrollHeight - win.scrollY, height: log.scrollHeight });
    page.state.replies.push({ hold: true });
    const asking = ask(page, "first");
    await waitFor(() => page.state.held, "stream held");
    page.state.held.enqueue(tokenFrame("a")); await settle();
    out.following = win.scrollY;  // the log's end (2000) at the window's foot (800)
    win.scrollTo(0, 1700); win.fire("scroll");  // the reader goes below the log, to the question box
    for (const ch of "bc") { page.state.held.enqueue(tokenFrame(ch)); await settle(); }
    out.below = win.scrollY;
    win.scrollTo(0, 400); win.fire("scroll");  // scrolling up still stops the following
    page.state.held.enqueue(tokenFrame("d")); await settle();
    out.up = win.scrollY;
    page.state.held.enqueue(frame(finalEvent(A_ID, { answer: "abcd" })));
    page.state.held.close();
    await asking;
    return out;
  },

  // C2, C6: every focus() the page itself calls during a redraw or after an answer must not scroll the window.
  async focus_options(page) {
    const out = {}, rows = () => page.$("docs").children.filter((n) => n.nodeType !== 3);
    const opts = (from) => focusCalls.slice(from).map((c) => c.options);
    let mark = focusCalls.length;
    findAll(rows()[1], hasClass("docname"))[0].focus(); mark = focusCalls.length;
    await vm.runInContext("refresh()", page.ctx);
    out.refresh = opts(mark);
    const box = (i) => findAll(rows()[i], (n) => n.tagName === "INPUT")[0];
    const del = (i) => findAll(rows()[i], (n) => n.tagName === "BUTTON" && textOf(n) === "Delete")[0];
    box(0).focus(); const oldBox = box(0); mark = focusCalls.length;
    await vm.runInContext("refresh()", page.ctx);
    out.checkbox = { replaced: box(0) !== oldBox, kept: focused.el === box(0), options: opts(mark) };
    del(1).focus(); const oldDel = del(1); mark = focusCalls.length;
    await vm.runInContext("refresh()", page.ctx);
    out.delete = { replaced: del(1) !== oldDel, kept: focused.el === del(1), options: opts(mark) };
    page.$("question").focus(); mark = focusCalls.length;
    await vm.runInContext("refresh()", page.ctx);
    out.none = opts(mark).length;  // nothing is focused again when nothing had the focus
    mark = focusCalls.length;
    findAll(rows()[0], hasClass("docname"))[0].click();
    await waitFor(() => focusCalls.length > mark, "name focus after the click"); await settle();
    out.nameClick = opts(mark);
    mark = focusCalls.length;
    page.$("jump").click();
    out.jump = opts(mark);
    mark = focusCalls.length;
    page.state.replies.push({ final: finalEvent(A_ID) });
    await ask(page, "q");
    out.afterAnswer = opts(mark).filter((o, i) => focusCalls[mark + i].el === page.$("question"));
    return out;
  },

  // C4: Ask stays off while an answer streams, whatever redraws the page meanwhile.
  async send_while_streaming(page) {
    const out = {};
    page.state.replies.push({ hold: true });
    const asking = ask(page, "first");
    await waitFor(() => page.state.held, "stream held");
    out.atStart = page.$("send").disabled;
    await vm.runInContext("refresh().then(updateChat)", page.ctx);
    vm.runInContext("updateChat()", page.ctx);
    out.afterRedraw = page.$("send").disabled;
    page.state.held.enqueue(frame(finalEvent(A_ID)));
    page.state.held.close();
    await asking;
    out.afterAnswer = page.$("send").disabled;
    return out;
  },

  // C11: the status text is announced from a region outside the status button
  async status_live(page) {
    await settle();
    const announce = page.$("statusAnnounce");
    const inButton = findAll(page.$("status"), (n) => n === announce).length;
    return { announced: textOf(announce), shown: textOf(page.$("statusText")), inButton };
  },

  async follow_up(page) {
    page.state.replies.push({ final: finalEvent(A_ID) }, { final: finalEvent(A_ID, { turn: 2 }) });
    await ask(page, "How does replication survive a node failure?");
    await ask(page, "and what about its drawbacks?");
    return observe(page);
  },

  async new_conversation(page) {
    page.state.replies.push({ final: finalEvent(A_ID) }, { final: finalEvent(B_ID) });
    await ask(page, "How does replication survive a node failure?");
    const afterAsk = idOf(page);
    page.$("newconv").click();
    const afterReset = { id: idOf(page), logText: textOf(page.$("log")), detailText: textOf(page.$("detail")) };
    await ask(page, "What is compaction?");
    return Object.assign(observe(page), { afterAsk, afterReset });
  },

  async target_change(page) {
    const steps = {};
    const record = (name) => { steps[name] = { id: idOf(page), logEmpty: page.$("log").children.length === 0 }; };
    const docNode = (name) => page.$("docs").children.find((n) => n.nodeType !== 3 && textOf(n).includes(name));
    const checkbox = (name) => docNode(name).children.find((n) => n.tagName === "INPUT");
    const deleteButton = (name) => {
      const find = (n) => n.nodeType === 3 ? null : n.tagName === "BUTTON" && textOf(n) === "Delete" ? n : n.children.map(find).find(Boolean) || null;
      return find(docNode(name));
    };
    // refresh() rebuilds every row, so a new first row means the list was drawn again
    const refreshed = async (label, before) => waitFor(() => page.$("docs").children[0] !== before, label);
    const select = async (id, label) => {
      const before = page.$("docs").children[0];
      vm.runInContext(`select(${JSON.stringify(id)})`, page.ctx);
      await refreshed(label, before);
    };
    const setScope = (value) => { page.$("scope").value = value; page.$("scope").onchange(); };
    const tick = (name) => { const box = checkbox(name); box.checked = !box.checked; box.onclick({ stopPropagation() {} }); };

    page.state.replies.push({ final: finalEvent(A_ID) });
    await ask(page, "q under all"); record("asked_all");
    await select("d2", "b.pdf selected"); record("highlight_all");
    setScope("one"); record("scope_change");
    page.state.replies.push({ final: finalEvent(B_ID) });
    await ask(page, "q under one"); record("asked_one");
    await select("d2", "b.pdf selected again"); record("same_doc_one");
    await select("d1", "a.pdf selected"); record("other_doc_one");
    setScope("checked");
    tick("a.pdf");
    page.state.replies.push({ final: finalEvent(C_ID) });
    await ask(page, "q under checked"); record("asked_checked");
    tick("b.pdf"); record("checkbox_checked");
    setScope("all");
    page.state.replies.push({ final: finalEvent(D_ID) });
    await ask(page, "q before delete"); record("asked_before_delete");
    await deleteButton("b.pdf").onclick({ stopPropagation() {} });
    await waitFor(() => !textOf(page.$("docs")).includes("b.pdf"), "b.pdf gone");
    record("deleted_target");
    return Object.assign(observe(page), { steps });
  },

  async stale_404(page, strings) {
    vm.runInContext(`conversationId = ${JSON.stringify(A_ID)}`, page.ctx);
    page.state.replies.push({ status: 404, json: { detail: strings.gone } }, { final: finalEvent(B_ID) });
    await ask(page, "and what about its drawbacks?");
    return observe(page);
  },

  async other_404(page) {
    vm.runInContext(`conversationId = ${JSON.stringify(A_ID)}`, page.ctx);
    page.state.replies.push({ status: 404, json: { detail: "no such document" } });
    await ask(page, "and what about its drawbacks?");
    return observe(page);
  },

  async conflict_409(page, strings) {
    vm.runInContext(`conversationId = ${JSON.stringify(A_ID)}`, page.ctx);
    page.state.replies.push({ status: 409, json: { detail: strings.full } });
    await ask(page, "one question too many");
    const full = observe(page);
    page.state.replies.push({ status: 409, json: { detail: strings.busy } });
    await ask(page, "asked from a second tab");
    return { full, busy: observe(page) };
  },

  async clarify(page) {
    page.state.replies.push(
      { final: finalEvent(A_ID, { kind: "clarify", answer: "Do you mean <b>x</b> or the other one?", citations: [],
                                  llm: "rewriter", query_id: "clarify-1", turn: 2,
                                  rewrite: { status: "clarify", reason: null, rewritten_question: null } }) },
      { final: finalEvent(A_ID, { turn: 3 }) });
    await ask(page, "and what about its drawbacks?");
    const shown = observe(page);
    await ask(page, "the first one");
    return { shown, after: observe(page) };
  },

  async superseded(page) {
    page.state.replies.push({ hold: true });
    const asking = ask(page, "a slow question");
    await waitFor(() => page.state.calls.some((c) => c.url === "/v1/ask/stream") && page.state.held, "stream held");
    page.$("newconv").click();
    const call = page.state.calls.find((c) => c.url === "/v1/ask/stream");
    const abortedAtReset = Boolean(call.signal && call.signal.aborted);
    // the server's answer arrives anyway, after the user started over
    page.state.held.enqueue(frame(finalEvent(C_ID)));
    page.state.held.close();
    let done = false;
    asking.then(() => { done = true; }, () => { done = true; });
    await waitFor(() => done, "superseded ask finished");
    await asking;
    return Object.assign(observe(page), { abortedAtReset });
  },
};

async function main() {
  const scenario = process.argv[2];
  let result;
  try {
    const strings = JSON.parse(process.argv[3] || "{}");
    let script = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) script += chunk;
    if (!Object.prototype.hasOwnProperty.call(SCENARIOS, scenario)) throw new Error("unknown scenario " + scenario);
    const page = await boot(script);
    result = { scenario, ok: true, obs: await SCENARIOS[scenario](page, strings) };
  } catch (err) {
    result = { scenario, ok: false, error: String(err && err.stack || err) };
  }
  process.stdout.write(JSON.stringify(result) + "\n");
}

main();

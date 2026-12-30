// The frame: the bar at rest, zoom, undo, messages, dots, agents, connection and the look of the page's windows.
// Runs only with ?look=new, after bindEvents() and before the board loads.
const el = kit.el;

// ----- colours, first visit and the camera -------------------------------------------------

const LOOK_THEME = "napkin_look_theme";
let dotsKey = "";
let marginFrame = 0;

// The mockup's faint dots on #viewport's own background: no extra layer, nothing larger than the screen.
function drawDots() {
  const { x, y, z } = state.camera;
  const vp = dom.viewport;
  if (!vp) return;
  const dark = state.theme === "dark";
  const g = 22 * 2 ** ((((Math.log2(2 * z) % 1) + 1) % 1));
  const t = 2 * g;
  const all = Math.min(1, Math.max(0, (z - 0.16) / 0.2));
  const key = `${t.toFixed(3)} ${all.toFixed(2)} ${dark}`;
  if (key !== dotsKey) {
    dotsKey = key;
    const color = (a) => `rgba(${dark ? "255,255,255" : "23,45,38"},${(a * all * (dark ? 0.085 : 0.11)).toFixed(3)})`;
    const dot = (a, at) => `radial-gradient(circle at ${at},${color(a)} .9px,transparent 1.4px)`;
    const f = (g - 22) / 22;
    vp.style.backgroundImage = all
      ? `${dot(1, "25% 25%")},${dot(f, "75% 25%")},${dot(f, "25% 75%")},${dot(f, "75% 75%")}`
      : "none";
    vp.style.backgroundSize = `${t}px ${t}px`;
  }
  const ox = ((x % t) + t) % t - t / 4;
  const oy = ((y % t) + t) % t - t / 4;
  const pos = `${ox.toFixed(2)}px ${oy.toFixed(2)}px`;
  if (vp.style.backgroundPosition !== pos) vp.style.backgroundPosition = pos;
}

const pageApplyCamera = applyCamera;
applyCamera = function lookApplyCamera() {
  pageApplyCamera();
  drawDots();
  ringWidth();
};
// The ring around what is chosen is as wide at every zoom. Only the chosen cards get the number, or each step of a zoom would restyle the whole board.
let ringed = "";
function ringWidth() {
  const inv = String(Math.round(1000 / state.camera.z) / 1000), now = `${inv} ${Array.from(state.selectedIds).join()} ${state.edit.cardId || ""}`;
  if (now === ringed) return;
  ringed = now;
  for (const id of [...state.selectedIds, state.edit.cardId]) state.cardDom.get(id)?.style.setProperty("--lk-inv", inv);
}
onNews((what) => {
  if (what.has("selection") || what.has("edit") || what.has("board")) ringed = "", ringWidth();
});

/** One design or several, in the room between the bars. */
function fitCards(cards, beside = 0) {
  if (!cards.length) return;
  updateMargins();
  const to = computeFitCamera(cards, MARGINS.top, MARGINS.bottom, MARGINS.side + beside / 2);
  animateCameraTo({ ...to, x: to.x - beside / 2 }, 280);
}
focusCard = function lookFocusCard(cardId, opts = {}) {
  const card = getCard(cardId);
  if (card) fitCards([card], opts.accountForInspector && window.innerWidth > 720 ? 324 : 0);
};

function updateMargins() {
  const left = kit.left.getBoundingClientRect();
  const right = kit.right.getBoundingClientRect();
  const bottom = Math.max(left.bottom, right.bottom);
  const top = Math.max(72, Math.ceil((bottom > 0 ? bottom : 12) + 12));
  document.documentElement.style.setProperty("--lk-top", `${Math.ceil(bottom > 0 ? bottom + 12 : 80)}px`);
  MARGINS.top = top;
  MARGINS.side = window.innerWidth <= 640 ? 12 : 72;
  kit.makeRoom();
}

function scheduleMargins() {
  if (marginFrame) return;
  marginFrame = requestAnimationFrame(() => {
    marginFrame = 0;
    updateMargins();
  });
}

const plainApplyTheme = applyTheme;
/** The old look keeps its own choice: opening this one must not change it. */
function pageApplyTheme(mode) {
  let old = null;
  try {
    old = localStorage.getItem(STORAGE_THEME);
  } catch (_) {}
  plainApplyTheme(mode);
  try {
    if (old === null) localStorage.removeItem(STORAGE_THEME);
    else localStorage.setItem(STORAGE_THEME, old);
  } catch (_) {}
}
applyTheme = function lookApplyTheme(mode) {
  pageApplyTheme(mode);
  try {
    localStorage.setItem(LOOK_THEME, state.theme);
  } catch (_) {}
  drawDots();
  scheduleMargins();
};

// init has already read the stored choice and written it. Without the new look's own mark this is a first visit:
// start light, unless the stored choice is already light.
try {
  if (localStorage.getItem(LOOK_THEME) === null) {
    if (state.theme !== "light") pageApplyTheme("light");
    localStorage.setItem(LOOK_THEME, state.theme);
  } else if (localStorage.getItem(LOOK_THEME) !== state.theme) pageApplyTheme(localStorage.getItem(LOOK_THEME));
} catch (_) {}

// ----- corners: zoom, undo, agents, connection --------------------------------------------

const corner = el("div", { id: "lk-zoom", class: "lk-corner lk-zoom" }, dom.btnZoomReset);
dom.btnZoomReset.setAttribute("aria-label", "Zoom to fit");
dom.btnZoomReset.setAttribute("data-tip", "Zoom to fit");
dom.btnZoomReset.setAttribute("data-key", "⇧1");
dom.btnZoomReset.removeAttribute("title");
dom.btnZoomReset.removeAttribute("aria-haspopup");
corner.addEventListener("click", (e) => {
  if (!e.target.closest("#btn-zoom-reset")) return;
  e.preventDefault();
  e.stopPropagation();
  kit.closePopup();
  fitAll(true);
  focusViewport();
}, true);
dom.btnZoomReset.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  e.stopPropagation();
  const rect = dom.viewport.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  kit.menu(dom.btnZoomReset, [
    ["Zoom out", () => zoomAroundScreenPoint(1 / 1.25, cx, cy), "minus", "⌘−"],
    ["100%", () => resetZoomTo100(), null, "⌘0"],
    ["Zoom in", () => zoomAroundScreenPoint(1.25, cx, cy), "plus", "⌘+"],
  ], { label: "Zoom" });
});
dom.app.append(corner);

let undoBox = null;
let undoBtn = null;
if (!READ_ONLY) {
  undoBtn = kit.button({
    label: "Undo",
    icon: "back",
    key: "⌘Z",
    run: () => {
      if (state.edit.cardId) undoEdit();
      else undoOnBoard();
    },
  });
  undoBox = el("div", { id: "lk-undo", class: "lk-corner lk-undo" }, undoBtn);
  undoBox.hidden = true;
  dom.app.append(undoBox);
}

let agentsWrap = null;
let agentNone = null;
let agentMore = null;

if (!READ_ONLY) {
  agentNone = el("button", {
    type: "button",
    id: "lk-agent-none",
    class: "lk-face-btn",
    "aria-label": "Connect an agent",
    "aria-haspopup": "dialog",
    "data-tip": "Connect an agent",
  }, kit.icon("point", 22));
  agentNone.addEventListener("click", () => {
    // The address without the token, which is only in the person's own settings and never on a screen.
    const address = `${window.location.origin}/mcp`;
    const command = `claude mcp add --transport http tissue ${address} --header "Authorization: Bearer YOUR_TOKEN"`;
    kit.popup(agentNone, el("div", { class: "lk-agent-note" },
      el("strong", {}, "No agent is here yet"),
      el("p", {}, "Give your agent this MCP address and your sign-in token as its bearer token."),
      el("input", { class: "lk-address", readonly: true, value: address, "aria-label": "MCP address", onfocus: (e) => e.target.select() }),
      kit.button({ label: "Copy address", icon: "copy", words: true, run: () => copyText(address, "Address copied") }),
      el("p", {}, "In Claude Code, run this with your token in place of YOUR_TOKEN:"),
      el("input", { class: "lk-address", readonly: true, value: command, "aria-label": "Command for Claude Code", onfocus: (e) => e.target.select() }),
      kit.button({ label: "Copy command", icon: "copy", words: true, run: () => copyText(command, "Command copied") })
    ), { down: true, label: "Agents" });
  });
  agentMore = el("button", {
    type: "button",
    id: "lk-agent-more",
    class: "lk-face-btn",
    "aria-haspopup": "menu",
    hidden: true,
  });
  agentMore.addEventListener("click", () => {
    const agents = otherAgents();
    const rows = agents.map((ag) => {
      const followed = Boolean(dom.agentAvatars.querySelector(".agent-avatar[aria-pressed='true']")?.dataset.agent === ag.name);
      const status = STATUS_LABELS[ag.status] || ag.status || "idle";
      return [
        `${ag.name} · ${status}`,
        () => {
          if (followed) stopFollowing();
          else follow(ag.name, ag.color || agentColorOf(ag.name));
        },
        "point",
        followed ? "Following" : "",
      ];
    });
    if (rows.length) kit.menu(agentMore, rows, { down: true, label: "Agents" });
  });
  agentsWrap = el("div", { id: "lk-agents", class: "lk-agents" }, agentNone, dom.agentAvatars, agentMore);
  kit.right.append(agentsWrap);
}

kit.left.append(dom.connStatus);
dom.connStatus.setAttribute("role", "status");
dom.connStatus.setAttribute("aria-live", "polite");

function syncUndo() {
  if (!undoBox) return;
  const can = state.edit.cardId
    ? state.editUndo.some((entry) => entry.cardId === state.edit.cardId)
    : state.deleteUndoStack.length > 0;
  undoBox.hidden = !can;
}

function syncAgents() {
  if (!agentsWrap) return;
  const agents = otherAgents();
  agentNone.hidden = agents.length > 0;
  const extra = Math.max(0, agents.length - 4);
  agentMore.hidden = extra === 0;
  if (extra && agentMore.textContent !== `+${extra}`) { // this also runs at each move of a cursor
    agentMore.textContent = `+${extra}`;
    agentMore.setAttribute("aria-label", `${extra} more agents`);
    agentMore.dataset.tip = `${extra} more agents`;
  }
  for (const btn of dom.agentAvatars.children) {
    const title = btn.getAttribute("title") || "";
    if (title) {
      btn.setAttribute("aria-label", title);
      btn.dataset.tip = title;
    }
  }
  scheduleMargins();
}

// ----- the bar at rest --------------------------------------------------------------------

let slideLast = "";
let slidePrev = null;

function newDesign() {
  if (READ_ONLY) return;
  if (typeof kit.newDesign === "function") kit.newDesign();
  else openModal("slide");
}

function toolButton(btn, name, label, key) {
  if (!btn.dataset.lkReady) {
    btn.dataset.lkReady = "1";
    btn.replaceChildren(kit.icon(name, 22));
  }
  btn.classList.add("lk-b", "lk-tool");
  btn.setAttribute("aria-label", label);
  btn.setAttribute("data-tip", label);
  btn.setAttribute("data-key", key);
  btn.removeAttribute("title");
}

function toolRowUpdate(row) {
  const slide = row.querySelector(".lk-slide");
  let active = null;
  for (const btn of dom.toolButtons) {
    const on = btn.dataset.tool === state.tool;
    btn.setAttribute("aria-pressed", String(on));
    btn.classList.toggle("is-active", on);
    if (on) active = btn;
  }
  if (!slide || !active) return;
  const x = active.offsetLeft;
  const y = active.offsetTop;
  const key = `${x} ${y}`;
  slide.style.left = `${x}px`;
  slide.style.top = `${y}px`;
  if (slideLast && slideLast !== key) {
    const [ox, oy] = slideLast.split(" ").map(Number);
    kit.move(slide, [{ translate: `${ox - x}px ${oy - y}px` }, { translate: "0 0" }], 260, kit.SPRING);
    if (slidePrev && slidePrev !== state.tool) {
      const move = {
        select: [{ translate: "3px 3px" }, { translate: "-1px -1px" }, { translate: "0 0" }],
        hand: [{ rotate: "0deg" }, { rotate: "-16deg" }, { rotate: "10deg" }, { rotate: "0deg" }],
        note: [{ rotate: "-12deg", scale: "0.9" }, { rotate: "0deg", scale: "1" }],
      }[state.tool];
      if (move) kit.move(active.querySelector("svg"), move, state.tool === "hand" ? 420 : 300, "ease-out");
    }
    slidePrev = state.tool;
  } else if (!slideLast) {
    slidePrev = state.tool;
  }
  slideLast = key;
}

kit.addBar({
  name: "rest",
  rank: 0,
  when: () => "rest",
  build(inner) {
    const row = el("div", { class: "lk-row lk-tools" }, el("i", { class: "lk-slide", "aria-hidden": "true" }));
    const names = { select: ["point", "Select", "V"], hand: ["hand", "Hand", "H"], note: ["note", "Note", "N"] };
    for (const btn of dom.toolButtons) {
      const [iconName, label, key] = names[btn.dataset.tool] || ["point", "Select", "V"];
      toolButton(btn, iconName, label, key);
      row.append(btn);
    }
    const add = kit.button({ label: "New design", icon: "plus", key: "D", run: newDesign });
    add.classList.add("lk-tool");
    row.append(add);
    inner.append(row);
    slideLast = "";
    return () => toolRowUpdate(row);
  },
});

// D starts a new design, as the mockup shows in the tool's tip.
window.addEventListener("keydown", (e) => {
  if (READ_ONLY || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.isComposing) return;
  if (state.modal || isEditableTarget(e.target) || isEditableTarget(document.activeElement) || !dom.authScreen.classList.contains("is-hidden")) return;
  if (e.shiftKey && e.code === "Digit2" && state.selectedIds.size > 1) {
    e.preventDefault();
    fitCards(Array.from(state.selectedIds, getCard).filter(Boolean));
  } else if (matchesShortcutKey(e, "d", "KeyD")) {
    e.preventDefault();
    newDesign();
  }
});

// ----- messages ---------------------------------------------------------------------------

kit.icon.add("clock", "<circle cx='12' cy='12' r='9' opacity='.3'/><circle class='lk-ring' cx='12' cy='12' r='9' pathLength='1' stroke-dasharray='1' transform='rotate(-90 12 12)'/>");

const toastEl = el("div", { id: "toast", class: "toast is-hidden", role: "status", "aria-live": "polite" });
const toastDot = el("span", { id: "toast-dot", class: "toast-dot", "aria-hidden": "true" });
const toastAgent = el("span", { id: "toast-agent", class: "toast-agent is-hidden" });
const toastText = el("span", { id: "toast-text", class: "toast-text" });
const undoIcon = kit.icon("clock", 22);
const toastRing = undoIcon.querySelector(".lk-ring");
const toastUndo = el("button", { id: "toast-undo", class: "toast-undo is-hidden", type: "button" }, undoIcon, el("span", {}, "Undo"));
toastEl.append(toastDot, toastAgent, toastText, toastUndo);
if (dom.toast && dom.toast.isConnected) dom.toast.remove();
document.body.append(toastEl);
dom.toast = toastEl;
dom.toastDot = toastDot;
dom.toastAgent = toastAgent;
dom.toastText = toastText;

let toastNow = null;
let toastPending = null;

function finishToast(showPending) {
  if (!toastNow) return;
  const cur = toastNow;
  toastNow = null;
  cur.stop();
  toastEl.classList.add("is-hidden");
  toastUndo.classList.add("is-hidden");
  if (cur.gone) guarded(cur.gone);
  if (showPending && toastPending) {
    const next = toastPending;
    toastPending = null;
    lookShowToast(next.text, next.opts);
  }
}

function lookHideToast() {
  if (state.toastTimer) {
    clearTimeout(state.toastTimer);
    state.toastTimer = null;
  }
  state.toastCardId = null;
  toastPending = null;
  finishToast(false);
}

function lookShowToast(text, opts = {}) {
  if (!text) return;
  if (READ_ONLY && opts.undo) opts = { ...opts, undo: null };
  if (toastNow && toastNow.undo && opts.agent) {
    toastPending = { text, opts };
    return;
  }
  if (toastNow) finishToast(false);

  const color = String(opts.color || "");
  const danger = Boolean(opts.error) || /danger|--lk-bad/i.test(color);
  const warn = !danger && /warn|--lk-ai/i.test(color);
  const undoFn = !READ_ONLY && typeof opts.undo === "function" ? opts.undo : null;
  const duration = opts.duration || (undoFn ? 4000 : // ⌘Z still works after it
     danger || opts.agent ? 9000 : text.length < 30 ? 1800 : 4200); // a sentence takes longer to read than a word

  state.toastCardId = opts.cardId || null;
  toastEl.classList.toggle("is-error", danger);
  toastEl.classList.toggle("is-warn", warn);
  toastEl.classList.toggle("is-agent", Boolean(opts.agent));
  toastText.textContent = text;
  toastDot.style.display = opts.agent ? "" : "none";
  toastDot.style.backgroundColor = opts.color || "var(--lk-ai)";
  if (opts.agent) {
    toastAgent.textContent = opts.agent;
    toastAgent.classList.remove("is-hidden");
  } else {
    toastAgent.textContent = "";
    toastAgent.classList.add("is-hidden");
  }
  toastUndo.classList.toggle("is-hidden", !undoFn);
  toastEl.classList.remove("is-hidden");
  kit.move(toastEl, [
    // Not `translate`, which keeps it in the middle.
    { opacity: 0, transform: "translateY(12px) scale(.98)" },
    { opacity: 1, offset: 0.5 },
    { opacity: 1, transform: "none" },
  ], 220, kit.EASE);

  if (toastRing) toastRing.getAnimations?.().forEach((a) => a.cancel());
  let started = performance.now();
  let remaining = duration;
  let timer = 0;
  let ringAnim = null;
  let paused = false;
  let done = false;
  const cur = {
    undo: undoFn,
    gone: typeof opts.gone === "function" ? opts.gone : null,
    stop() {
      done = true;
      clearTimeout(timer);
      timer = 0;
      if (ringAnim) {
        ringAnim.cancel();
        ringAnim = null;
      }
      toastEl.removeEventListener("pointermove", cur.pause);
      toastEl.removeEventListener("pointerleave", cur.resume);
    },
    pause() {
      if (paused || done) return;
      paused = true;
      clearTimeout(timer);
      timer = 0;
      remaining = Math.max(0, remaining - (performance.now() - started));
      if (ringAnim) ringAnim.pause();
    },
    resume() {
      if (!paused || done) return;
      paused = false;
      started = performance.now();
      timer = setTimeout(tick, remaining);
      if (ringAnim) ringAnim.play();
    },
  };
  const tick = () => {
    if (toastNow !== cur || paused || done) return;
    done = true;
    finishToast(true);
  };
  toastNow = cur;
  timer = setTimeout(tick, remaining);
  if (undoFn && toastRing && !kit.calm()) {
    ringAnim = toastRing.animate(
      [{ strokeDashoffset: 0 }, { strokeDashoffset: 1 }],
      { duration, easing: "linear", fill: "forwards" }
    );
  }
  toastEl.addEventListener("pointermove", cur.pause); // moves on it: a pointer that only lies where it comes up does not hold it
  toastEl.addEventListener("pointerleave", cur.resume);
}

showToast = lookShowToast;
hideToast = lookHideToast;
kit.say = (text, { error, ...more } = {}) => {
  lookShowToast(text, { ...(error ? { color: "var(--danger)", error: true } : {}), ...more });
};

/** marks.js: this was just undone, also by a key. A message that offers it is out of date. */
kit.undone = (entry) => {
  if (toastNow && toastNow.undo && toastNow.undo.entry === entry) finishToast(true);
};

toastUndo.addEventListener("click", (e) => {
  e.stopPropagation();
  const fn = toastNow && toastNow.undo;
  const pending = toastPending;
  toastPending = null;
  if (toastNow) toastNow.gone = null;
  finishToast(false);
  if (typeof fn === "function") guarded(() => fn());
  if (pending && !toastNow) lookShowToast(pending.text, pending.opts);
});
toastEl.addEventListener("click", () => {
  if (state.toastCardId && getCard(state.toastCardId)) focusCard(state.toastCardId);
  lookHideToast();
  focusViewport();
});

for (const close of document.querySelectorAll(".modal-close, #btn-insp-close")) {
  if (!close.dataset.tip) close.dataset.tip = "Close";
  if (!close.dataset.key) close.dataset.key = "Esc";
}

// ----- notices that change the frame ------------------------------------------------------

onNews((what) => {
  if (what.has("undo") || what.has("edit") || what.has("selection") || what.has("board")) syncUndo();
  if (what.has("agents")) syncAgents();
  if (what.has("theme")) drawDots();
  if (what.has("agents") || what.has("projects") || what.has("auth") || what.has("health") || what.has("theme") || what.has("selection") || what.has("edit") || what.has("tool") || what.has("board")) {
    scheduleMargins();
  }
});

window.addEventListener("resize", scheduleMargins);

// The page itself notices a lost network only when the stream has been silent for 40 seconds; the browser says it at once.
window.addEventListener("offline", () => {
  if (!state.sse) return;
  setConnStatus("reconnecting");
  dom.connStatus.classList.add("is-lasting"); // known, so said at once
});
window.addEventListener("online", () => state.sse && connectSse());
if (typeof ResizeObserver === "function") {
  const cornersResize = new ResizeObserver(scheduleMargins);
  cornersResize.observe(kit.left);
  cornersResize.observe(kit.right);
  if (kit.bar && kit.bar.isConnected) cornersResize.observe(kit.bar);
}

// First paint of what is here now; the board loads after this file runs.
syncUndo();
syncAgents();
drawDots();
updateMargins();
requestAnimationFrame(updateMargins);

// ----- the sign for a lost connection -------------------------------------------------------
// Each new connection begins with "reconnecting". It is said when it lasts.

const sayStatus = setConnStatus;
let lost = 0;
setConnStatus = (status) => {
  if (status !== "reconnecting") {
    clearTimeout(lost);
    lost = 0;
    dom.connStatus.classList.remove("is-lasting");
  } else if (!lost) lost = setTimeout(() => dom.connStatus.classList.add("is-lasting"), 1200);
  sayStatus(status);
};

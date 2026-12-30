// What the files of the new look share. It comes first and has no function of its own around it, so `kit` is there for all of them.
const kit = (() => {
  const ICONS = {
    point: "<path d='M5 3.5l13 6.6-5.6 1.9-2.3 5.6z'/>",
    hand: "<path d='M7 12V6.2a1.6 1.6 0 0 1 3.2 0V11m0-6.1a1.6 1.6 0 0 1 3.2 0V11m0-4.8a1.6 1.6 0 0 1 3.2 0V13c0 4-2.2 7-6 7-3 0-4.4-1.6-5.6-4L3.4 12.800a1.500 1.500 0 0 1 2.500-1.600L7 12.900'/>",
    note: "<path d='M4 5.500A1.500 1.500 0 0 1 5.500 4h13A1.500 1.500 0 0 1 20 5.500V14l-6 6H5.500A1.500 1.500 0 0 1 4 18.500zM14 20v-4.500a1.500 1.500 0 0 1 1.500-1.500H20'/>",
    plus: "<path d='M12 5v14M5 12h14'/>",
    minus: "<path d='M6 12h12'/>",
    copy: "<rect x='8.500' y='8.500' width='11' height='11' rx='2'/><path d='M5.500 15.500h-.200A1.300 1.300 0 0 1 4 14.200V5.500A1.500 1.500 0 0 1 5.500 4h8.700a1.300 1.300 0 0 1 1.300 1.300v.200'/>",
    down: "<path d='M12 4v11m-4.500-4.500L12 15l4.500-4.500M5 19.500h14'/>",
    bin: "<path d='M5 7h14M9.500 7V4.500h5V7M7 7l.800 12.500h8.400L17 7M10.500 11v5M13.500 11v5'/>",
    pen: "<path d='M5 19l1-4L15.500 5.500a1.800 1.800 0 0 1 3 3L9 18l-4 1z'/>",
    up: "<path d='M12 19V6m-5.500 5.500L12 6l5.500 5.500'/>",
    more: "<path d='M6 12h.01M12 12h.01M18 12h.01' stroke-width='3'/>",
    chev: "<path d='M8 10.500l4 4 4-4'/>",
    round: "<path d='M5 19v-6a8 8 0 0 1 8-8h6'/>",
    grid: "<rect x='4.5' y='4.5' width='6.5' height='15' rx='1.5'/><rect x='14' y='4.5' width='5.5' height='6.5' rx='1.5'/><rect x='14' y='14' width='5.5' height='5.500' rx='1.5'/>",
    back: "<path d='M8.500 5 4 9.500 8.500 14M4.500 9.500H14a5 5 0 0 1 0 10h-3'/>",
    check: "<path d='m5 12.500 4.500 4.500L19 7.500'/>",
    x: "<path d='M7 7l10 10M17 7 7 17'/>",
    link: "<path d='M10 14a4 4 0 0 0 5.700 0l3-3A4 4 0 0 0 13 5.300l-1 1M14 10a4 4 0 0 0-5.700 0l-3 3a4 4 0 0 0 5.700 5.700l1-1'/>",
    moon: "<path d='M19.500 14.500A8 8 0 0 1 9.500 4.500a8 8 0 1 0 10 10z'/>",
    out: "<path d='M14 4.500H6.500A1.500 1.500 0 0 0 5 6v12a1.500 1.500 0 0 0 1.500 1.500H14M10 12h10m-3.500-3.500L20 12l-3.500 3.500'/>",
  };
  const EASE = "cubic-bezier(.22,1,.36,1)";
  // A spring without a wobble, as steps, since CSS has none.
  const SPRING = `linear(${Array.from({ length: 25 }, (_, i) => (i === 24 ? 1 : (1 - (1 + (9.2 * i) / 24) * Math.exp((-9.2 * i) / 24)).toFixed(4))).join()})`;

  const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /** An element: el("button", { class: "lk-b", type: "button", "aria-label": "Bold", onclick: run }, "B", other). Strings become text, never HTML. */
  function el(tag, attributes = {}, ...inside) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      if (value === null || value === undefined || value === false) continue;
      if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value === true ? "" : value);
    }
    node.append(...inside.flat().filter((one) => one !== null && one !== undefined && one !== false));
    return node;
  }

  /** One of ICONS. `add` gives it another drawing: the inside of a 24 x 24 SVG, written by us, never by a person. */
  function icon(name, size = 22) {
    const box = document.createElement("span");
    box.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;
    return box.firstChild;
  }
  icon.add = (name, inside) => {
    ICONS[name] = inside;
  };

  /**
   * A button of a bar. `words`: the label is written on it, else it is only its name and its tip. `key` is shown in the tip. `pressed` makes it
   * a switch, `opens` one that opens a pop-up. A click gives the board its keys back, unless it opened something or `stay` is set.
   */
  function button({ label, icon: name, face, words, key, pressed, opens, stay, run, ...more }) {
    const node = el("button", {
      type: "button",
      class: `lk-b${words ? " has-words" : ""}`,
      "aria-label": words ? null : label,
      "data-tip": words && !key ? null : label,
      "data-key": key,
      "aria-pressed": pressed === undefined ? null : String(pressed),
      "aria-haspopup": opens ? "true" : null,
      "aria-expanded": opens ? "false" : null,
      ...more,
    }, face || (name ? icon(name) : null), words ? el("span", {}, label) : null);
    node.addEventListener("click", (e) => {
      if (node.getAttribute("aria-disabled") === "true") return;
      guarded(() => run && run(node, e));
      if (!opens && !stay && !open && document.activeElement === node) focusViewport();
    });
    return node;
  }

  /** Animates what lies outside `#stage`; never anything in it (R5). Null when the person wants no motion. */
  function move(node, frames, ms = 200, easing = SPRING, more = {}) {
    if (!node || calm()) return null;
    if (dom.stage.contains(node)) throw new Error("nothing on the board may be animated");
    return node.animate(frames, { duration: ms, easing, fill: "backwards", ...more });
  }
  const after = (animation, run) => (animation ? animation.finished.then(run, run) : run());

  // ----- pop-ups: one at a time -----------------------------------------------------------

  let open = null; // { node, by, closed }

  /** Opens `inside` next to the button `by`, or closes it when it was open. `down` for one at the top of the screen. `closed` runs once it goes. */
  function popup(by, inside, { down = false, label = "", closed = null, className = "" } = {}) {
    const again = open && open.by === by;
    closePopup();
    if (again) return null;
    const node = el("div", { class: `lk-pop ${className}`, role: "dialog", tabindex: "-1", "aria-label": label || by.getAttribute("aria-label") || by.textContent.trim() }, inside);
    document.body.append(node);
    by.setAttribute("aria-expanded", "true");
    open = { node, by, down, closed };
    hideTip();
    const start = buttonBox(by);
    placePopup();
    morph(node, start, faceOf(node, boxOf(node)), 340);
    move(node, [{ opacity: 0 }, { opacity: 1 }], 70, "linear"); // the words of the button go softly
    news("popup");
    for (const child of node.children) move(child, [{ opacity: 0 }, { opacity: 1 }], 200, "ease-out", { delay: 90 });
    return node;
  }
  // A pop-up comes out of its button and goes back into it: the box itself grows, so its corners and its shadow are right at each moment.
  const MORPH = "cubic-bezier(.32,.72,0,1)";
  const px = (n) => `${Math.round(n)}px`;
  const boxOf = (node) => ({ top: px(node.offsetTop), left: px(node.offsetLeft), width: px(node.offsetWidth), height: px(node.offsetHeight), borderRadius: "22px" });
  // It has the colour of its button when it starts, which may be the grey of a button under the pointer.
  const paint = (node) => getComputedStyle(node).backgroundColor;
  const faceOf = (node, box) => ({ ...box, backgroundColor: paint(node) });
  function buttonBox(by) {
    const b = by.getBoundingClientRect(), round = parseFloat(getComputedStyle(by).borderTopLeftRadius) || 14;
    const own = paint(by), clear = /^rgba\(.*, 0\)$|^transparent$/.test(own);
    return b.width ? { ...(!clear && { backgroundColor: own }), top: px(b.top), left: px(b.left), width: px(b.width), height: px(b.height), borderRadius: px(Math.min(b.height / 2, round > 40 || getComputedStyle(by).borderTopLeftRadius.endsWith("%") ? b.height / 2 : round)) } : null;
  }
  let morphing = null; // { node, stop }
  function morph(node, from, to, ms, more = {}) {
    if (morphing) morphing.stop();
    if (!from || !to) return null;
    // What is inside keeps its width, or its lines would break anew at each step.
    const inside = Array.from(node.children), wide = inside.map((one) => Math.ceil(one.getBoundingClientRect().width));
    const animation = move(node, [{ ...from, overflow: "clip" }, { ...to, overflow: "clip" }], ms, MORPH, more);
    if (!animation) return null;
    inside.forEach((one, i) => (one.style.width = px(wide[i])));
    const mine = { node, animation, ms, stop() {
      if (morphing === mine) morphing = null;
      for (const one of inside) one.style.width = "";
      if (!more.fill) animation.cancel();
    } };
    morphing = mine;
    animation.finished.then(mine.stop, () => {});
    return animation;
  }
  /** Changes what is in the open pop-up: it glides to its new size, and what is `fresh` comes in, so that nothing is suddenly there. */
  function grow(change, ...fresh) {
    if (!open) return void change();
    const { node } = open, before = boxOf(node); // also in the middle of its opening
    if (morphing) morphing.stop();
    change();
    placePopup();
    const now = boxOf(node);
    if (before.height !== now.height || before.width !== now.width) morph(node, before, now, 280);
    for (const one of fresh) if (one.isConnected && !one.hidden) move(one, [{ opacity: 0, translate: "0 -10px" }, { opacity: 1, translate: "0 0" }], 260, EASE, { delay: 70 });
  }
  // With the keys the first row has the focus, and its ring. After a click the pop-up itself has it: the arrows work, and no row looks chosen.
  let byKeys = false;
  window.addEventListener("keydown", () => (byKeys = true), true);
  window.addEventListener("pointerdown", () => (byKeys = false), true);
  const focusFirst = (node, selector = ".lk-it") => ((byKeys && node.querySelector(selector)) || node).focus({ preventScroll: true });
  /** Again after its content grew or shrank. */
  function placePopup() {
    if (!open) return;
    // On its way it is not as large as it will be. It is measured without that, and goes on from where it is.
    const going = morphing && morphing.node === open.node ? morphing : null, at = going && { ...faceOf(open.node, boxOf(open.node)), borderRadius: getComputedStyle(open.node).borderRadius };
    const gone = going ? Number(going.animation.currentTime) || 0 : 0;
    if (going) going.stop();
    const { node, by, down } = open, r = by.getBoundingClientRect(), w = node.offsetWidth, h = node.offsetHeight;
    const wanted = down ? (r.left > window.innerWidth / 2 ? r.right - w : r.left) : r.left + r.width / 2 - w / 2;
    const left = Math.max(12, Math.min(window.innerWidth - w - 12, wanted)), top = down ? r.bottom + 10 : barTop() - h - 10;
    node.style.left = `${left}px`;
    node.style.top = `${Math.max(12, top)}px`;
    node.style.transformOrigin = `${Math.max(0, Math.min(w, r.left + r.width / 2 - left))}px ${down ? 0 : h}px`;
    if (going) morph(node, at, faceOf(node, boxOf(node)), Math.max(120, going.ms - gone));
  }
  /** `back`: the focus returns to the button that opened it. */
  function closePopup(back = false) {
    if (!open) return false;
    const { node, by, closed } = open, from = faceOf(node, boxOf(node));
    open = null;
    node.inert = true;
    node.classList.add("is-going");
    if (by.isConnected) by.setAttribute("aria-expanded", "false");
    const to = by.isConnected && buttonBox(by);
    news("popup");
    for (const child of node.children) move(child, [{ opacity: getComputedStyle(child).opacity }, { opacity: 0 }], 90, "ease-out", { fill: "both" });
    morph(node, from, to, 200, { fill: "both" });
    after(move(node, [{ opacity: 1 }, { opacity: 1, offset: 0.65 }, { opacity: 0 }], 200, "linear", { fill: "both" }), () => node.remove());
    if (back && by.isConnected) by.focus({ preventScroll: true });
    else if (node.contains(document.activeElement)) focusViewport();
    if (closed) guarded(closed);
    return true;
  }
  window.addEventListener("pointerdown", (e) => {
    if (open && !open.node.contains(e.target) && !open.by.contains(e.target)) closePopup();
  }, true);
  window.addEventListener("resize", () => closePopup());
  // Before the page's own Esc, which would leave the design.
  window.addEventListener("keydown", (e) => {
    if (!open || e.isComposing) return;
    // A field that is being renamed takes its own Esc: only the name is given up, not the whole list.
    if (e.key === "Escape" && !(e.target.closest && e.target.closest("[data-own-esc]"))) {
      e.preventDefault();
      e.stopImmediatePropagation();
      closePopup(true);
    }
  }, true);

  // The page listens on the window: Enter would open the chosen design and Backspace delete it, while a button or a pop-up has the caret.
  const HOLDS_KEYS = "button, a[href], select, summary, [role=menuitem], [role=option]";
  document.addEventListener("keydown", (e) => {
    const on = e.target.closest ? e.target : document.body, mod = e.metaKey || e.ctrlKey;
    if (open ? !mod : (e.key === "Enter" || e.key === " ") && on.closest(HOLDS_KEYS) && !on.closest("#stage")) e.stopPropagation();
  });

  /** The rows of a menu: [label, run, icon, key, kind], null is a line. `kind`: "danger" or "now". The arrows go through them. */
  function menu(by, rows, options = {}) {
    const list = el("div", { class: "lk-menu", role: "menu" });
    for (const row of rows) {
      if (row === null) list.append(el("div", { class: "lk-line", role: "separator" }));
      else if (row) {
        const [label, run, name, key, kind] = row;
        list.append(el("button", {
          type: "button", class: `lk-it${kind ? ` is-${kind}` : ""}`, role: "menuitem", tabindex: "-1", "aria-current": kind === "now" ? "true" : null,
          onclick: () => { closePopup(); guarded(run); },
        }, name ? icon(name, 20) : null, el("span", { class: "lk-n" }, label), key ? el("kbd", {}, key) : null));
      }
    }
    const node = popup(by, list, options);
    if (node) arrows(node, ".lk-it"), focusFirst(node);
    return node;
  }
  /** Up, down, Home and End go through what matches `selector` in `node`. */
  function arrows(node, selector) {
    node.addEventListener("keydown", (e) => {
      const all = Array.from(node.querySelectorAll(selector)).filter((one) => one.offsetParent), at = all.indexOf(document.activeElement);
      const to = { ArrowDown: at + 1, ArrowUp: at < 0 ? all.length - 1 : at - 1 + all.length, Home: 0, End: all.length - 1 }[e.key];
      if (to === undefined || !all.length) return;
      e.preventDefault();
      e.stopPropagation();
      all[to % all.length].focus();
    });
  }

  // ----- the bar at the bottom ------------------------------------------------------------

  const inner = el("div", { class: "lk-in" }), bar = el("div", { id: "lk-bar", role: "toolbar", "aria-label": "Tools" }, inner);
  const kinds = [];
  let shown = null; // { kind, key, update }
  let growing = null, grown = 0; // the animation of the bar, and its height at the end of it
  /** The room a fitted board leaves for the bar. While the bar grows it counts as grown, or the board is fitted to a bar that is still small. */
  function makeRoom() {
    const height = growing && growing.playState === "running" ? grown : bar.isConnected ? bar.offsetHeight : 0;
    MARGINS.bottom = Math.max(110, Math.round(height + (window.innerWidth <= 900 ? 80 : 60)));
  }

  /**
   * Another kind of bar: { name, rank, wide, when, build }. The one with the highest `rank` whose `when()` gives a string is shown; that string is
   * what the bar is about, such as a card's id. `build(row)` fills the bar and returns a function that brings its values up to date. The bar is
   * built again only when the kind or the string changes; else only that function runs, which must leave alone a field somebody types in (R4).
   */
  function addBar(kind) {
    kinds.push(kind);
    kinds.sort((a, b) => b.rank - a.rank);
  }
  function showBar(again = false) {
    if (READ_ONLY) return;
    let kind = null, key = null;
    for (const one of kinds) {
      key = guarded(one.when);
      if (typeof key === "string") {
        kind = one;
        break;
      }
    }
    if (!kind) return;
    if (!again && shown && shown.kind === kind && shown.key === key) {
      if (shown.update) guarded(shown.update);
      return;
    }
    if (open && bar.contains(open.by)) closePopup();
    hideTip();
    const first = !shown, turned = shown && shown.kind !== kind, before = bar.getBoundingClientRect(), hadFocus = inner.contains(document.activeElement), hadBox = hadFocus && document.activeElement.matches("textarea");
    if (turned && !calm()) {
      const old = inner.cloneNode(true);
      old.className = "lk-in is-old";
      old.inert = true;
      old.setAttribute("aria-hidden", "true");
      old.style.width = `${inner.offsetWidth}px`;
      for (const node of old.querySelectorAll("[id]")) node.removeAttribute("id");
      bar.querySelector(".is-old")?.remove();
      bar.append(old);
      after(move(old, [{ opacity: 1 }, { opacity: 0 }], 110, EASE, { fill: "both" }), () => old.remove());
    }
    if (growing) growing.cancel(); // or the new box measures itself in a bar that is still squeezed
    inner.textContent = "";
    inner.classList.toggle("is-wide", Boolean(kind.wide));
    bar.dataset.kind = kind.name;
    shown = { kind, key, update: null };
    shown.update = guarded(() => kind.build(inner)) || null;
    if (shown.update) guarded(shown.update);
    // Words that are being typed go on in the next box, never to the board, where a key can delete.
    if (hadFocus && !inner.contains(document.activeElement)) {
      const box = hadBox && inner.querySelector("textarea");
      if (box) box.focus({ preventScroll: true });
      else focusViewport();
    }
    const now = bar.getBoundingClientRect();
    if (!first && before.width && (Math.abs(before.width - now.width) > 1 || Math.abs(before.height - now.height) > 1)) {
      growing = move(bar, [{ width: `${before.width}px`, height: `${before.height}px` }, { width: `${now.width}px`, height: `${now.height}px` }], 320);
    }
    if (turned) Array.from(inner.querySelectorAll(".lk-row > :not(.lk-space):not(.lk-gap):not(.lk-slide), .lk-ask")).forEach((node, i) =>
      move(node, [{ opacity: 0, translate: "0 6px" }, { opacity: 1, translate: "0 0" }], 220, SPRING, { delay: 50 + Math.min(i * 22, 150) }));
    document.documentElement.style.setProperty("--lk-bar", `${now.height}px`);
    grown = now.height;
    makeRoom();
  }
  const row = (...inside) => el("div", { class: "lk-row" }, ...inside);
  const space = () => el("span", { class: "lk-space" }), gap = () => el("span", { class: "lk-gap" });
  const barTop = () => (bar.isConnected ? bar.getBoundingClientRect().top : window.innerHeight);

  // ----- tips -----------------------------------------------------------------------------

  const tip = el("div", { id: "lk-tip", "aria-hidden": "true" });
  let tipTimer = 0;
  function hideTip() {
    clearTimeout(tipTimer);
    tip.classList.remove("is-shown");
  }
  document.addEventListener("pointerover", (e) => {
    const by = e.target.closest?.("[data-tip]");
    hideTip();
    if (!by || e.pointerType === "touch") return;
    tipTimer = setTimeout(() => {
      if (!by.isConnected || by.getAttribute("aria-expanded") === "true") return;
      const r = by.getBoundingClientRect(), low = r.top < 90;
      tip.textContent = by.dataset.tip;
      if (by.dataset.key) tip.append(el("kbd", {}, by.dataset.key));
      tip.style.left = `${Math.max(tip.offsetWidth / 2 + 8, Math.min(window.innerWidth - tip.offsetWidth / 2 - 8, r.left + r.width / 2))}px`;
      tip.style.top = `${low ? r.bottom + 8 : r.top - tip.offsetHeight - 8}px`;
      tip.classList.add("is-shown");
    }, 350);
  });
  document.addEventListener("pointerdown", hideTip, true);
  document.addEventListener("keydown", hideTip, true);

  // The top corners: boards.js fills the left one and, after the agents of frame.js, the right one.
  const left = el("div", { id: "lk-left" }), right = el("div", { id: "lk-right" });
  // What a visitor may not touch is not even there (R7).
  LOOKS.push(() => {
    document.body.append(tip);
    dom.app.append(left, right);
    if (!READ_ONLY) dom.app.append(bar);
  });
  // The bar is asked last, when every file has added its kinds; and after each change that can matter to it.
  const FOR_BAR = ["selection", "edit", "tool", "board", "theme", "agents"];
  onNews((what) => {
    if (FOR_BAR.some((one) => what.has(one))) showBar();
  });
  queueMicrotask(() => NEW_LOOK && showBar());

  // Replaced by the file that owns it, so that the others can call it before that one is there.
  const shared = {
    /** frame.js: a message. { undo: run, error: true, color, agent, cardId, duration, gone: run once it has left without Undo }. */
    say: (text, { error, ...more } = {}) => showToast(text, { ...(error && { color: "var(--danger)" }), ...more }),
    /** notes.js: the ids of the notes that stick to a design. */
    stuckTo: () => [],
    /** notes.js: saves the notes, and says how many could not be. */
    notesLeft: async () => 0,
    /** marks.js: whether shift-cmd-Z on the board has something, and doing it. */
    canRedo: () => false,
    redo: () => {},
  };

  return { ...shared, left, right, el, icon, button, popup, placePopup, grow, focusFirst, closePopup, isOpen: (by) => Boolean(open && (!by || open.by === by)), menu, arrows, addBar, showBar, makeRoom, row, space, gap, bar, barTop, move, after, calm, hideTip, EASE, SPRING };
})();

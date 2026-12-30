// The bars for a design, a picture or another card, a thing in a design and a new design;
// the colour and font pop-ups; "More" for the page's own side panel; asking Claude; and the request labels on designs.
// A visitor builds none of it.
if (READ_ONLY) return;

// ----- what the bars keep -------------------------------------------------------------------

const sizeField = styleFields.find((one) => one.name === "font-size");
const colourField = styleFields.find((one) => one.name === "color");
const fillField = styleFields.find((one) => one.name === "background-color");

// Words typed and not sent, by design (a picture uses its own card id, a new design " new"). Kept while the page is open (A1, R4).
// Also over a reload, which is how another board opens.
const DRAFTS = "lk-drafts";
const drafts = new Map(Object.entries(safeJsonParse(sessionStorage.getItem(DRAFTS) || "") || {}));
for (const name of ["set", "delete"]) {
  drafts[name] = function (...args) {
    const out = Map.prototype[name].apply(this, args);
    try {
      sessionStorage.setItem(DRAFTS, JSON.stringify(Object.fromEntries(Array.from(this).filter(([, words]) => words))));
    } catch (_) {}
    return out;
  };
}
if (dom.btnSignout) dom.btnSignout.addEventListener("click", () => sessionStorage.removeItem(DRAFTS));
let fresh = null; // { viewport, title, path } while the new-design bar is open
let creatingFresh = false;
let moreOpen = false; // the page's side panel, opened by More on a thing
let thingUpdate = null; // the bar of the chosen thing, for popups that change a colour
let colourPop = null; // { node, field, sync } while a colour pop-up is open
let activeAsk = null; // { targetId, textarea, sendBtn, updateSend, grow } of the bar on screen
let press = null; // the pointerdown before the tap the page is about to handle

const writeClicks = new Set(); // pointerup stamps of double-clicks that must write at once
const armedPicked = new Set(); // picked requests whose Take back was pressed once
const hiddenLabels = new Set(); // picked requests whose label was removed by a second press
const takingBack = new Set();

/** A tag is the first word, or a name that somebody here has: "@acme" in "our handle (@acme)" or an "@media" rule is part of the words. */
const isAgentName = (name) => /^agents?$/i.test(name) || otherAgents().some((one) => one.name.toLowerCase() === name.toLowerCase());
const tagsIn = (text) => Array.from(String(text || "").matchAll(/(?:^|[\s(])@([A-Za-z][A-Za-z0-9._-]*)/g), (hit) => [hit[1].replace(/[._-]+$/, ""), hit.index === 0 && hit[0][0] === "@"]).filter(([name, isFirst]) => isFirst || isAgentName(name));
const withMention = (words) => (tagsIn(words).length ? words : `@agent ${words}`);
const requestWords = (card) => {
  const rest = String(card.text || "").replace(/(^|[\s(])@([A-Za-z][A-Za-z0-9._-]*)/g, (all, before, name, at) => (at === 0 && !before || isAgentName(name) ? before : all)).replace(/\s+/g, " ").trim();
  return rest || String(card.text || "").trim();
};
const agentsHere = () => otherAgents().length > 0;
const hasWarnings = () => {
  const page = state.edit.inspect;
  const el = state.edit.selectedEl;
  if (!page || !el) return false;
  const overflows = Array.isArray(page.overflows) ? page.overflows : [];
  if (overflows.some((one) => one && one.selector === el.selector)) return true;
  // A missing file belongs to the page, not to one element: show it on media or a background picture.
  const missing = Array.isArray(page.netFailures) && page.netFailures.length > 0;
  if (!missing) return false;
  const styles = el.styles || {};
  return /^(img|image|video|iframe|object|embed)$/i.test(el.tag || "") || /url\(/i.test(`${styles["background-image"] || ""} ${styles["background"] || ""}`);
};

function setButtonWords(btn, text, off) {
  const label = btn.querySelector("span");
  if (label) label.textContent = text;
  btn.setAttribute("aria-disabled", off ? "true" : "false");
}

function defaultViewport() {
  const first = dom.inputSlideViewport && dom.inputSlideViewport.options && dom.inputSlideViewport.options[0];
  return (first && first.value) || "1920,1080";
}
const sizeText = (viewport) => String(viewport || "").replace(",", " × ");

kit.icon.add("file", "<rect x='4' y='5' width='16' height='14' rx='2'/><path d='m4.500 16 4.500-4.500 3.500 3.500 2.500-2.500 4.500 4.500M15 9.200h.01'/>");
kit.icon.add("leave", "<path d='M14 6l-6 6 6 6'/>");

// ----- a small picture of a card ------------------------------------------------------------

function thumbSrc(card) {
  if (card.kind === "image") {
    const node = state.cardDom.get(card.id);
    const img = node && node.querySelector(".card-image-el");
    return resolveImageUrl(card, state.project) || (img && (img.currentSrc || img.src)) || "";
  }
  if (card.kind === "artboard") {
    const node = state.cardDom.get(card.id);
    const img = node && node.querySelector(".artboard-img");
    let src = img && (img.currentSrc || img.getAttribute("src"));
    if (src?.startsWith("blob:")) src = img.dataset.currentUrl; // this address may be given back already
    return src || artboardRenderUrl(card, 1);
  }
  return "";
}

kit.thumbSrc = thumbSrc;

function cardThumb(card) {
  const box = kit.el("span", { class: "lk-th", "aria-hidden": "true" });
  const img = kit.el("img", { class: "lk-th-img", alt: "", draggable: "false" });
  const code = card.code || cardLabel(card).slice(0, 3);
  const fallback = kit.el("span", { class: "lk-th-code" }, code);
  const src = thumbSrc(card);
  if (src) {
    img.src = src;
    box.append(img);
  } else {
    box.append(fallback);
  }
  return {
    box,
    update() {
      const next = thumbSrc(card);
      if (!next) return;
      if (!img.isConnected) {
        fallback.remove();
        box.append(img);
      }
      if (img.getAttribute("src") !== next) img.src = next;
    },
  };
}

// ----- the box to ask an agent --------------------------------------------------------------

function makeAsk({ targetId, draftKey, placeholder, chip, send, canSendEmpty = false }) {
  const textarea = kit.el("textarea", {
    class: "lk-ata",
    rows: "1",
    placeholder,
    "aria-label": "Ask Claude",
    spellcheck: "false",
    autocomplete: "off",
  });
  textarea.value = drafts.get(draftKey) || "";
  const sendBtn = kit.button({ label: "Send", icon: "up", stay: true, run: () => attemptSend() });
  sendBtn.classList.add("lk-send");
  sendBtn.setAttribute("data-tip", "Send");
  sendBtn.setAttribute("data-key", "↵");

  const grow = () => {
    if (!textarea.isConnected) return;
    textarea.style.height = "44px";
    textarea.style.height = `${Math.min(140, Math.max(44, textarea.scrollHeight))}px`;
  };
  const updateSend = () => {
    const ok = canSendEmpty || textarea.value.trim().length > 0;
    sendBtn.setAttribute("aria-disabled", ok ? "false" : "true");
  };

  async function attemptSend() {
    const sent = textarea.value, words = sent.trim();
    if (!words && !canSendEmpty) return;
    // The words leave at once, so that they cannot go twice, and what is typed now is the next request. They come back only if they were not sent.
    textarea.value = "";
    drafts.delete(draftKey);
    grow();
    updateSend();
    // The caret stays for the next words; on a phone the keyboard goes, to show the board.
    if (document.activeElement === textarea && matchMedia("(pointer: coarse)").matches) textarea.blur();
    try {
      if ((await send(sent, words)) === false) putBack(draftKey, sent);
    } catch (err) {
      putBack(draftKey, sent);
      kit.say((err && err.message) || "Could not send the request", { error: true });
    }
  }

  textarea.addEventListener("input", () => {
    drafts.set(draftKey, textarea.value);
    grow();
    updateSend();
  });
  textarea.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      attemptSend();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (draftKey === " new" && fresh) {
        fresh = null;
        kit.showBar();
      }
      focusViewport();
    }
  });

  const box = kit.el("form", { class: "lk-ask", onsubmit: (e) => e.preventDefault() }, chip, textarea, sendBtn);
  activeAsk = { targetId, draftKey, textarea, sendBtn, updateSend, grow };
  updateSend();
  return { box, textarea, sendBtn, updateSend, grow };
}

/** Words that were not sent are in their box again, before those typed since. */
function putBack(key, words) {
  if (!words.trim()) return;
  const since = drafts.get(key) || "", all = since.trim() ? `${words}\n${since}` : words;
  drafts.set(key, all);
  if (!activeAsk || activeAsk.targetId !== key || !activeAsk.textarea.isConnected) return;
  activeAsk.textarea.value = all;
  activeAsk.grow();
  activeAsk.updateSend();
}

/** Puts a request on the board. When only the answer got lost, it is there already: sent again, the agents would do it twice. */
async function addRequest(body) {
  const before = new Set(state.cards.map((card) => card.id));
  try {
    await apiPost("card.add", body);
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) throw err;
    const now = await apiPost("board.get", {}).catch(() => null);
    const isThere = now && now.cards.some((card) => !before.has(card.id) && card.text === body.text && (now.edges || []).some((edge) => edge.from === body.after && edge.to === card.id));
    if (!isThere) throw err;
  }
}

async function sendAfterCard(cardId, words) {
  if (!words) return false;
  await addRequest({ kind: "note", text: withMention(words), after: cardId });
  kit.say(agentsHere() ? "Sent to the agents" : "No agent is here yet");
  return true;
}

async function sendToChosenThing(words) {
  if (!words) return false;
  const cardId = state.edit.cardId;
  const card = cardId && getCard(cardId);
  if (!card) throw new Error("Choose a design first");
  const el = state.edit.selectedEl;
  const body = { kind: "note", text: withMention(words), after: card.id };
  if (el && state.edit.inspect) body.pin = buildElementPin(card, state.edit.inspect, el);
  await addRequest(body);
  kit.say(agentsHere() ? "Sent to the agents" : "No agent is here yet");
  return true;
}

// ----- Download says what really happened ---------------------------------------------------

async function downloadFromBar(btn, cardId) {
  const card = getCard(cardId);
  if (!card || btn.dataset.busy) return;
  btn.dataset.busy = "1";
  const says = (now) => {
    btn.setAttribute("aria-disabled", String(Boolean(now)));
    btn.setAttribute("aria-busy", String(now === "making"));
    btn.says(now);
  };
  says("making");
  let failed = false;
  try {
    const less = await kit.savePicture(card);
    kit.say(less ? `Downloaded ${less}` : "Downloaded", less ? { color: "var(--warn)", duration: 9000 } : {});
  } catch (err) {
    failed = true;
    kit.say(err instanceof TypeError ? "The server could not be reached." : err.message || "Download failed", { error: true });
  }
  if (!btn.isConnected) return;
  if (failed) {
    says(null);
    delete btn.dataset.busy;
    return;
  }
  says("made");
  setTimeout(() => {
    if (!btn.isConnected) return;
    says(null);
    delete btn.dataset.busy;
  }, 1100);
}

// ----- the design menu and the picture menu -------------------------------------------------

function openDesignMenu(btn, cardId) {
  kit.menu(btn, [
    ["Rename", () => { const card = getCard(cardId); if (card) openRenameModal(card); }, "pen"],
    ["Copy as PNG", () => { const card = getCard(cardId); if (card) copyPicture(card); }, "copy"],
    ["Zoom to it", () => focusCard(cardId), "grid"],
  ], { label: "More" });
}

function openPictureMenu(btn, cardId) {
  kit.menu(btn, [
    ["Rename", () => { const card = getCard(cardId); if (card) openRenameModal(card); }, "pen"],
    ["Zoom to it", () => focusCard(cardId), "grid"],
  ], { label: "More" });
}

// ----- the bar of a chosen design -----------------------------------------------------------

function buildDesignBar(cardId, inner) {
  thingUpdate = null;
  const card = getCard(cardId);
  if (!card) return () => {};
  const row = kit.row();
  const duplicate = kit.button({
    label: "Duplicate",
    icon: "copy",
    key: "⌘D",
    run: () => {
      const now = getCard(cardId);
      if (!now) return;
      if (state.edit.cardId) exitArtboardEdit({ silent: true });
      duplicateCard(now);
    },
  });
  const download = kit.button({
    label: "PNG",
    icon: "asPng",
    "data-gives": "asPng",
    words: true,
    "aria-label": "Download PNG",
    "data-tip": "Download PNG",
    run: (btn) => downloadFromBar(btn, cardId),
  });
  const pdf = kit.button({ label: "PDF", icon: "asPdf", "data-gives": "asPdf", words: true, "aria-label": "Download PDF", "data-tip": "Download PDF", run: () => kit.exportPdf() });
  const remove = kit.button({
    label: "Delete",
    icon: "bin",
    key: "⌫",
    run: () => {
      if (!getCard(cardId)) return;
      if (state.edit.cardId) exitArtboardEdit({ silent: true });
      if (!state.selectedIds.has(cardId) || state.selectedIds.size !== 1) selectOnly(cardId, true);
      deleteSelectedCards();
    },
  });
  remove.classList.add("is-danger");
  const more = kit.button({ label: "More", icon: "more", opens: true, run: (btn) => openDesignMenu(btn, cardId) });
  row.append(duplicate, kit.downloads(download, pdf), kit.space(), more, remove);

  const thumb = cardThumb(card);
  const ask = makeAsk({
    targetId: cardId,
    draftKey: cardId,
    placeholder: "Change this…",
    chip: thumb.box,
    send: async (raw, words) => {
      if (!words) return false;
      return sendAfterCard(cardId, words);
    },
  });
  inner.append(row, ask.box);
  ask.grow();
  scheduleKeepAbove();
  return () => {
    const now = getCard(cardId);
    if (!now) return;
    thumb.update();
    scheduleKeepAbove();
  };
}

// ----- the bar of a picture, or of another card ---------------------------------------------

const CARD_ICONS = (label) => {
  if (/Rename/i.test(label)) return "pen";
  if (/Zoom/i.test(label)) return "grid";
  if (/Delete|Remove/i.test(label)) return "bin";
  if (/Duplicate/i.test(label)) return "copy";
  if (/Download/i.test(label)) return "down";
  return null;
};

function buildCardBar(cardId, inner) {
  thingUpdate = null;
  const card = getCard(cardId);
  if (!card) return () => {};
  const row = kit.row();
  if (card.kind === "image") {
    const duplicate = kit.button({
      label: "Duplicate",
      icon: "copy",
      key: "⌘D",
      run: () => { const now = getCard(cardId); if (now) duplicateCard(now); },
    });
    const download = kit.button({
      label: "Download",
      icon: "asPng",
    "data-gives": "asPng",
      words: true,
      "data-tip": "Download picture",
      run: (btn) => downloadFromBar(btn, cardId),
    });
    const remove = kit.button({
      label: "Delete",
      icon: "bin",
      key: "⌫",
      run: () => {
        if (!getCard(cardId)) return;
        if (!state.selectedIds.has(cardId) || state.selectedIds.size !== 1) selectOnly(cardId, true);
        deleteSelectedCards();
      },
    });
    remove.classList.add("is-danger");
    const more = kit.button({ label: "More", icon: "more", opens: true, run: (btn) => openPictureMenu(btn, cardId) });
    row.append(duplicate, kit.downloads(download), kit.space(), more, remove);
    const thumb = cardThumb(card);
    const ask = makeAsk({
      targetId: cardId,
      draftKey: cardId,
      placeholder: "Change this…",
      chip: thumb.box,
      send: async (raw, words) => {
        if (!words) return false;
        return sendAfterCard(cardId, words);
      },
    });
    inner.append(row, ask.box);
    ask.grow();
    scheduleKeepAbove();
    return () => {
      thumb.update();
      scheduleKeepAbove();
    };
  }
  // A shape, ink or an area: the rows of its right-click menu, as buttons.
  const rows = cardMenu(card).filter((one) => one && one[0] !== "Ask an agent…");
  for (const [label, run, key, kind] of rows) {
    const btn = kit.button({ label, icon: CARD_ICONS(label), words: true, key, run: () => run() });
    if (kind === "danger") btn.classList.add("is-danger");
    row.append(btn);
  }
  inner.append(row);
  scheduleKeepAbove();
  return () => {};
}

// ----- the bar of a thing in a design -------------------------------------------------------

function openColourPopup(by, field, label) {
  const el = state.edit.selectedEl;
  if (!state.edit.cardId || !el) return;
  if (kit.isOpen(by)) return void kit.closePopup(); // before its rows are taken for a new one
  showStyle(field, (el.styles && el.styles[field.name]) || "");
  const input = field.input;
  const isFill = field === fillField;
  const inside = kit.el("div", { class: "lk-colourin" });
  const cols = kit.el("div", { class: "lk-cols" });
  const swatches = [];

  if (isFill) {
    dom.inspBgNone.disabled = READ_ONLY;
    dom.inspBgNone.classList.add("lk-sw", "lk-sw-none");
    dom.inspBgNone.setAttribute("aria-label", "No fill");
    dom.inspBgNone.setAttribute("title", "No fill");
    dom.inspBgNone.setAttribute("data-tip", "No fill");
    cols.append(dom.inspBgNone);
  }
  for (const hex of coloursInDesign()) {
    const sw = kit.el("button", { type: "button", class: "lk-sw", "aria-label": hex, title: hex, style: `background:${hex}` });
    sw.addEventListener("click", () => {
      if (READ_ONLY) return;
      input.value = hex;
      enterStyle(field, hex, null);
      endStyle();
      if (colourPop) colourPop.sync();
    });
    swatches.push({ node: sw, value: hex });
    cols.append(sw);
  }
  const pickWrap = field.pick.parentElement;
  pickWrap.classList.add("lk-swpick");
  cols.append(pickWrap);

  input.classList.add("lk-cinput");
  input.setAttribute("aria-label", `${label} value`);
  input.setAttribute("placeholder", isFill ? "#2f62ea or none" : "#2f62ea or rgba(…)");
  inside.append(cols, input);

  let made = null;
  const sync = () => {
    const value = input.value;
    const colour = colourOf(value);
    const none = isFill && (!value.trim() || /^(none|transparent)$/i.test(value.trim()) || Boolean(colour && colour[3] === 0));
    for (const one of swatches) {
      const got = colourOf(one.value);
      one.node.setAttribute("aria-pressed", String(Boolean(!none && colour && colour[3] > 0 && got && sameColour(colour, got, 2))));
    }
    if (isFill) dom.inspBgNone.setAttribute("aria-pressed", String(Boolean(none)));
    if (thingUpdate) thingUpdate();
  };

  const onKey = (e) => {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    // The page's own handler has already saved (Enter) or given up (Esc) what was typed, and left the field.
    setTimeout(() => { if (made && kit.isOpen(by)) kit.closePopup(); }, 0);
  };
  const onPick = () => { if (colourPop) colourPop.sync(); };
  for (const one of [input, field.pick]) {
    one.setAttribute("data-own-esc", "");
    one.addEventListener("keydown", onKey);
  }
  field.pick.addEventListener("input", onPick);
  field.pick.addEventListener("change", onPick);

  made = kit.popup(by, inside, {
    label,
    className: "lk-colourpop",
    closed: () => {
      for (const one of [input, field.pick]) one.removeEventListener("keydown", onKey);
      field.pick.removeEventListener("input", onPick);
      field.pick.removeEventListener("change", onPick);
      if (colourPop && colourPop.node === made) colourPop = null;
      // Leaving the pop-up saves what was typed (a typed value is never lost).
      endStyle();
      if (thingUpdate) thingUpdate();
    },
  });
  if (!made) return;
  colourPop = { node: made, field, sync, by };
  sync();
}

function coloursInDesign() {
  const counts = new Map();
  const page = state.edit.inspect;
  for (const one of (page && page.elements) || []) {
    for (const key of ["color", "background-color", "border-color"]) {
      const css = one.styles && one.styles[key];
      if (!css || isRelative(css)) continue;
      const colour = colourOf(css);
      if (!colour || colour[3] === 0) continue;
      const hex = hexOf(colour);
      counts.set(hex, (counts.get(hex) || 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([hex]) => hex);
}

function chooseFont(name, cardId, el, custom) {
  if (READ_ONLY || !cardId || !el) return;
  if (custom) {
    kit.closePopup();
    openModal("text", {
      mode: "font",
      cardId,
      el,
      title: "Add a Google font",
      label: "Name of the font",
      submitLabel: "Use this font",
      placeholder: "Such as Bricolage Grotesque",
      hint: "The name as Google Fonts writes it.",
    });
    return;
  }
  const clean = String(name || "").trim().replace(/\s+/g, " ").replace(/["'\\]/g, "");
  if (!clean) return;
  kit.closePopup();
  if (Array.from(dom.inspFont.options).some((one) => one.value === clean)) dom.inspFont.value = clean;
  setFont(cardId, el, clean);
}

function openFontPopup(by) {
  const cardId = state.edit.cardId;
  const el = state.edit.selectedEl;
  if (!cardId || !el) return;
  const value = (el.styles && el.styles["font-family"]) || "";
  const current = firstFamily(value);
  showFont(value);

  const search = kit.el("input", {
    type: "search",
    class: "lk-fontfind",
    placeholder: "Find a font",
    "aria-label": "Find a font",
    autocomplete: "off",
    spellcheck: "false",
  });
  const list = kit.el("div", { class: "lk-fontlist", role: "listbox", "aria-label": "Fonts" });
  let made = null;

  const choose = (name, custom) => chooseFont(name, cardId, el, custom);

  const item = (name, text, custom) => {
    const row = kit.el(
      "button",
      { type: "button", class: "lk-it", role: "option", "aria-current": !custom && sameFamily(name, current) ? "true" : null },
      !custom && sameFamily(name, current) ? kit.icon("check", 20) : kit.el("span", { class: "lk-fic" }),
      kit.el("span", { class: "lk-n" }, text),
    );
    row.addEventListener("click", () => choose(name, custom));
    return row;
  };

  const draw = () => {
    if (!made || !made.isConnected || made.inert) return;
    const query = search.value.trim();
    const needle = query.toLowerCase();
    list.textContent = "";
    if (dom.inspFont.disabled) list.append(kit.el("div", { class: "lk-loading" }, "Loading fonts…"));

    const board = [];
    const google = [];
    let extra = null;
    for (const group of dom.inspFont.querySelectorAll("optgroup")) {
      const target = group.label === "On this board" ? board : google;
      for (const option of group.children) target.push(option.value);
    }
    for (const option of dom.inspFont.options) {
      if (option.parentElement === dom.inspFont && option.value !== OTHER_FONT) extra = option.value;
    }

    const addGroup = (heading, names) => {
      const hits = names.filter((name) => !needle || name.toLowerCase().includes(needle));
      if (!hits.length) return;
      list.append(kit.el("div", { class: "lk-fhead" }, heading));
      for (const name of hits) list.append(item(name, name, false));
    };
    if (extra && (!needle || extra.toLowerCase().includes(needle))) list.append(item(extra, extra, false));
    addGroup("On this board", board);
    addGroup("Add from Google", google);

    const hitNames = [...board, ...google, ...(extra ? [extra] : [])].filter((name) => !needle || name.toLowerCase().includes(needle));
    if (query && !hitNames.some((name) => sameFamily(name, query))) {
      const clean = query.replace(/\s+/g, " ");
      const row = kit.el(
        "button",
        { type: "button", class: "lk-it lk-use", role: "option" },
        kit.el("span", { class: "lk-fic" }),
        kit.el("span", { class: "lk-n" }, `Use “${clean}”`),
      );
      row.addEventListener("click", () => choose(clean, false));
      list.append(row);
    }
    if (!query) {
      list.append(kit.el("div", { class: "lk-line" }));
      list.append(item(OTHER_FONT, "Another Google font…", true));
    }
    if (made && made.isConnected && !made.inert) kit.placePopup();
  };

  const content = kit.el("div", { class: "lk-fontin" }, search, list);
  made = kit.popup(by, content, { label: "Font", className: "lk-fontpop" });
  if (!made) return;
  draw();
  kit.arrows(list, ".lk-it");
  search.addEventListener("input", draw);
  if (matchMedia("(hover: hover)").matches) search.focus({ preventScroll: true }); // on a phone the keyboard would cover the list
  search.addEventListener("keydown", (e) => {
    const all = list.querySelectorAll(".lk-it");
    if (e.key === "Enter") {
      e.preventDefault();
      const typed = search.value.trim();
      if (!typed) return;
      if (all.length) all[0].click();
      else choose(typed, false);
      return;
    }
    if (e.key === "ArrowDown" && all.length) {
      e.preventDefault();
      all[0].focus();
    } else if (e.key === "ArrowUp" && all.length) {
      e.preventDefault();
      all[all.length - 1].focus();
    }
  });
  loadFonts().then(() => {
    if (!made || !made.isConnected || made.inert) return;
    showFont(value);
    draw();
  }, () => {});
}

function buildThingBar(inner) {
  const cardId = state.edit.cardId;
  const el = state.edit.selectedEl;
  if (!cardId || !el) return () => {};
  const card = getCard(cardId);
  if (!card) return () => {};
  const root = isRootEl(el);
  const hasText = !root && Boolean((el.text && el.text.trim()) || el.editableText);
  const row = kit.row();

  let familySpan = null;
  let colourDot = null;
  let fillSwatch = null;
  let wordChip = null;
  let thumb = null;
  let warnDot = null;
  let moreBtn = null;

  if (hasText) {
    familySpan = kit.el("span", { class: "lk-fontname" }, "");
    const fontBtn = kit.button({
      label: "Font",
      face: kit.el("span", { class: "lk-fontface" }, familySpan, kit.icon("chev", 18)),
      opens: true,
      run: (btn) => openFontPopup(btn),
    });
    fontBtn.classList.add("lk-fontbtn");
    row.append(fontBtn, kit.gap());

    const smaller = kit.button({ label: "Smaller", icon: "minus", run: () => adjustSelectedFontSize(-2) });
    const larger = kit.button({ label: "Larger", icon: "plus", run: () => adjustSelectedFontSize(2) });
    dom.inspFontSize.classList.add("lk-num");
    dom.inspFontSize.setAttribute("aria-label", "Text size");
    row.append(smaller, dom.inspFontSize, larger, kit.gap(), kit.el("span", { class: "lk-break", "aria-hidden": "true" }));

    dom.inspBold.classList.add("lk-b");
    dom.inspItalic.classList.add("lk-b");
    dom.inspBold.setAttribute("data-tip", "Bold");
    dom.inspBold.setAttribute("data-key", "⌘B");
    dom.inspItalic.setAttribute("data-tip", "Italic");
    dom.inspItalic.setAttribute("data-key", "⌘I");
    row.append(dom.inspBold, dom.inspItalic, kit.gap());

    colourDot = kit.el("i", {});
    const colourBtn = kit.button({
      label: "Text colour",
      opens: true,
      face: kit.el("span", { class: "lk-a" }, "A", colourDot),
      run: (btn) => openColourPopup(btn, colourField, "Text colour"),
    });
    row.append(colourBtn);
  }

  fillSwatch = kit.el("span", { class: "lk-fill" });
  const fillBtn = kit.button({
    label: "Fill",
    opens: true,
    face: fillSwatch,
    run: (btn) => openColourPopup(btn, fillField, "Fill"),
  });
  row.append(fillBtn, kit.space());

  warnDot = kit.el("i", { class: "lk-warn-dot" });
  moreBtn = kit.button({
    label: "More",
    opens: true,
    face: kit.el("span", { class: "lk-moreface" }, kit.icon("more", 22), warnDot),
    run: () => {
      moreOpen = !moreOpen;
      dom.inspector.classList.toggle("lk-more-open", moreOpen);
      moreBtn.setAttribute("aria-expanded", String(moreOpen));
      if (moreOpen) {
        if (window.innerWidth <= 720) requestAnimationFrame(() => guarded(pageKeepAboveSheet));
        else requestAnimationFrame(() => guarded(keepAboveBar));
      }
    },
  });
  row.append(moreBtn);

  if (!root) {
    const remove = kit.button({ label: "Delete", icon: "bin", key: "⌫", run: () => deleteSelectedElement() });
    remove.classList.add("is-danger");
    row.append(remove);
  }

  let chip;
  if (hasText) {
    wordChip = kit.el("span", { class: "lk-word" }, "");
    chip = wordChip;
  } else {
    thumb = cardThumb(card);
    chip = thumb.box;
  }
  const ask = makeAsk({
    targetId: cardId,
    draftKey: cardId,
    placeholder: "Change this…",
    chip,
    send: async (raw, words) => {
      if (!words) return false;
      return sendToChosenThing(words);
    },
  });
  // On a phone a design can fill the screen, with no board left to tap: this leads out, and shows the whole design.
  const leave = kit.button({ label: "Back", icon: "leave", run: () => { exitArtboardEdit(); selectOnly(cardId, true); focusCard(cardId); } });
  leave.classList.add("lk-leave");
  const second = row.querySelector(".lk-break");
  if (second) second.after(leave);
  else row.prepend(leave);
  inner.append(row, ask.box);
  ask.grow();

  const update = () => {
    const now = state.edit.selectedEl;
    if (!now) return;
    const styles = now.styles || {};
    if (sizeField && document.activeElement !== sizeField.input) showStyle(sizeField, styles["font-size"] || "");
    if (colourField && document.activeElement !== colourField.input && !(colourPop && colourPop.field === colourField)) showStyle(colourField, styles["color"] || "");
    if (fillField && document.activeElement !== fillField.input && !(colourPop && colourPop.field === fillField)) showStyle(fillField, styles["background-color"] || "");
    showFont(styles["font-family"] || "");

    if (familySpan) {
      const family = firstFamily(styles["font-family"] || "") || "Font";
      if (familySpan.textContent !== family) familySpan.textContent = family;
    }
    if (colourDot) {
      const pending = colourField && colourField.input ? colourOf(colourField.input.value) : null;
      const colour = pending || colourOf(styles["color"] || "");
      colourDot.style.background = colour && colour[3] > 0 ? `rgba(${colour[0]}, ${colour[1]}, ${colour[2]}, ${colour[3]})` : "";
    }
    if (fillSwatch) {
      const pending = fillField && fillField.input ? colourOf(fillField.input.value) : null;
      const colour = pending || colourOf(styles["background-color"] || "");
      const none = !colour || colour[3] === 0;
      fillSwatch.classList.toggle("is-none", none);
      fillSwatch.style.background = none ? "" : `rgba(${colour[0]}, ${colour[1]}, ${colour[2]}, ${colour[3]})`;
    }
    if (wordChip) {
      const label = String(now.text || "").trim().slice(0, 40) || formatElShort(now);
      if (wordChip.textContent !== label) wordChip.textContent = label;
    }
    if (thumb) thumb.update();
    if (warnDot) warnDot.classList.toggle("is-on", hasWarnings());
    if (moreBtn) moreBtn.setAttribute("aria-expanded", String(moreOpen));
    scheduleKeepAbove();
  };
  thingUpdate = update;
  update();
  return update;
}

// ----- the bar of a new design --------------------------------------------------------------

function openSizeMenu(btn) {
  const sizes = Array.from(dom.inputSlideViewport.options).map((option) => ({ value: option.value, label: option.textContent.trim() }));
  const rows = sizes.map((one) => [
    one.label,
    () => {
      if (!fresh) return;
      fresh.viewport = one.value;
      kit.showBar();
    },
    null,
    null,
    fresh && fresh.viewport === one.value ? "now" : null,
  ]);
  kit.menu(btn, rows, { label: "Size" });
}

function openFreshMore(btn) {
  if (!fresh) return;
  const title = kit.el("input", { class: "lk-inp", type: "text", maxlength: "80", placeholder: "Untitled", autocomplete: "off" });
  const file = kit.el("input", { class: "lk-inp", type: "text", maxlength: "120", placeholder: "Auto-numbered (e.g. slide-04.html)", spellcheck: "false", autocomplete: "off" });
  title.value = fresh.title || "";
  file.value = fresh.path || "";
  title.addEventListener("input", () => { if (fresh) fresh.title = title.value; });
  file.addEventListener("input", () => { if (fresh) fresh.path = file.value; });
  const content = kit.el(
    "div",
    { class: "lk-newmore" },
    kit.el("label", { class: "lk-field" }, kit.el("span", { class: "lk-flabel" }, "Name"), title),
    kit.el("label", { class: "lk-field" }, kit.el("span", { class: "lk-flabel" }, "File name"), file),
  );
  kit.popup(btn, content, { label: "More", className: "lk-newmorepop" });
}

async function sendCreatedRequest(createdId, words) {
  try {
    await addRequest({ kind: "note", text: withMention(words), after: createdId });
    kit.say(agentsHere() ? "Sent to the agents" : "No agent is here yet");
  } catch (err) {
    putBack(createdId, words);
    kit.say((err && err.message) || "Could not send the request", { error: true });
  }
}

async function createFresh(raw, words) {
  if (creatingFresh || !fresh) return false;
  creatingFresh = true;
  const stateFresh = fresh;
  const parts = String(stateFresh.viewport || defaultViewport()).split(",").map((n) => parseInt(n, 10));
  const viewport = parts.length === 2 && parts[0] > 0 && parts[1] > 0 ? parts : [1920, 1080];
  const body = { viewport };
  const title = (stateFresh.title || "").trim();
  const rawPath = (stateFresh.path || "").trim();
  if (title) body.title = title;
  if (rawPath) body.path = /\.html?$/i.test(rawPath) ? rawPath : `${rawPath}.html`;
  try {
    const res = await apiPost("artboard.create", body);
    const createdId = (res.card && res.card.id) || res.id || null;
    const sent = words.trim();
    if (fresh === stateFresh) fresh = null; // else the next one is being written already
    creatingFresh = false;
    if (createdId) {
      // The server has the design, so the request does not wait until this page has it too.
      if (sent) sendCreatedRequest(createdId, sent);
      let tries = 0;
      const whenHere = () => {
        if (!getCard(createdId)) {
          if (++tries % 25 === 0) loadBoard().catch(() => {}); // the live connection is away: ask
          if (tries < 400) setTimeout(whenHere, 80);
          return;
        }
        if (!fresh) {
          selectOnly(createdId, true);
          focusCard(createdId);
          kit.showBar();
        }
        const undo = kit.did({ added: [createdId] });
        if (!sent) kit.say("New design made", { undo });
      };
      whenHere();
    }
    return true;
  } catch (err) {
    creatingFresh = false;
    throw err;
  }
}

function buildFreshBar(inner) {
  thingUpdate = null;
  if (!fresh) return () => {};
  const row = kit.row();
  const sizeBtn = kit.button({ label: sizeText(fresh.viewport), words: true, opens: true, run: (btn) => openSizeMenu(btn) });
  sizeBtn.setAttribute("data-tip", "Size");
  const moreBtn = kit.button({ label: "More", icon: "more", opens: true, run: (btn) => openFreshMore(btn) });
  const filesBtn = kit.button({
    label: "Add files",
    icon: "file",
    run: () => {
      fresh = null;
      kit.showBar();
      pickFiles(screenToWorld(window.innerWidth / 2, window.innerHeight / 2));
    },
  });
  row.append(sizeBtn, kit.gap(), filesBtn, moreBtn);
  const chip = kit.el("span", { class: "lk-th lk-th-new", "aria-hidden": "true" });
  const ask = makeAsk({
    targetId: " new",
    draftKey: " new",
    placeholder: "A poster for…",
    chip,
    canSendEmpty: true,
    send: async (raw, words) => createFresh(raw, words),
  });
  inner.append(row, ask.box);
  ask.grow();
  scheduleKeepAbove();
  return () => {
    if (!fresh) return;
    if (sizeBtn.querySelector("span") && sizeBtn.querySelector("span").textContent !== sizeText(fresh.viewport)) {
      setButtonWords(sizeBtn, sizeText(fresh.viewport), false);
    }
  };
}

function openFreshBar() {
  if (READ_ONLY) return;
  if (!fresh) fresh = { viewport: defaultViewport(), title: "", path: "" };
  if (state.edit.cardId) exitArtboardEdit();
  if (state.selectedIds.size > 0) selectOnly(null, true);
  kit.showBar();
  requestAnimationFrame(() => {
    const box = kit.bar.querySelector(".lk-ask textarea");
    if (!box) return;
    box.focus({ preventScroll: true });
    const at = box.value.length;
    try { box.setSelectionRange(at, at); } catch (_) {}
  });
}
kit.newDesign = openFreshBar;

// ----- the request labels on designs --------------------------------------------------------

/*
 * Which requests are open, from the board's data: a note (or idea) card whose text holds a mention (@agent or @Name, the same
 * pattern renderMentionText tags) and whose `answered` is empty. `picked` (a name) means an agent has it already; see how
 * updateCardContent draws `picked · name` or `done · name`. A request sits on the design named by its `pin.artboardId`, else on
 * the card at the other end of the board edge that card.add {after} made (edge.to is the note). A note after no design has no label.
 */
const saidLayer = kit.el("div", { id: "lk-said-layer" });
dom.app.append(saidLayer);
const saidNodes = new Map(); // note id -> { node, span, btn }

function isRequestCard(card) {
  if (!card || (card.kind !== "note" && card.kind !== "idea")) return false;
  if (Array.isArray(card.answered) ? card.answered.length > 0 : Boolean(card.answered)) return false;
  return Boolean(card.picked) || tagsIn(card.text).length > 0;
}

function designFor(note) {
  if (note.pin && note.pin.artboardId) {
    const card = getCard(note.pin.artboardId);
    if (card && (card.kind === "artboard" || card.kind === "image")) return card;
  }
  for (const edge of state.edges || []) {
    if (edge.to !== note.id) continue;
    const from = getCard(edge.from);
    if (from && (from.kind === "artboard" || from.kind === "image")) return from;
  }
  return null;
}

function labelTextFor(note) {
  if (!note.picked && !agentsHere()) return "Waiting for an agent";
  return requestWords(note) || "Request";
}

function ensureSaidNode(note) {
  let item = saidNodes.get(note.id);
  if (item) return item;
  const span = kit.el("span", { class: "lk-said-t" });
  const btn = kit.el("button", { type: "button", class: "lk-said-x", "aria-label": "Take back", title: "Take back", "data-tip": "Take back" }, kit.icon("x", 18));
  btn.addEventListener("pointerdown", (e) => e.stopPropagation());
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    takeBack(note.id);
  });
  const node = kit.el("div", { class: "lk-said" }, span, btn);
  saidLayer.append(node);
  item = { node, span, btn };
  saidNodes.set(note.id, item);
  return item;
}

/**
 * A request asked in the box is its label and nothing else: its paper, which the agents read, stays out of sight until it is
 * answered. The arrow from its design tells it from a note that a person wrote, which is a paper wherever it lies.
 */
function isLabel(card) {
  if (!isRequestCard(card)) return false;
  return state.edges.some((edge) => edge.to === card.id && ["artboard", "image"].includes(getCard(edge.from)?.kind));
}
/** The open requests about these cards. They go with them, or an agent would still take them up. */
kit.requestsOf = (ids) => state.cards.filter((card) => isLabel(card) && ids.includes(designFor(card)?.id)).map((card) => card.id);
kit.isLabel = isLabel;
const pageRenderEdges = renderEdges;
renderEdges = function () {
  const all = state.edges, away = new Set(state.cards.filter(isLabel).map((card) => card.id));
  if (!away.size) return pageRenderEdges();
  state.edges = all.filter((edge) => !away.has(edge.from) && !away.has(edge.to));
  try {
    pageRenderEdges();
  } finally {
    state.edges = all;
  }
};

// An answer often lands where nobody looks: a message says it, and a click on it goes there.
const waiting = new Set();
function sayAnswers() {
  for (const card of state.cards) {
    if (isRequestCard(card)) waiting.add(card.id);
    else if (waiting.delete(card.id) && (card.answered || []).length) {
      const answer = state.edges.filter((edge) => edge.from === card.id).map((edge) => getCard(edge.to)).filter((one) => one && one.kind === "note").pop();
      const who = (answer && answer.createdBy) || card.picked || card.answered[0], words = String((answer && answer.text) || "Done").replace(/\s+/g, " ").trim();
      kit.say(words.length > 90 ? `${words.slice(0, 88)}…` : words, { agent: who, color: agentColorOf(who), cardId: answer ? answer.id : card.id });
    }
  }
}

// The browser may not have the design's font. Then the words are written in a plain one, and not in the browser's Times.
const pageEditText = editTextInPlace;
editTextInPlace = async function () {
  await pageEditText();
  const area = state.inlineText && state.inlineText.area;
  if (area && !/serif|monospace|cursive|system-ui/i.test(area.style.fontFamily)) area.style.fontFamily += `, ${getComputedStyle(document.body).fontFamily}`;
};

const pageSelectAll = selectAllCards;
selectAllCards = function () {
  const all = state.cards;
  state.cards = all.filter((card) => !isLabel(card)); // what is out of sight is not chosen
  try {
    pageSelectAll();
  } finally {
    state.cards = all;
  }
};

function refreshSaid() {
  sayAnswers();
  const open = [];
  for (const card of state.cards) {
    const label = isLabel(card), node = state.cardDom.get(card.id);
    if (label && !hiddenLabels.has(card.id)) open.push(card);
    if (node && label !== node.hasAttribute("data-as-label")) node.toggleAttribute("data-as-label", label);
  }
  const keep = new Set(open.map((card) => card.id));
  for (const [id, item] of saidNodes) {
    if (!keep.has(id)) {
      item.node.remove();
      saidNodes.delete(id);
    }
  }
  const byDesign = new Map();
  for (const note of open) {
    const design = designFor(note);
    const list = byDesign.get(design.id) || [];
    list.push(note);
    byDesign.set(design.id, list);
  }
  for (const [designId, notes] of byDesign) {
    notes.sort((a, b) => String(a.code || "").localeCompare(String(b.code || "")) || (a.id < b.id ? -1 : 1));
    notes.forEach((note, i) => {
      const item = ensureSaidNode(note);
      item.node.dataset.cardId = note.id;
      item.node.dataset.designId = designId;
      item.node.dataset.stack = String(i);
      const text = labelTextFor(note);
      if (item.span.textContent !== text) item.span.textContent = text;
      item.node.title = note.picked ? String(note.text || "") : text;
    });
  }
  positionSaid();
}

function positionSaid() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  for (const item of saidNodes.values()) {
    const note = getCard(item.node.dataset.cardId);
    const design = getCard(item.node.dataset.designId);
    if (!note || !design || !isLabel(note) || hiddenLabels.has(note.id)) {
      item.node.hidden = true;
      continue;
    }
    const r = onScreen(design);
    if (r.right <= 0 || r.left >= width || r.bottom <= 0 || r.top >= height) {
      item.node.hidden = true;
      continue;
    }
    item.node.hidden = false;
    const stack = Number(item.node.dataset.stack) || 0;
    item.node.style.left = `${Math.round(r.left - 5)}px`;
    item.node.style.top = `${Math.round(r.bottom - 22 - stack * 50)}px`;
  }
}

function updateSaidText() {
  for (const item of saidNodes.values()) {
    const note = getCard(item.node.dataset.cardId);
    if (!note) continue;
    const text = labelTextFor(note);
    if (item.span.textContent !== text) item.span.textContent = text;
    item.node.title = note.picked ? String(note.text || "") : text;
  }
}

async function takeBack(noteId) {
  const card = getCard(noteId);
  if (!card) return;
  if (card.picked) {
    if (!armedPicked.has(noteId)) {
      armedPicked.add(noteId);
      kit.say(`${typeof card.picked === "string" ? card.picked : "The agent"} has already started and may still finish.`);
      return;
    }
    // A picked request cannot be stopped: a second press removes only its label (A6, nothing pretends to stop an agent).
    armedPicked.delete(noteId);
    hiddenLabels.add(noteId);
    refreshSaid();
    renderEdges();
    return;
  }
  if (takingBack.has(noteId)) return;
  takingBack.add(noteId);
  try {
    const res = await apiPost("card.delete", { ids: [card.id] });
    const goneIds = new Set(Array.isArray(res.ids) && res.ids.length ? res.ids : [card.id]);
    const goneCards = Array.isArray(res.cards) && res.cards.length ? res.cards : [card];
    const goneEdges = Array.isArray(res.edges) ? res.edges : [];
    state.cards = state.cards.filter((one) => !goneIds.has(one.id));
    state.edges = state.edges.filter((edge) => !goneIds.has(edge.from) && !goneIds.has(edge.to));
    if (state.selectedIds.has(card.id)) {
      state.selectedIds.delete(card.id);
      updateCardsSelectionAndModeClasses();
      syncSelectionToServer();
    }
    const undo = kit.did({ cards: goneCards, edges: goneEdges });
    renderBoard();
    refreshSaid();
    kit.say("Taken back", { undo });
  } catch (err) {
    kit.say((err && err.message) || "Could not take it back", { error: true });
  } finally {
    takingBack.delete(noteId);
  }
}

// ----- keep what is chosen above the bar (B7) -----------------------------------------------

let aboveTimer = 0;
let aboveFor = ""; // what it was done for: an agent's edit, or a person who moved the board since, must not move the view
function scheduleKeepAbove(ms = 80) {
  clearTimeout(aboveTimer);
  aboveTimer = setTimeout(() => {
    aboveTimer = 0;
    guarded(keepAboveBar);
  }, ms);
}

function keepAboveBar() {
  if (READ_ONLY || state.modal || state.gesture) return;
  let box = null;
  if (state.edit.cardId) {
    const card = getCard(state.edit.cardId);
    if (!card) return;
    if (state.edit.selectedEl && state.edit.selectedEl.rect) {
      const vp = (state.edit.inspect && state.edit.inspect.viewport) || card.viewport;
      const world = artboardRectToWorldBox(card, vp, state.edit.selectedEl.rect);
      const { x, y, z } = state.camera;
      box = { left: world.x * z + x, top: world.y * z + y, right: (world.x + world.w) * z + x, bottom: (world.y + world.h) * z + y };
    } else {
      box = onScreen(card);
    }
  } else if (state.selectedIds.size === 1) {
    const card = getCard([...state.selectedIds][0]);
    if (!card) return;
    box = onScreen(card);
  }
  if (!box) {
    aboveFor = "";
    return;
  }
  const chosen = `${state.edit.cardId || [...state.selectedIds][0]} ${(state.edit.selectedEl && state.edit.selectedEl.selector) || ""} ${Math.round(kit.bar.offsetHeight / 8)}`;
  if (chosen === aboveFor) return;
  aboveFor = chosen;
  if (box.top > window.innerHeight || box.bottom < 0) return; // moved away from it on purpose
  const floor = (kit.bar && kit.bar.isConnected ? kit.barTop() : window.innerHeight - 88) - 20;
  const topSafe = window.innerWidth <= 640 ? 84 : 96;
  if (box.bottom <= floor + 1) return;
  const dy = Math.max(floor - box.bottom, topSafe - box.top);
  if (dy >= -2) return;
  const target = { x: state.camera.x, y: state.camera.y + dy, z: state.camera.z };
  if (kit.calm()) {
    state.fitted = null;
    state.camera = target;
    applyCamera();
  } else {
    animateCameraTo(target, 200);
  }
}

// ----- the page's own clicks and keys, replaced only where B6 and A1 ask for it ---------------

const pageTapElement = tapElement;
const pageHandleCardTap = handleCardTapOrDoubleTap;
const pageKeepAboveSheet = keepAboveSheet;

function enterAtPoint(cardId, clientX, clientY, now, write) {
  const card = getCard(cardId);
  if (!card || card.kind !== "artboard") return;
  const at = screenToWorld(clientX, clientY);
  if (state.edit.cardId === cardId) {
    const hit = state.edit.inspect && hitTestActiveArtboard(at);
    if (write) writeClicks.add(now);
    if (hit) tapElement(hit, clientX, clientY, now);
    else if (!state.edit.inspect) state.edit.early.push({ at, x: clientX, y: clientY, time: now });
    return;
  }
  if (state.edit.cardId) exitArtboardEdit();
  enterArtboardEdit(cardId);
  if (state.edit.cardId !== cardId) return;
  // The server has not said what is where yet: the click waits in state.edit.early and is applied when inspect answers.
  if (write) writeClicks.add(now);
  state.edit.early.push({ at, x: clientX, y: clientY, time: now });
}

tapElement = function (hit, x, y, now) {
  if (!hit) return;
  const wantWrite = writeClicks.delete(now);
  const chosen = state.edit.selectedEl;
  const same = Boolean(chosen && chosen.selector === hit.selector);
  if ((wantWrite || same) && hit.editableText) {
    if (!same) selectEl(hit);
    state.lastTap = { time: 0, x: 0, y: 0, cardId: null };
    editTextInPlace();
    return;
  }
  pageTapElement(hit, x, y, now);
};

handleCardTapOrDoubleTap = function (cardId, clientX, clientY, now) {
  const card = getCard(cardId);
  if (!card || kit.onName) return; // its name is for choosing and naming; it never opens the design
  if (card.kind !== "artboard") return pageHandleCardTap(cardId, clientX, clientY, now);
  const prev = state.lastTap;
  const isDouble = prev.cardId === cardId && now - prev.time < 340 && Math.hypot(clientX - prev.x, clientY - prev.y) < 28;
  if (isDouble) {
    state.lastTap = { time: 0, x: 0, y: 0, cardId: null };
    enterAtPoint(card.id, clientX, clientY, now, true);
    return;
  }
  state.lastTap = { time: now, x: clientX, y: clientY, cardId };
  // A second single click on the design that was chosen already enters it and chooses the thing under the pointer.
  if (press && press.cardId === card.id && press.chosenBefore && press.only && !press.shift) {
    enterAtPoint(card.id, clientX, clientY, now, false);
  }
};

askAboutSelected = function () {
  const box = kit.bar && kit.bar.isConnected ? kit.bar.querySelector(".lk-ask textarea") : null;
  if (!box) return false;
  kit.closePopup();
  box.focus({ preventScroll: true });
  const at = box.value.length;
  try { box.setSelectionRange(at, at); } catch (_) {}
  return true;
};

// On a phone, the side panel pushes the chosen thing up only while the panel is open; otherwise the bar does.
keepAboveSheet = function () {
  if (moreOpen && window.innerWidth <= 720) return pageKeepAboveSheet();
  keepAboveBar();
};

// ----- wiring --------------------------------------------------------------------------------

window.addEventListener("pointerdown", (e) => {
  press = null;
  if (e.button !== 0 || !e.isPrimary) return;
  const cardEl = e.target && e.target.closest ? e.target.closest(".card") : null;
  if (cardEl && dom.viewport.contains(cardEl)) {
    const id = cardEl.dataset.cardId;
    press = {
      cardId: id,
      chosenBefore: state.selectedIds.size === 1 && state.selectedIds.has(id) && !state.edit.cardId,
      only: state.selectedIds.size === 1,
      shift: e.shiftKey,
    };
  }
  // A click on the board leaves the new-design bar.
  if (fresh && dom.viewport && dom.viewport.contains(e.target)) {
    fresh = null;
    kit.showBar();
  }
}, true);

window.addEventListener("keydown", (e) => {
  if (e.isComposing || e.defaultPrevented) return;
  if (state.modal || isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
  if (!dom.authScreen.classList.contains("is-hidden")) return;
  const mod = e.metaKey || e.ctrlKey;
  if (e.key === "Escape" && fresh && !kit.isOpen()) {
    e.preventDefault();
    fresh = null;
    kit.showBar();
    return;
  }
  if (!mod && !e.altKey && !e.shiftKey && matchesShortcutKey(e, "d", "KeyD")) {
    e.preventDefault();
    if (!e.repeat) openFreshBar();
    return;
  }
  if (mod && !e.shiftKey && !e.altKey && matchesShortcutKey(e, "d", "KeyD")) {
    if (state.selectedIds.size !== 1) return;
    const card = getCard([...state.selectedIds][0]);
    if (!card || (card.kind !== "artboard" && card.kind !== "image")) return;
    e.preventDefault();
    if (state.edit.cardId) exitArtboardEdit({ silent: true });
    duplicateCard(card);
  }
});

// Nothing about a board, picture, agent or camera change may wipe a field being typed in (R4).
onNews((what) => {
  if (what.has("edit")) {
    if (!state.edit.cardId || !state.edit.selectedEl) {
      if (moreOpen) {
        moreOpen = false;
        dom.inspector.classList.remove("lk-more-open");
      }
    }
    if (!state.edit.cardId) writeClicks.clear();
    if (colourPop) colourPop.sync();
  }
  if (what.has("selection") && fresh && (state.selectedIds.size > 0 || state.edit.cardId)) {
    fresh = null;
    kit.showBar();
  }
  if (what.has("tool") && fresh) {
    fresh = null;
    kit.showBar();
  }
  if (what.has("camera")) positionSaid();
  if (what.has("board")) refreshSaid();
  if (what.has("agents")) updateSaidText();
  if (what.has("selection") || what.has("edit") || what.has("board") || what.has("tool")) scheduleKeepAbove();
});

// The bar changes height when it grows or its kind changes: tell the page and keep the choice above it.
const barWatcher = new ResizeObserver(() => {
  if (!kit.bar || !kit.bar.isConnected) return;
  const height = kit.bar.offsetHeight;
  if (!height) return;
  document.documentElement.style.setProperty("--lk-bar", `${height}px`);
  kit.makeRoom();
  scheduleKeepAbove(140);
});
barWatcher.observe(kit.bar);

// ----- the bars, in their places ------------------------------------------------------------

kit.addBar({
  name: "new-design",
  rank: 60,
  wide: true,
  when: () => (fresh ? "new" : null),
  build: (inner) => buildFreshBar(inner),
});

kit.addBar({
  name: "thing",
  rank: 40,
  wide: true,
  when: () => {
    if (!state.edit.cardId || !state.edit.inspect || !state.edit.selectedEl) return null;
    return `${state.edit.cardId}::${state.edit.selectedEl.selector}`;
  },
  build: (inner) => buildThingBar(inner),
});

kit.addBar({
  name: "design",
  rank: 30,
  wide: true,
  when: () => {
    if (state.edit.cardId) return state.edit.selectedEl && state.edit.inspect ? null : state.edit.cardId;
    if (state.selectedIds.size !== 1) return null;
    const id = [...state.selectedIds][0];
    const card = getCard(id);
    return card && card.kind === "artboard" ? id : null;
  },
  build: (inner) => buildDesignBar(state.edit.cardId || [...state.selectedIds][0], inner),
});

kit.addBar({
  name: "card",
  rank: 30,
  wide: true,
  when: () => {
    if (state.edit.cardId || state.selectedIds.size !== 1) return null;
    const card = getCard([...state.selectedIds][0]);
    if (!card || card.kind === "artboard" || card.kind === "note" || card.kind === "idea") return null;
    return card.id;
  },
  build: (inner) => buildCardBar([...state.selectedIds][0], inner),
});

// The page's own panel is closed until More opens it, and its controls that moved are not shown twice.
dom.inspector.classList.remove("lk-more-open");
for (const field of [sizeField, colourField, fillField]) {
  const row = field && field.input && field.input.closest ? field.input.closest(".style-row") : null;
  if (row) row.classList.add("lk-moved");
}
if (dom.inspFont && dom.inspFont.closest) dom.inspFont.closest(".style-row")?.classList.add("lk-moved");
dom.inspFontSize.classList.add("lk-num");
dom.inspFontSize.setAttribute("aria-label", "Text size");
// The page's own font select stays in the page, out of sight: the font pop-up shows its searchable face (R3).
const fontSelectBox = kit.el("span", { class: "lk-fontsel", "aria-hidden": "true" }, dom.inspFont);
dom.inspFont.setAttribute("tabindex", "-1");
dom.app.append(fontSelectBox);
dom.inspBgNone.classList.add("lk-sw", "lk-sw-none");
dom.inspBgNone.setAttribute("aria-label", "No fill");
dom.inspBgNone.setAttribute("title", "No fill");
dom.inspBgNone.addEventListener("click", () => {
  if (READ_ONLY) return;
  if (fillField && fillField.input && document.activeElement !== fillField.input) fillField.input.value = "none";
  if (colourPop) colourPop.sync();
});
if (fresh) kit.showBar();

// ----- words in a design that could not be saved --------------------------------------------

// Tried again until the server has them. When the design changed meanwhile, or the server says no, they become a note beside it.
const unsavedText = new Map(); // cardId and selector -> { cardId, el, text, revision }
const pagePatchElement = patchElement;
patchElement = async function (cardId, el, fields, ...more) {
  if (!fields || fields.text === undefined) return pagePatchElement(cardId, el, fields, ...more);
  const key = `${cardId} ${el.selector}`, one = { cardId, el, text: fields.text, revision: getCard(cardId)?.revision };
  unsavedText.set(key, one);
  const out = await pagePatchElement(cardId, el, fields, ...more);
  if (unsavedText.get(key) !== one) return out;
  if (out) unsavedText.delete(key);
  else {
    kit.say("These words are not saved yet. They are tried again.", { error: true });
    setTimeout(saveTextAgain, 5000);
  }
  return out;
};
let savingText = false;
async function saveTextAgain() {
  if (savingText || !unsavedText.size) return;
  savingText = true;
  for (const [key, one] of Array.from(unsavedText)) {
    await queueEdit(async () => {
      if (unsavedText.get(key) !== one) return;
      try {
        const body = { cardId: one.cardId, selector: one.el.selector, text: one.text };
        if (one.revision) body.revision = one.revision;
        const out = await apiPost("artboard.patch", body);
        unsavedText.delete(key);
        showRevision(one.cardId, out.revision);
        if (state.edit.cardId === one.cardId) await refreshActiveInspect(state.edit.selectedEl ? state.edit.selectedEl.selector : null);
        kit.say("The words are saved now");
      } catch (err) {
        if (!(err instanceof ApiError) || err.status >= 500 || err.status === 429) return;
        unsavedText.delete(key);
        const card = getCard(one.cardId);
        kit.keepWords(one.text, card);
        kit.say("The design changed meanwhile, so your words are in a note", { error: true });
      }
    });
  }
  savingText = false;
  if (unsavedText.size) setTimeout(saveTextAgain, 8000);
}
window.addEventListener("online", () => saveTextAgain());
kit.textLeft = () => unsavedText.size;

// Leaving while an edit is on its way, or being typed, should be a choice.
let queue = state.editQueue, busy = null;
Object.defineProperty(state, "editQueue", {
  get: () => queue,
  set(next) {
    queue = busy = next;
    next.finally(() => busy === next && (busy = null));
  },
});
window.addEventListener("beforeunload", (e) => {
  const typing = state.inlineText && state.inlineText.area.value !== state.inlineText.was;
  if (!busy && !typing && !unsavedText.size) return;
  e.preventDefault();
  e.returnValue = "";
});

// ----- the outline under the pointer ---------------------------------------------------------
// It shows what a click would choose. A background as large as the design needs none: the design has its own. None either under an open menu, or when the pointer has left.
const drawOutlines = renderEditOverlay;
renderEditOverlay = () => {
  const under = state.edit.hoverEl, [w, h] = state.edit.inspect?.viewport || getCard(state.edit.cardId)?.viewport || [1920, 1080];
  const whole = under?.rect && under.rect.w * under.rect.h >= 0.9 * w * h;
  if (whole) state.edit.hoverEl = null;
  try {
    drawOutlines();
  } finally {
    state.edit.hoverEl = under;
  }
};
// Only hidden, not drawn again: a click that closes the menu may be on a pinned note.
onNews((what) => what.has("popup") && dom.layerEdit.classList.toggle("is-under-menu", kit.isOpen()));
document.addEventListener("pointerover", (e) => {
  if (!state.edit.hoverEl || dom.viewport.contains(e.target)) return;
  state.pendingHoverPoint = null;
  state.edit.hoverEl = null;
  renderEditOverlay();
});

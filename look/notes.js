// Notes are paper that is written on where it lies, and stick to designs.
//
// For the server a note whose text holds "@agent" (an @ and a letter right after it) and one more word is a request from the moment it is saved.
// So the words that are not sent yet are saved with an invisible character after the @, which the server does not take for a tag: they are on the
// board, for every device and after a crash, and no agent is told. Send saves the plain text. While somebody types, the words are only in this
// page and in localStorage, so that a closed tab loses nothing either.
const HOLD = "\u2060";
const PAPERS = [["yellow", "Yellow"], ["red", "Coral"], ["green", "Mint"], ["ink", "White"]];
const TAG = /(^|[^\w.+-])@([A-Za-z][A-Za-z0-9_-]{0,23})/g; // what is shown as a tag; the server also takes one in the middle of a word
const isNote = (card) => Boolean(card) && (card.kind === "note" || card.kind === "idea");
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

const plain = (text) => String(text || "").split(`@${HOLD}`).join("@");
const tagsOf = (text) => Array.from(plain(text).matchAll(TAG), (m) => m[2]);
const isHeld = (text) => String(text || "").includes(`@${HOLD}`);
const isAsking = (text) => tagsOf(text).length > 0 && plain(text).replace(/@[A-Za-z][A-Za-z0-9_-]{0,23}/g, "").trim() !== "";
/** An address like me@agent.com is only touched when an agent has that name: the character would be in the way of whoever copies it. */
function held(text) {
  const agents = ["agent", ...state.agents.map((one) => one.name)];
  return plain(text).replace(/@([A-Za-z][A-Za-z0-9_-]{0,23})/g, (all, name, at, whole) =>
    !/[\w.+-]/.test(whole[at - 1] || " ") || agents.some((one) => sameName(one, name)) ? `@${HOLD}${name}` : all);
}
const isSent = (text) => isAsking(text) && !isHeld(text);
const isOpen = (card) => Boolean(card.picked) && !(card.answered || []).length; // an agent works on it

// ----- what this page knows better than the server --------------------------------------------

const words = new Map(); // id -> { text, was }: typed here, and not on their way to the server. `was`: the server's text when it began
const edits = new Map(); // id -> { set, clear, was, failed, doneAt }: on their way
const unborn = new Map(); // id -> the card of a new note that the server does not have yet
const tall = new Map(); // id -> how high the paper really is. Only saved when the person changes the note.
const turns = new Map(); // id -> the save before: one after the other
let writing = null; // { id, body, was }
let paper = "yellow";

// Each page keeps what is not saved under its own name, and holds a lock as long as it lives: another tab must not take it for left over.
const TAB = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16)).join("");
const lockOf = (tab) => `lk-notes-${tab}`;
if (!READ_ONLY && navigator.locks) navigator.locks.request(lockOf(TAB), () => new Promise(() => {}));
const placeOf = (project) => `lk-note/${state.board || ""}/${project}/`;

function keep(id, project = state.project) {
  const edit = edits.get(id), typed = words.get(id), key = placeOf(project) + id;
  try {
    if ((!edit || edit.doneAt) && !typed) return localStorage.removeItem(key);
    const kept = { tab: TAB, card: unborn.get(id), typed, edit: edit && !edit.doneAt ? { set: edit.set, clear: edit.clear, was: edit.was } : undefined };
    localStorage.setItem(key, JSON.stringify(kept));
  } catch (_) {
    // storage unavailable: the words still live in this tab
  }
}

/** Lays all that over the cards that just came from the server. */
function overlay(cards) {
  const byId = new Map(cards.map((card) => [card.id, card]));
  for (const [id, edit] of Array.from(edits)) {
    const card = byId.get(id);
    if (edit.project !== state.project) continue;
    // Saved: this lies over the card until a board comes that has it, as an older one may still be on its way. See also `confirm`.
    if (edit.doneAt && card && edit.set.text !== undefined && card.text === edit.set.text) edits.delete(id);
    else if (edit.doneAt && card) edit.theirs = { ...card };
  }
  for (const [id, card] of unborn) if (!byId.has(id) && card.project === state.project) add(card.card);
  function add(card) {
    byId.set(card.id, { ...card });
    cards.push(byId.get(card.id));
  }
  // Deleted by somebody while words for it are only here: it becomes a new note with them.
  for (const id of new Set([...words.keys(), ...edits.keys()])) {
    const last = seen.get(id), edit = edits.get(id);
    if (byId.has(id) || state.deletingIds.has(id) || !last || last.project !== state.project || (!words.has(id) && (!edit || edit.doneAt || edit.set.text === undefined))) continue;
    unborn.set(id, { project: state.project, card: bare(last.card) });
    add(unborn.get(id).card);
  }
  for (const card of cards) {
    if (!isNote(card)) continue;
    if (card.pin) card.pin = tidy(card.pin);
    const edit = edits.get(card.id), typed = words.get(card.id);
    if (typed && !edit) typed.now = card.text; // what the server has while these are being written
    if (typed && writing?.id !== card.id && edit === undefined && (card.answered || []).length && !unborn.has(card.id)) {
      // The agent is done, so the words that waited for it can be saved now.
      queueMicrotask(() => words.get(card.id) === typed && settle(card.id, typed.text, false));
    }
    if (edit) {
      Object.assign(card, edit.set);
      for (const name of edit.clear) delete card[name];
    }
    if (typed) card.text = held(typed.text);
    if (tall.has(card.id)) card.h = tall.get(card.id);
    if (typed || edit) seen.set(card.id, { project: state.project, card: { ...card } });
  }
}
const seen = new Map(); // id -> how a note with words of this page last looked
const bare = ({ picked, answered, ...card }) => card;

/** Always in the same order, so that undo can compare a pin with the one it knows. */
const tidy = ({ artboardId, file, selector, tag, line, byteSpan: { start, end }, textSpan, rect: { x, y, w, h } }) =>
  ({ artboardId, file, selector, tag, line, byteSpan: { start, end }, ...(textSpan && { textSpan: { start: textSpan.start, end: textSpan.end } }), rect: { x, y, w, h } });

const applyBefore = applyUnsavedTo;
applyUnsavedTo = (cards) => {
  applyBefore(cards);
  overlay(cards);
};

// ----- saving ---------------------------------------------------------------------------------

/** Changes a note on the server: `set` has the new values, `clear` the names of what goes. */
function change(id, set, clear = [], was) {
  const old = edits.get(id), on = old && !old.doneAt ? old : { set: {}, clear: [] };
  const edit = { project: state.project, set: { ...on.set, ...set }, clear: [...new Set([...on.clear, ...clear])].filter((name) => !(name in set)), was: was ?? on.was };
  for (const name of clear) delete edit.set[name];
  edits.set(id, edit);
  const card = getCard(id);
  if (card) {
    Object.assign(card, edit.set);
    for (const name of edit.clear) delete card[name];
    seen.set(id, { project: state.project, card: { ...card } });
  }
  return save(id, edit);
}

function save(id, edit) {
  keep(id, edit.project);
  const turn = (turns.get(id) || Promise.resolve()).then(() => saveNow(id, edit)).then(() => turns.get(id) === turn && turns.delete(id));
  turns.set(id, turn);
  return turn;
}

async function saveNow(id, edit) {
  const post = (op, body) => postBefore(op, body, edit.project), isNew = unborn.get(id);
  if (edits.get(id) !== edit) return; // a newer one has this one's values too
  const put = (card) => {
    const whole = { ...card, ...edit.set };
    for (const name of edit.clear) delete whole[name];
    // Not card.add: when only its answer is lost, trying again would make a second note. This one has its id from us.
    return post("board.restore", { cards: [whole], edges: [], replace: true });
  };
  try {
    if (isNew) {
      await put(isNew.card);
      unborn.delete(id);
      if (edit.project === state.project && !isNew.again) {
        pushBoardUndo({ added: [id] });
        if (state.selectedIds.has(id)) syncSelectionToServer();
      }
    } else if (edit.clear.length) {
      // card.update cannot take a pin or an answer away, so the whole card is written, as it is on the server now.
      const now = (await post("board.get", {})).cards.find((one) => one.id === id);
      if (!now) return reborn(id, edit);
      await put(now);
    } else {
      const now = await post("card.update", { id, ...edit.set });
      if (edit.set.text !== undefined && isHeld(edit.set.text) && isOpen(now) && isSent(edit.was)) {
        // An agent picked it up in this moment. It cannot answer a note without a tag, so the note gets its text back and the new words wait here.
        words.set(id, { text: plain(edit.set.text), was: edit.was });
        delete edit.set.text;
        await post("card.update", { id, text: edit.was });
      }
    }
    edit.failed = false;
    edit.doneAt = Date.now();
    setTimeout(() => confirm(id, edit), 2000);
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) {
      const there = await post("board.get", {}).then((board) => board.cards.some((one) => one.id === id), () => true);
      if (!there && !isNew) return reborn(id, edit);
      if (!edit.failed) kit.say(err.message || "The note was not saved", { error: true });
    }
    edit.failed = true;
    setTimeout(() => again(), SAVE_RETRY_MS);
  }
  keep(id, edit.project);
  redraw(id);
}
/** By now every older board has come, so whatever the last one said is true. */
function confirm(id, edit) {
  if (edits.get(id) !== edit) return;
  edits.delete(id);
  const card = getCard(id);
  if (!edit.theirs || !card || edit.project !== state.project) return;
  for (const name of [...Object.keys(edit.set), ...edit.clear]) if (name !== "h") card[name] = edit.theirs[name];
  redraw(id);
}
/** It is gone on the server. With words of this person it comes back as a new note, else there is nothing left to save. */
function reborn(id, edit) {
  const last = seen.get(id);
  if (edit.set.text === undefined || !last) {
    edits.delete(id);
    return keep(id, edit.project);
  }
  unborn.set(id, { project: edit.project, card: bare(last.card), again: true });
  return saveNow(id, edit);
}
function again() {
  for (const [id, edit] of edits) if (edit.failed && !turns.has(id)) save(id, edit);
}
window.addEventListener("online", again);
const succeededBefore = noteSaveSucceeded;
noteSaveSucceeded = () => {
  succeededBefore();
  queueMicrotask(again);
};
// Places of cards are saved by the page. A note that the server does not have yet, and pins, which card.update can only set, go the way of the words.
const layoutBefore = saveCardLayout;
saveCardLayout = (id, patch) => {
  const isNew = unborn.get(id);
  if (!isNew && !("pin" in patch)) {
    if (edits.get(id)?.doneAt) edits.delete(id);
    return layoutBefore(id, patch);
  }
  const { pin, ...set } = patch, clear = pin === null ? ["pin"] : [];
  if (pin) set.pin = pin;
  if (isNew && writing?.id === id) {
    Object.assign(isNew.card, set);
    if (pin === null) delete isNew.card.pin;
    keep(id);
    return Promise.resolve();
  }
  const saved = change(id, set, clear);
  redraw(id);
  return saved;
};
// Undo and redo (marks.js) write to the server themselves.
const postBefore = apiPost;
apiPost = async (op, body, ...more) => {
  if (op !== "card.update" || !isNote(getCard(body.id))) return postBefore(op, body, ...more);
  const card = getCard(body.id);
  await turns.get(body.id);
  if (edits.get(body.id)?.doneAt) edits.delete(body.id);
  // Without its tag the agent could not answer.
  if (body.text !== undefined && !isSent(body.text) && isOpen(card) && isSent(card.text)) throw new ApiError(`${card.picked} is working on this note`, 409);
  if (body.pin !== null) return postBefore(op, body, ...more);
  const now = (await postBefore("board.get", {}, ...more)).cards.find((one) => one.id === body.id);
  if (!now) throw new ApiError("This note is gone", 404);
  const { pin, ...whole } = { ...now, ...body };
  await postBefore("board.restore", { cards: [whole], edges: [], replace: true }, ...more);
  return whole;
};

/** What is written is done: `send` tells the agents, else the words are only kept. */
function settle(id, text, send) {
  const card = getCard(id), typed = words.get(id);
  words.delete(id);
  if (!card) return keep(id);
  const was = typed ? typed.was : card.text || "", isNew = unborn.has(id);
  const now0 = typed && typed.now, isElse = !isNew && now0 !== undefined && now0 !== was;
  if (isElse && plain(now0) !== text) {
    card.text = now0;
    keep(id);
    redraw(id);
    if (!text.trim() || text === plain(was)) return;
    // Somebody else changed it meanwhile: both texts stay, side by side.
    const { pin, w, color, kind, x, y } = card;
    make({ id: crypto.randomUUID(), kind, x: x + 24, y: y + 24, w, h: 154, ...(color && { color }), ...(pin && { pin }) }, text, send);
    return kit.say("Somebody changed this note meanwhile. Your words are in a note beside it.");
  }
  if (!text.trim()) return vanish(id, was);
  const h = tall.has(id) ? { h: tall.get(id) } : {};
  if (!send && !isNew && text === plain(was)) {
    card.text = was;
    keep(id);
    return redraw(id);
  }
  if (!send && isOpen(card) && isSent(was)) {
    // The agent's answer needs the tag it was called with. So the server keeps the old text until it is done, and the new words wait here.
    words.set(id, { text, was });
    seen.set(id, { project: state.project, card: { ...card } });
    keep(id);
    return redraw(id);
  }
  const now = send ? text : held(text);
  // A tag that was answered or picked up stays so for the server, whatever the text says. Without both it is a new request.
  const asksAgain = send && (card.picked || (card.answered || []).length), saved = change(id, { text: now, ...h }, asksAgain ? ["picked", "answered"] : [], was);
  // Undo must not ask for the old words again.
  if (!isNew && now !== was) pushBoardUndo({ changed: [{ id, from: { text: asksAgain ? held(was) : was }, to: { text: now } }] });
  redraw(id);
  return saved;
}

/** An empty note goes. One that the server has can be brought back with Undo. */
function vanish(id, was) {
  const card = getCard(id);
  if (!unborn.has(id)) {
    edits.delete(id);
    keep(id);
    card.text = was;
    const chosen = state.selectedIds;
    state.selectedIds = new Set([id]);
    const deleted = deleteSelectedCards();
    if (!turns.has(id)) state.selectedIds = chosen;
    return deleted;
  }
  drop(id);
}
function forget(id) {
  for (const map of [words, edits, unborn, seen, tall]) map.delete(id);
  keep(id);
}
function drop(id) {
  forget(id);
  state.cards = state.cards.filter((one) => one.id !== id);
  state.selectedIds.delete(id);
  renderBoard();
}

// A note is deleted after its words are saved, so that Undo brings them back too. Meanwhile something else may be chosen, which must stay.
const deleteBefore = deleteSelectedCards;
deleteSelectedCards = async () => {
  if (writing) leave();
  const ids = Array.from(state.selectedIds), notes = ids.flatMap((id) => [id, ...kit.stuckTo(id)]).filter((id) => isNote(getCard(id)));
  if (notes.some((id) => turns.has(id))) await Promise.all(notes.map((id) => turns.get(id)));
  for (const id of notes) if (unborn.has(id)) drop(id); // it never reached the server, which is not there
  const chosen = state.selectedIds;
  state.selectedIds = new Set(ids.filter((id) => getCard(id)));
  const deleted = deleteBefore(); // reads what is chosen at once
  state.selectedIds = chosen;
  await deleted;
  for (const id of notes) if (!getCard(id)) forget(id);
};

// What a page left behind that was closed or crashed.
let taken = "";
async function takeOver() {
  const place = placeOf(state.project);
  if (READ_ONLY || taken === place || !state.boardReady) return;
  taken = place;
  const live = navigator.locks ? new Set((await navigator.locks.query()).held.map((one) => one.name)) : new Set();
  for (const key of Object.keys(localStorage).filter((one) => one.startsWith(place))) {
    const left = safeJsonParse(localStorage.getItem(key) || ""), id = key.slice(place.length);
    if (placeOf(state.project) !== place) return;
    if (!left || left.tab === TAB || live.has(lockOf(left.tab))) continue;
    localStorage.removeItem(key);
    const card = getCard(id), typed = left.typed, edit = left.edit, text = typed ? typed.text : plain(edit?.set.text), was = typed ? typed.was : edit?.was;
    if (!text.trim()) {
      if (card && edit) change(id, edit.set, edit.clear);
      continue;
    }
    const isElse = card && !left.card && was !== undefined && card.text !== was && plain(card.text) !== text;
    if (!card || isElse) {
      // New, deleted meanwhile, or changed by somebody else meanwhile: then both texts stay, side by side.
      const base = left.card?.card || { kind: "note", w: 280, h: 154, ...(card && { x: card.x + 24, y: card.y + 24, w: card.w, color: card.color }) };
      if (base.x === undefined) Object.assign(base, screenToWorld(window.innerWidth / 2, window.innerHeight / 3));
      make({ ...base, id: isElse ? crypto.randomUUID() : id }, text, Boolean(edit && !typed && !isHeld(edit.set.text)));
    } else if (typed) {
      words.set(id, typed);
      settle(id, text, false);
    } else {
      change(id, edit.set, edit.clear, was); // "Send" was pressed, or the words were held already
    }
  }
  renderBoard();
}
function make(card, text, send) {
  unborn.set(card.id, { project: state.project, card });
  state.cards.push({ ...card });
  settle(card.id, text, send);
}

// ----- how a note looks -----------------------------------------------------------------------

const svgEl = (tag, attributes) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
};
/** The outline of the paper: round corners, the last one cut. */
const sheet = (w, h, c, f) => `M${c} 0H${w - c}Q${w} 0 ${w} ${c}V${h - f}L${w - f} ${h}H${c}Q0 ${h} 0 ${h - c}V${c}Q0 0 ${c} 0Z`;
const SHADOWS = [4, 12, 21, 31]; // strokes on top of each other: a soft shadow without a filter. More of them make a board of 200 notes slow.

function drawPaper(el, w, h) {
  let svg = el.querySelector(":scope > .lk-paper");
  const k = w / 400, f = 54 * k, g = 9 * k, d = sheet(w, h, 12 * k, f);
  if (!svg) {
    svg = svgEl("svg", { class: "lk-paper", "aria-hidden": "true" });
    for (const wide of SHADOWS) svg.append(svgEl("path", { class: "lk-shade", "data-wide": wide }));
    svg.append(svgEl("path", { class: "lk-edge" }), svgEl("path", { class: "lk-sheet" }), svgEl("path", { class: "lk-fold" })); // the paper covers the inner half of the edge
    el.append(svg);
  }
  svg.setAttribute("width", w);
  svg.setAttribute("height", h);
  for (const one of svg.children) one.setAttribute("d", d);
  for (const one of svg.querySelectorAll(".lk-shade")) {
    one.setAttribute("stroke-width", one.dataset.wide * k);
    one.setAttribute("transform", `translate(0 ${10 * k})`);
  }
  svg.querySelector(".lk-fold").setAttribute("d", `M${w - f} ${h}V${h - f + g}Q${w - f} ${h - f} ${w - f + g} ${h - f}H${w}Z`);
}
// The paper is as high as its words. That is only measured here, and tells the page's own copy of the card, for the arrows and what fits the screen.
const papers = new ResizeObserver((all) => {
  let isNews = false;
  for (const { target, borderBoxSize } of all) {
    const id = target.dataset.cardId, card = getCard(id), w = borderBoxSize[0].inlineSize, h = Math.round(borderBoxSize[0].blockSize * 10) / 10;
    if (!card || !w || !h) continue;
    drawPaper(target, w, h);
    tall.set(id, h);
    if (card.h !== h) isNews = true;
    card.h = h;
  }
  if (isNews) renderEdges();
});

const arrow = () => {
  const svg = svgEl("svg", { viewBox: "0 0 18 18", "aria-hidden": "true" });
  svg.append(svgEl("path", { d: "M3.5 3 15 9.2 9.9 10.7 8 15.6z", fill: "currentColor" }));
  return svg;
};
/** Its text is "@agent", with the arrow drawn over the @, so that the words of a note are simply its text. */
const tagNode = (name) => kit.el("span", { class: "lk-tag", contenteditable: "false" }, arrow(), kit.el("span", { class: "lk-at" }, "@"), name);
function fill(body, text) {
  body.textContent = "";
  let at = 0;
  for (const m of text.matchAll(TAG)) {
    const start = m.index + m[1].length;
    body.append(text.slice(at, start), tagNode(m[2]));
    at = m.index + m[0].length;
  }
  body.append(text.slice(at));
}

function statusOf(card) {
  const edit = edits.get(card.id), typed = words.get(card.id), text = typed ? held(typed.text) : card.text;
  if (edit?.failed) return ["Not saved yet", "is-bad"];
  if (typed && writing?.id === card.id && typed.text === plain(typed.was)) return serverStatus(card, typed.was);
  if (typed && !isAsking(text) && writing?.id !== card.id) return [`Kept here until ${card.picked} is done`, ""];
  if (isHeld(text) && tagsOf(text).length) return isAsking(text) ? ["Not sent", ""] : null;
  return serverStatus(card, text);
}
function serverStatus(card, text) {
  // The server writes down which tags were answered; behind "agent" is whoever picked it up.
  const by = (card.answered || []).map((name) => (sameName(name, "agent") && card.picked) || name);
  if (by.length) return [`Done · ${[...new Set(by)].join(", ")}`, "is-done"];
  if (card.picked) return [`Picked up · ${card.picked}`, ""];
  if (!isSent(text)) return null;
  const name = tagsOf(text)[0];
  return [`Waiting for ${sameName(name, "agent") ? "an agent" : name}`, ""];
}

const contentBefore = updateCardContent;
updateCardContent = (el, card) => {
  if (!isNote(card)) return contentBefore(el, card);
  const body = el.querySelector(".note-body"), w = Math.max(card.w || 160, 1), text = plain(card.text), pinned = card.pin && getCard(card.pin.artboardId);
  if (!el.pinDot) {
    el.classList.add("lk-note");
    el.append((el.pinDot = kit.el("i", { class: "lk-pin", "aria-hidden": "true" })));
    papers.observe(el);
  }
  const status = statusOf(card);
  const sig = JSON.stringify([w, card.color, Boolean(pinned), card.title, card.code, status]);
  if (el.dataset.sig !== sig) {
    el.dataset.sig = sig;
    el.style.setProperty("--k", w / 400);
    el.dataset.paper = PAPERS.some(([color]) => color === card.color) ? card.color : "yellow";
    el.classList.toggle("is-pinned", Boolean(pinned));
    el.querySelector(".note-header").classList.toggle("is-hidden", !card.title && !card.code);
    setText(el.querySelector(".note-title"), card.title || "");
    const code = el.querySelector(".code-pill"), footer = el.querySelector(".note-footer");
    setText(code, card.code || "");
    code.classList.toggle("is-hidden", !card.code);
    footer.textContent = "";
    footer.classList.toggle("is-hidden", !status);
    if (status) footer.append(kit.el("span", { class: `note-meta-pill ${status[1]}` }, status[1] === "is-done" ? kit.icon("check", 24) : null, kit.el("span", {}, status[0])));
  }
  if (writing?.id === card.id) return; // the words and the caret belong to the one who writes (N2)
  if (body.shown !== text) {
    body.shown = text;
    fill(body, text);
    sized(body, text);
  }
};
/** Long texts, mostly of agents, are smaller, or their paper would be a strip as long as the board. */
const sized = (body, text) => {
  body.dataset.long = text.length > 600 ? "2" : text.length > 240 ? "1" : "0";
};
function redraw(id) {
  const card = getCard(id), el = state.cardDom.get(id);
  if (card && el) updateCardContent(el, card);
  kit.showBar();
}

// ----- writing --------------------------------------------------------------------------------

function write(id) {
  if (READ_ONLY || writing?.id === id) return;
  if (writing) leave();
  const card = getCard(id), el = state.cardDom.get(id), body = el?.querySelector(".note-body");
  if (!card || !body) return;
  if (!state.selectedIds.has(id) || state.selectedIds.size > 1) selectOnly(id, !unborn.has(id));
  const typed = words.get(id);
  writing = { id, body, was: typed ? typed.was : card.text || "" };
  try {
    body.contentEditable = "plaintext-only";
  } catch (_) {
    body.contentEditable = "true"; // an older browser: what is not plain is stopped below
  }
  body.spellcheck = false;
  for (const [name, value] of [["role", "textbox"], ["aria-multiline", "true"], ["aria-label", "Note"]]) body.setAttribute(name, value);
  if (!body.isWired) wire(body);
  body.focus({ preventScroll: true });
  caretAt(body, body.childNodes.length);
  el.classList.add("is-writing");
  redraw(id);
  inSight(el);
}
function caretAt(node, offset) {
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
}

/** The words as they are saved: every browser has its own way to write a new line. */
function read(body) {
  let text = "";
  const walk = (node) => {
    for (const one of node.childNodes) {
      if (one.nodeType === 3) text += one.data;
      else if (one.tagName === "BR") text += "\n";
      else if (one.tagName !== "svg") {
        if (one.tagName === "DIV" && text && !text.endsWith("\n")) text += "\n";
        walk(one);
      }
    }
  };
  walk(body);
  return text.replace(/\u00a0/g, " ").split(HOLD).join("");
}

function leave(send = false) {
  if (!writing) return;
  const { id, body } = writing, text = read(body).trimEnd(), typed = words.get(id);
  const hadFocus = document.activeElement === body;
  writing = null;
  body.removeAttribute("contenteditable"); // the browser takes the focus away with it
  for (const name of ["role", "aria-multiline", "aria-label"]) body.removeAttribute(name);
  body.shown = null; // drawn again, so that every tag is one
  state.cardDom.get(id)?.classList.remove("is-writing");
  if (getSelection().rangeCount && body.contains(getSelection().anchorNode)) getSelection().removeAllRanges();
  if (hadFocus) focusViewport();
  if (!typed && !send && !unborn.has(id)) return redraw(id); // nothing was typed
  if (typed) typed.text = text;
  return settle(id, text, send);
}

function wire(body) {
  body.isWired = true;
  const mine = () => writing && writing.body === body;
  // The board must not take a press on the words for a drag, nor a key for a shortcut.
  body.addEventListener("pointerdown", (e) => mine() && e.button === 0 && e.stopPropagation());
  body.addEventListener("dragstart", (e) => mine() && e.preventDefault());
  body.addEventListener("blur", () => {
    // Another window in front: the caret will be here again.
    if (mine() && document.activeElement !== body) leave();
  });
  body.addEventListener("keydown", (e) => {
    if (!mine()) return;
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      leave();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      send(writing.id);
    }
  });
  body.addEventListener("beforeinput", (e) => {
    if (!mine()) return;
    if (e.inputType.startsWith("format")) return e.preventDefault();
    if (e.isComposing) return;
    const at = getSelection(), spaced = body.spaced;
    body.spaced = null;
    // A tag brings its space with it; the one that fingers type after a word is that one.
    if (e.data === " " && spaced && at.isCollapsed && at.anchorNode === spaced && at.anchorOffset === 1) return e.preventDefault();
    if (e.inputType === "deleteContentBackward" && at.isCollapsed) {
      const tag = tagBefore(at.anchorNode, at.anchorOffset);
      if (!tag) return;
      e.preventDefault();
      const next = tag.nextSibling || body.appendChild(document.createTextNode(""));
      tag.remove();
      caretAt(next, 0);
      typedOn(body);
    }
  });
  const insert = (e, from) => {
    e.preventDefault();
    e.stopPropagation();
    document.execCommand("insertText", false, from.getData("text/plain").replace(/\r\n?/g, "\n").split(HOLD).join(""));
    typedOn(body, true);
  };
  body.addEventListener("paste", (e) => {
    if (!mine()) return;
    if (e.clipboardData.types.includes("text/plain")) insert(e, e.clipboardData);
    else e.preventDefault();
  });
  body.addEventListener("drop", (e) => {
    if (!mine() || carriesFiles(e)) return; // files are for the board
    const at = document.caretPositionFromPoint?.(e.clientX, e.clientY), range = at ? null : document.caretRangeFromPoint?.(e.clientX, e.clientY);
    const node = at ? at.offsetNode : range?.startContainer;
    if (node && body.contains(node) && !node.parentElement.closest(".lk-tag")) caretAt(node, at ? at.offset : range.startOffset);
    insert(e, e.dataTransfer);
  });
  body.addEventListener("input", (e) => mine() && !e.isComposing && typedOn(body));
  body.addEventListener("compositionend", () => queueMicrotask(() => mine() && typedOn(body)));
}
function tagBefore(node, offset) {
  if (node.nodeType === 3) {
    if (offset > 0) return null;
    let before = node.previousSibling;
    while (before && before.nodeType === 3 && !before.data) before = before.previousSibling;
    return before?.classList?.contains("lk-tag") ? before : null;
  }
  const before = node.childNodes[offset - 1];
  return before?.classList?.contains("lk-tag") ? before : null;
}

function typedOn(body, pasted = false) {
  makeTags(body, pasted);
  const { id, was } = writing, text = read(body);
  if (!text.trim() && !/\n./.test(text) && !body.querySelector(".lk-tag")) body.textContent = ""; // the browser leaves a <br>, which hides the hint
  words.set(id, { text, was });
  sized(body, text);
  const card = getCard(id);
  if (card) seen.set(id, { project: state.project, card: { ...card } });
  keep(id);
  redraw(id);
  inSight(state.cardDom.get(id));
}

/** "@agent" becomes a tag when its last letter is typed, another name when it is over, as "@Cla" may still grow. */
function makeTags(body, all) {
  const at = getSelection(), names = ["agent", ...state.agents.map((one) => one.name)];
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, { acceptNode: (one) => (one.parentElement.closest(".lk-tag") ? 2 : 1) }), texts = [];
  while (walker.nextNode()) texts.push(walker.currentNode);
  for (let node of texts) {
    const before = node.previousSibling;
    for (const m of Array.from(node.data.matchAll(TAG)).reverse()) {
      const start = m.index + m[1].length, end = m.index + m[0].length, isLast = end === node.data.length;
      if (!m[1] && start === 0 && before && !(before.nodeType === 3 && /[^\w.+-]$/.test(before.data)) && before.tagName !== "BR") continue;
      const here = at.anchorNode === node ? at.anchorOffset : -1, isWhole = names.some((one) => sameName(one, m[2]));
      const mayGrow = names.some((one) => one.length > m[2].length && sameName(one.slice(0, m[2].length), m[2]));
      if (!all && here === end && !(isWhole && !mayGrow)) continue;
      const rest = node.splitText(end), tag = tagNode(m[2]);
      node.splitText(start).remove();
      rest.before(tag);
      if (here === end || (all && isLast && here >= end)) {
        if (!/^\s/.test(rest.data)) rest.insertData(0, " ");
        body.spaced = rest;
        caretAt(rest, 1);
      } else if (here > end) caretAt(rest, here - end);
    }
  }
}

// The paper stays above the bar, and above the keyboard of a phone.
function inSight(el) {
  if (!el || state.cameraAnim) return;
  const r = el.getBoundingClientRect(), view = window.visualViewport, floor = Math.min(kit.barTop() - 20, view ? view.offsetTop + view.height - 16 : Infinity);
  const up = r.bottom > floor ? Math.max(floor - r.bottom, Math.min(0, MARGINS.top - r.top)) : 0, tooLong = r.height > floor - MARGINS.top;
  let by = up;
  if (tooLong) {
    // Then at least the line with the caret.
    const range = getSelection().rangeCount && getSelection().getRangeAt(0).getClientRects()[0];
    by = range ? Math.min(0, floor - 30 - range.bottom) || Math.max(0, MARGINS.top - range.top) : 0;
  }
  // On a phone a paper placed near the edge comes in from the side as well.
  const over = r.right > window.innerWidth - 12 ? Math.max(window.innerWidth - 12 - r.right, 12 - r.left) : r.left < 12 ? Math.min(12 - r.left, window.innerWidth - 12 - r.right) : 0;
  const across = r.width > window.innerWidth - 24 ? 0 : over;
  if (Math.abs(by) > 2 || Math.abs(across) > 2) animateCameraTo({ ...state.camera, x: state.camera.x + across, y: state.camera.y + by }, 160);
}
window.visualViewport?.addEventListener("resize", () => writing && inSight(state.cardDom.get(writing.id)));
// The browser itself scrolls to the caret. The board has no scroll position, so its camera takes that over.
dom.viewport.addEventListener("scroll", () => {
  const { scrollLeft: x, scrollTop: y } = dom.viewport;
  if (!x && !y) return;
  dom.viewport.scrollTo(0, 0);
  state.camera.x -= x;
  state.camera.y -= y;
  applyCamera();
});

/** Whether Send would tell somebody something new. */
function canSend(card) {
  if (!card) return false;
  const typed = words.get(card.id), text = typed ? typed.text : plain(card.text);
  if (!isAsking(text)) return false;
  if (typed ? text !== plain(typed.was) || isHeld(typed.was) : isHeld(card.text)) return true;
  if ((card.answered || []).length) return true;
  return Boolean(card.picked) && !state.agents.some((one) => sameName(one.name, card.picked)); // whoever had it is gone
}
function send(id) {
  const card = getCard(id);
  if (!canSend(card)) return;
  if (writing?.id === id) return leave(true);
  const typed = words.get(id), text = typed ? typed.text : plain(card.text);
  return settle(id, text, true);
}

if (!READ_ONLY) {
  // These opened a window with a text field.
  openCreateNoteModal = (x, y) => {
    setTool("select");
    const w = Math.round(Math.min(280, window.innerWidth * 0.62) / state.camera.z), z = state.camera.z, on = designAt(x, y);
    const card = { id: crypto.randomUUID(), kind: "note", text: "", x: Math.round(x - 40 / z), y: Math.round(y - 34 / z), w, h: Math.round(w * 0.55), color: paper, ...(on && { pin: pinTo(on) }) };
    unborn.set(card.id, { project: state.project, card });
    state.cards.push({ ...card });
    renderBoard();
    write(card.id);
  };
  openEditNoteModal = (card) => write(card.id);
  window.addEventListener("keydown", (e) => {
    const id = state.selectedIds.size === 1 && !state.edit.cardId ? Array.from(state.selectedIds)[0] : null;
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.isComposing || state.modal || isEditableTarget(e.target) || !isNote(getCard(id))) return;
    e.preventDefault();
    send(id);
  });
  const switchBefore = switchProject;
  switchProject = (...given) => {
    leave();
    return switchBefore(...given);
  };
}

// ----- sticking to a design -------------------------------------------------------------------

const isWhole = (pin) => pin.tag === "body" || pin.tag === "html";
/** A pin on the design as a whole is one on its <body>, which every tool of the agents understands. */
function pinTo(card) {
  const [w, h] = card.viewport || [1920, 1080];
  return { artboardId: card.id, file: card.htmlPath || "", selector: "body", tag: "body", line: 0, byteSpan: { start: 0, end: 0 }, rect: { x: 0, y: 0, w, h } };
}
const designAt = (x, y, rectOf = cardLiveRect) => state.cards.filter((card) => {
  const r = card.kind === "artboard" && rectOf(card);
  return r && x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h;
}).pop() || null;
const under = (card, rectOf = cardLiveRect) => {
  const r = rectOf(card);
  return designAt(r.x + r.w / 2, r.y + r.h / 2, rectOf);
};

kit.stuckTo = (cardId) => state.cards.filter((card) => isNote(card) && card.pin?.artboardId === cardId).map((card) => card.id);

let dragged = null; // { gesture, lay: note -> the design it lay on when the drag began }
/** For marks.js, once dragged cards have their new places: notes stick to what is under them, or come off. It saves that, and undoes it with the move. */
kit.dropped = (ids) => {
  const lay = dragged?.lay || new Map(), all = new Set(ids), changed = [];
  for (const id of ids) {
    const card = getCard(id);
    if (!isNote(card)) continue;
    const on = under(card), before = card.pin && getCard(card.pin.artboardId) ? card.pin : null;
    if (before && (all.has(before.artboardId) || on?.id === before.artboardId)) continue; // it came along, or stayed on it
    if (!before && (!on || all.has(on.id))) continue;
    // A note from the box to ask, or from an agent, is pinned to a thing and lies beside the design: moving it there changes nothing.
    if (!on && !isWhole(before) && lay.get(id) !== before.artboardId) continue;
    changed.push({ id, from: { pin: before }, to: { pin: on ? pinTo(on) : null } });
  }
  return changed;
};

const ring = kit.el("div", { class: "lk-stick" }), lead = svgEl("svg", { class: "lk-lead", "aria-hidden": "true" });
const [line, end] = [svgEl("path", {}), svgEl("circle", { r: 6 })];
lead.append(line, end);
dom.viewport.after(ring, lead);
/** Around the design that a note will stick to, or that the chosen one sticks to; with a line to the thing it is about. Not in #stage (R5). */
function showRing() {
  const ids = Array.from(state.selectedIds), g = state.gesture, drag = Boolean(dragged) && dragged.gesture === g;
  // Of several notes the one under the pointer. One that comes along with its design needs no ring.
  const id = drag ? [g.cardId, ...g.held.keys()].find((one) => isNote(getCard(one)) && !g.held.has(under(getCard(one))?.id)) : ids.length === 1 && !state.edit.cardId ? ids[0] : null;
  const note = getCard(id), on = !isNote(note) ? null : drag ? under(note) : note.pin && getCard(note.pin.artboardId);
  ring.classList.toggle("is-on", Boolean(on));
  ring.classList.toggle("is-near", Boolean(drag));
  const thing = on && !drag && !isWhole(note.pin) ? thingOf(note) : null;
  lead.classList.toggle("is-on", Boolean(thing));
  if (!on) return;
  const at = (r) => {
    const view = dom.viewport.getBoundingClientRect(), { x, y, z } = state.camera;
    return { x: view.left + x + r.x * z, y: view.top + y + r.y * z, w: r.w * z, h: r.h * z };
  };
  const d = cardLiveRect(on), r = at(d);
  Object.assign(ring.style, { left: `${r.x - 3}px`, top: `${r.y - 3}px`, width: `${r.w + 6}px`, height: `${r.h + 6}px` });
  // It passes behind the note, though it lies above the board.
  const p = at(cardLiveRect(note)), left = p.x - r.x + 3, top = p.y - r.y + 3;
  ring.style.clipPath = drag ? "none" : `path(evenodd, "M-9 -9H${r.w + 15}V${r.h + 15}H-9ZM${left} ${top}h${p.w}v${p.h}h${-p.w}Z")`;
  if (!thing) return;
  const [vw, vh] = on.viewport || [1920, 1080], sx = d.w / vw, sy = d.h / vh;
  const t = at({ x: d.x + thing.x * sx, y: d.y + thing.y * sy, w: thing.w * sx, h: thing.h * sy }), n = at(cardLiveRect(note));
  const isLeft = n.x > t.x + t.w, isRight = n.x + n.w < t.x, isLow = n.y > t.y + t.h, side = isLeft || isRight;
  const u = isLeft ? t.x + t.w + 9 : isRight ? t.x - 9 : clamp(n.x + n.w / 2, t.x, t.x + t.w), v = side ? t.y + t.h / 2 : isLow ? t.y + t.h + 9 : t.y - 9;
  const X = isLeft ? n.x - 3 : isRight ? n.x + n.w + 3 : n.x + n.w / 2, Y = side ? clamp(v, n.y + 16, Math.max(n.y + 16, n.y + n.h - 16)) : isLow ? n.y - 3 : n.y + n.h + 3;
  const m = (u + X) / 2, o = (v + Y) / 2;
  line.setAttribute("d", `M${u} ${v}C${side ? `${m} ${v} ${m} ${Y}` : `${u} ${o} ${X} ${o}`} ${X} ${Y}`);
  end.setAttribute("cx", u);
  end.setAttribute("cy", v);
}
// Where the thing is now, asked once for each version of the design. The pin only says where it was; null when it is gone.
const things = new Map();
function thingOf(note) {
  const { artboardId, selector, rect } = note.pin, key = `${artboardId} ${getCard(artboardId).revision} ${selector}`;
  if (READ_ONLY) return rect;
  if (!things.has(key)) {
    if (things.size > 50) things.clear();
    things.set(key, null);
    apiPost("artboard.inspect", { cardId: artboardId, selector, limit: 1 })
      .then((out) => things.set(key, (out.elements || [])[0]?.rect || null), (err) => things.set(key, err instanceof ApiError && err.status < 500 ? null : rect))
      .then(showRing);
  }
  return things.get(key);
}

const edgesBefore = renderEdges;
renderEdges = () => {
  edgesBefore();
  dom.pinLeaderGroup.textContent = ""; // it lay under the designs
  const g = state.gesture;
  if (g?.held?.size && g.moved && dragged?.gesture !== g) {
    dragged = { gesture: g, lay: new Map(Array.from(g.held.keys(), getCard).filter(isNote).map((card) => [card.id, under(card, (one) => one)?.id])) };
  }
  showRing();
};
// In the design's own mode a pin on the whole of it has no place to show.
const pointBefore = pinWorldPoint;
pinWorldPoint = (pin) => (isWhole(pin) ? null : pointBefore(pin));

// ----- the bar --------------------------------------------------------------------------------

function paint(id, color) {
  const card = getCard(id), old = card.color || "yellow";
  paper = color;
  if (old === color) return;
  if (!unborn.has(id)) pushBoardUndo({ changed: [{ id, from: { color: old }, to: { color } }] });
  card.color = color;
  saveCardLayout(id, { color });
  redraw(id);
}
kit.addBar({
  name: "note",
  rank: 50,
  when: () => {
    const id = state.selectedIds.size === 1 && !state.edit.cardId ? Array.from(state.selectedIds)[0] : null;
    return isNote(getCard(id)) ? id : null;
  },
  build: (box) => {
    const id = Array.from(state.selectedIds)[0];
    const dots = PAPERS.map(([color, label]) => kit.button({ label, face: kit.el("span", { class: "lk-dot", "data-paper": color }), pressed: false, class: "lk-b lk-paint", run: () => paint(id, color) }));
    const tell = kit.button({ label: "Send", icon: "up", key: "⌘↵", class: "lk-b lk-tell", run: () => send(id) });
    const row = kit.row(...dots, kit.gap(), kit.button({ label: "Delete", icon: "bin", key: "⌫", run: () => deleteSelectedCards() }), tell);
    row.addEventListener("mousedown", (e) => e.preventDefault()); // the caret stays in the note
    box.append(row);
    return () => {
      const card = getCard(id), color = state.cardDom.get(id)?.dataset.paper;
      dots.forEach((dot, i) => dot.setAttribute("aria-pressed", String(PAPERS[i][0] === color)));
      tell.setAttribute("aria-disabled", String(!canSend(card)));
    };
  },
});

let edgeFor = 0;
function edgeWidth() {
  edgeFor = state.camera.z;
  for (const id of state.selectedIds) state.cardDom.get(id)?.style.setProperty("--lk-px", 1 / edgeFor);
}
onNews((what) => {
  if (what.has("board")) takeOver();
  if (what.has("selection") || (what.has("camera") && edgeFor !== state.camera.z)) edgeWidth();
  if (what.has("camera") || what.has("selection") || what.has("edit")) if (ring.classList.contains("is-on") || !what.has("camera")) showRing();
});

/** Words that found no place, in a note beside the card they were for. */
kit.keepWords = (text, card) => {
  const at = card ? { x: card.x + card.w + 24, y: card.y } : screenToWorld(window.innerWidth / 2, window.innerHeight / 3);
  make({ id: crypto.randomUUID(), kind: "note", ...at, w: 280, h: 154 }, text, false);
  renderBoard();
};
kit.notesSaved = () => Promise.race([Promise.all(turns.values()), new Promise((go) => setTimeout(go, 5000))]);

/** Before the page goes: the paper is put down, its save is waited for, and what the server still does not have is counted. */
kit.notesLeft = async () => {
  if (writing) document.activeElement?.blur?.();
  await Promise.race([Promise.all(turns.values()), new Promise((go) => setTimeout(go, 5000))]);
  return Array.from(edits.values()).filter((edit) => !edit.doneAt).length;
};

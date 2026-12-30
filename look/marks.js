// The selection box, and moving, deleting, copying, downloading and undoing on the board, for one card or many.
// Everything here holds ids: an event of the board brings new card objects at any time, also in the middle of a drag.

const TOGETHER = 4; // requests at once
const plural = (n, one = "card") => `${n} ${one}${n === 1 ? "" : "s"}`;
const chosen = () => Array.from(state.selectedIds).filter(getCard);
const withNotes = (ids) => Array.from(new Set(ids.flatMap((id) => [id, ...kit.stuckTo(id)]))).filter(getCard);
const onBoardKeys = (e) =>
  !READ_ONLY && !state.edit.cardId && !state.modal && !e.isComposing && !isEditableTarget(e.target) && !isEditableTarget(document.activeElement) && dom.authScreen.classList.contains("is-hidden");

/** notes.js may replace it: what else changes when these cards are let go, as [{ id, from, to }] with fields of a card. It becomes part of the same undo. */
kit.dropped = kit.dropped || (() => []);

// ----- saving places ----------------------------------------------------------------------
// A place that is on its way lies over what the server sends, or an event of somebody else's change would put the card back until the save is through.
// One request at a time for each card, always with its newest place.

const going = new Map(); // card -> { id, project, want, fresh, busy, done, shown, returns, seen, timer }
const served = new Map(); // card -> as the server last showed it, without our places over it
const retrying = new Map(); // card -> the page's own retry of a save that failed
let lanes = TOGETHER;
const queue = [];
async function inLane(run) {
  if (lanes) lanes -= 1;
  else await new Promise((go) => queue.push(go));
  try {
    return await run();
  } finally {
    if (queue.length) queue.shift()();
    else lanes += 1;
  }
}
const differs = (one, other) => !isAs(other, one);

// Resolves, never rejects, with "saved", "kept" (it waits for a retry, and the banner says so), "gone" (no such card) or the error of a refusal.
saveCardLayout = (id, patch) => {
  const one = going.get(id) || { id, project: state.project, want: {} };
  Object.assign(one.want, patch);
  one.fresh = true;
  one.done = one.shown = false;
  // Back to where the server still has it, such as a quick undo: seeing that place says nothing before another one was seen.
  one.returns = !served.has(id) || !differs(one.want, served.get(id));
  clearTimeout(one.timer);
  going.set(id, one);
  if (!one.busy) one.busy = inLane(() => saveNow(one));
  return one.busy;
};
async function saveNow(one) {
  let failed = null, sent = null;
  while (one.fresh) {
    await retrying.get(one.id);
    one.fresh = false;
    failed = null;
    sent = { ...(state.project === one.project && state.unsaved.get(one.id)?.patch), ...one.want };
    await apiPost("card.update", { id: one.id, ...sent }, one.project).catch((err) => { failed = err; });
  }
  one.busy = null;
  const here = state.project === one.project;
  // Signed out, too many requests or no server: the place is not wrong, so it is kept and tried again.
  if (failed && here && !(failed instanceof ApiError && failed.status < 500 && ![401, 408, 429].includes(failed.status))) {
    going.delete(one.id);
    state.unsaved.set(one.id, { id: one.id, patch: sent, at: Date.now() });
    persistUnsaved();
    renderSaveHealth();
    scheduleSaveRetry();
    return "kept";
  }
  if (here && state.unsaved.delete(one.id)) {
    persistUnsaved();
    if (!state.unsaved.size) state.saveError = null;
    renderSaveHealth();
  }
  if (!failed) return confirmSoon(one), "saved";
  going.delete(one.id);
  if (failed.status === 404) return "gone";
  if (here) {
    kit.say(`Could not save the change. ${whyNot(failed)}`, { error: true });
    loadBoard({ fit: false }); // what the server has, as it did not take ours
  }
  return failed;
}
// Events from before the save can still come after its answer, so our place stays on top until the server's own event shows it. When none does,
// somebody moved the card right after: then the board is asked.
function confirmSoon(one) {
  if (one.shown) return going.delete(one.id); // the event was faster than the answer
  one.done = true;
  one.timer = setTimeout(() => {
    if (going.get(one.id) !== one || one.busy) return;
    going.delete(one.id);
    if (one.seen && differs(one.want, one.seen) && state.project === one.project) loadBoard({ fit: false });
  }, 2500);
}

const layUnsaved = applyUnsavedTo;
applyUnsavedTo = (cards) => {
  served.clear();
  for (const card of cards) served.set(card.id, { ...card });
  layUnsaved(cards);
  if (!going.size) return;
  const byId = new Map(cards.map((card) => [card.id, card]));
  for (const [id, one] of Array.from(going)) {
    const card = byId.get(id);
    if (!card || one.project !== state.project) continue;
    one.seen = Object.fromEntries(Object.keys(one.want).map((key) => [key, card[key]]));
    // Once the server has shown our place, what comes after it is newer, such as an agent's move, even when the answer to our save is still on its way.
    const isOurs = !differs(one.want, one.seen);
    if (!isOurs) one.returns = false;
    else if (!one.returns) one.shown = true;
    if (!one.shown && !(one.done && isOurs)) Object.assign(card, one.want);
    else if (one.done) {
      clearTimeout(one.timer);
      going.delete(id);
    }
  }
};

// The page's retry must not send an older place after a newer one.
const sendAgain = fetchSave;
fetchSave = (entry) => {
  const one = going.get(entry.id);
  if (one && one.busy) return one.busy;
  const sent = sendAgain(entry).then(() => {
    if (going.has(entry.id)) return;
    const now = { id: entry.id, project: state.project, want: { ...entry.patch } };
    going.set(entry.id, now);
    confirmSoon(now);
  });
  const over = sent.catch(() => {}).then(() => retrying.delete(entry.id));
  retrying.set(entry.id, over);
  return sent;
};

/** Until no place is on its way any more: of these cards, or of all. */
const settled = (ids) => Promise.all(Array.from(going.values()).filter((one) => one.busy && (!ids || ids.includes(one.id))).map((one) => one.busy));
kit.settled = settled;

// What is still on its way when the page goes is kept like a failed save, and sent when the page is back.
const LEFT = "napkin_canvas_left";
function keepForLater() {
  const all = Array.from(going.values()).filter((one) => one.busy && one.project === state.project);
  if (!all.length) return;
  for (const { id, want } of all) state.unsaved.set(id, { id, patch: { ...state.unsaved.get(id)?.patch, ...want }, at: Date.now() });
  persistUnsaved();
  try {
    sessionStorage.setItem(LEFT, "1");
  } catch (_) {}
}
window.addEventListener("pagehide", keepForLater);
let looked = false;
function sendWhatWasLeft() {
  if (looked || !state.boardReady) return;
  looked = true;
  try {
    if (!sessionStorage.getItem(LEFT)) return;
    sessionStorage.removeItem(LEFT);
  } catch (_) {
    return;
  }
  retryUnsaved();
}
const toProject = switchProject;
switchProject = async (...all) => {
  if (going.size) {
    await Promise.race([settled(), new Promise((go) => setTimeout(go, 5000))]);
    keepForLater();
    for (const one of going.values()) clearTimeout(one.timer);
    going.clear();
  }
  return toProject(...all);
};

// ----- the pointer ------------------------------------------------------------------------

let box = null; // the box on the screen, outside #stage
let boxed = null; // what it touches now
const sameIds = (a, b) => a.size === b.size && Array.from(a).every((id) => b.has(id));

function down(e, card) {
  // For edit.js: whether this card was the only one chosen before this press, so that a click on it means what is in it.
  state.wasAlone = Boolean(card) && state.selectedIds.size === 1 && state.selectedIds.has(card.id);
  if (READ_ONLY || e.button !== 0) return false;
  const isTouch = e.pointerType === "touch";
  // A finger moves the board, unless it is on a card that is chosen.
  if (isTouch && !(card && state.selectedIds.has(card.id))) return false;
  const at = screenToWorld(e.clientX, e.clientY);
  state.gesture = {
    marks: true, type: card ? "cardDrag" : "box", cardId: card ? card.id : null, pointer: e.pointerId, isTouch, shift: e.shiftKey, moved: false,
    startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, from: at, to: at,
    before: new Set(state.selectedIds), held: new Map(), dx: 0, dy: 0, raf: 0,
  };
  if (card && !e.shiftKey && !state.selectedIds.has(card.id)) selectOnly(card.id, false);
  return true;
}

function move(g, e, far) {
  if (!g.isTouch && e.buttons === 0) return cancel(); // let go where the page could not see it
  g.lastX = e.clientX;
  g.lastY = e.clientY;
  if (!g.moved) {
    if (!far) return;
    g.moved = true;
    if (g.type === "box") {
      if (!g.shift) selectOnly(null, false);
      box = kit.el("div", { class: "lk-box", "aria-hidden": "true" });
      document.body.append(box);
    } else {
      if (g.shift && !state.selectedIds.has(g.cardId)) {
        state.selectedIds.add(g.cardId);
        updateCardsSelectionAndModeClasses();
      }
      for (const id of withNotes(chosen())) {
        const { x, y } = getCard(id);
        g.held.set(id, { x, y });
      }
    }
  }
  if (!g.raf) g.raf = requestAnimationFrame(() => {
    g.raf = 0;
    if (state.gesture === g) follow(g);
  });
}

// In places of the board, so that a scroll in the middle of it does no harm.
function follow(g) {
  g.to = screenToWorld(g.lastX, g.lastY);
  if (g.type === "box") return drawBox(g);
  g.dx = g.to.x - g.from.x;
  g.dy = g.to.y - g.from.y;
  const mine = g.held.get(g.cardId);
  if (mine) Object.assign(g, { curX: mine.x + g.dx, curY: mine.y + g.dy });
  for (const [id, from] of g.held) {
    const node = state.cardDom.get(id);
    if (node) node.style.transform = `translate(${from.x + g.dx}px, ${from.y + g.dy}px)`;
  }
  renderEdges();
}

function drawBox(g) {
  const left = Math.min(g.from.x, g.to.x), right = Math.max(g.from.x, g.to.x), top = Math.min(g.from.y, g.to.y), bottom = Math.max(g.from.y, g.to.y);
  const { x, y, z } = state.camera, around = dom.viewport.getBoundingClientRect();
  Object.assign(box.style, { left: `${around.left + x + left * z}px`, top: `${around.top + y + top * z}px`, width: `${(right - left) * z}px`, height: `${(bottom - top) * z}px` });
  boxed = new Set(g.shift ? Array.from(g.before).filter(getCard) : []);
  for (const card of state.cards) {
    if (kit.isLabel && kit.isLabel(card)) continue; // out of sight
    const w = Math.max(card.w || 160, 1), h = Math.max(card.h || 80, 1);
    const inside = card.kind === "area"
      ? card.x >= left && card.y >= top && card.x + w <= right && card.y + h <= bottom
      : card.x < right && card.y < bottom && card.x + w > left && card.y + h > top;
    if (inside) boxed.add(card.id);
  }
  showBoxed();
}
// Only the look of the cards: the choice itself changes on release, so that the bar does not run through all its kinds.
function showBoxed() {
  for (const [id, node] of state.cardDom) node.classList.toggle("is-selected", boxed.has(id));
}
function dropBox() {
  if (box) box.remove();
  box = boxed = null;
}

/** Ends the box or the drag as if it had not begun. Nothing was sent, so nothing is taken back. */
function cancel(g = state.gesture) {
  if (!g || !g.marks) return;
  if (state.gesture === g) state.gesture = null;
  cancelAnimationFrame(g.raf);
  dropBox();
  state.selectedIds = new Set(Array.from(g.before).filter(getCard));
  if (g.held.size) renderBoard();
  else {
    updateCardsSelectionAndModeClasses();
    renderEdges();
  }
  updateViewportCursor();
}

function up(g, e) {
  if (e.type === "pointercancel") return cancel(g);
  cancelAnimationFrame(g.raf);
  if (g.moved) {
    // The last move may have had no frame of its own yet.
    [g.lastX, g.lastY] = [e.clientX, e.clientY];
    follow(g);
  }
  const chooses = () => sameIds(g.before, state.selectedIds) || syncSelectionToServer();
  if (g.type === "box") {
    if (g.moved) {
      state.selectedIds = boxed;
      dropBox();
      updateCardsSelectionAndModeClasses();
      renderEdges();
    } else if (!g.shift && state.selectedIds.size) selectOnly(null, false);
    return chooses();
  }
  if (g.moved) {
    letGo(g);
    return chooses();
  }
  if (!getCard(g.cardId)) return chooses();
  if (g.shift) {
    if (!state.selectedIds.delete(g.cardId)) state.selectedIds.add(g.cardId);
    updateCardsSelectionAndModeClasses();
    renderEdges();
    return chooses();
  }
  if (state.selectedIds.size !== 1 || !state.selectedIds.has(g.cardId)) selectOnly(g.cardId, false);
  chooses();
  handleCardTapOrDoubleTap(g.cardId, e.clientX, e.clientY, e.timeStamp);
}

function letGo(g) {
  // The same whole step for all, or their pattern would shift by a pixel.
  const dx = Math.round(g.dx), dy = Math.round(g.dy), changed = [];
  for (const [id, start] of g.held) {
    const card = getCard(id); // an agent may have removed it meanwhile
    if (!card) continue;
    const to = { x: start.x + dx, y: start.y + dy };
    if (card.x !== to.x || card.y !== to.y) changed.push({ id, from: { x: card.x, y: card.y }, to });
  }
  for (const { id, to } of changed) Object.assign(getCard(id), to);
  for (const more of guarded(() => kit.dropped(Array.from(g.held.keys()).filter(getCard))) || []) {
    const one = changed.find((other) => other.id === more.id);
    if (one) Object.assign(one.from, more.from), Object.assign(one.to, more.to);
    else changed.push(more);
  }
  if (changed.length) pushBoardUndo({ changed });
  renderBoard();
  for (const { id, to } of changed) saveCardLayout(id, to);
}

marks = { down, move, up, cancel };

const held = () => state.gesture && state.gesture.marks;
// Before the page's own handlers, which then see that nothing is held.
window.addEventListener("pointerdown", (e) => held() && e.pointerId !== state.gesture.pointer && cancel(), true);
window.addEventListener("contextmenu", () => cancel(), true);
window.addEventListener("blur", () => cancel());
dom.viewport.addEventListener("lostpointercapture", (e) => {
  if (!held() || e.pointerId !== state.gesture.pointer) return;
  state.activePointers.delete(e.pointerId);
  cancel();
});
window.addEventListener("keydown", (e) => {
  if (held() && !["Shift", "Meta", "Control", "Alt"].includes(e.key)) {
    // A key in the middle of a drag would change what is being dragged.
    e.stopImmediatePropagation();
    if (e.key === "Escape") cancel();
    if (!(e.metaKey || e.ctrlKey) || /^[adyz]$/i.test(e.key)) e.preventDefault();
    return;
  }
  if (!(e.metaKey || e.ctrlKey) || e.altKey || !onBoardKeys(e)) return;
  // Also undo: the page looks whether there is something to undo, and while a redo is on its way there is nothing yet.
  const undoes = !e.shiftKey && matchesShortcutKey(e, "z", "KeyZ");
  const redoes = (e.shiftKey && matchesShortcutKey(e, "z", "KeyZ")) || (!e.shiftKey && e.ctrlKey && matchesShortcutKey(e, "y", "KeyY"));
  const copies = !e.shiftKey && matchesShortcutKey(e, "d", "KeyD") && chosen().length;
  if (!undoes && !redoes && !copies) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.repeat) return;
  if (undoes) undoOnBoard();
  else if (redoes) kit.redo();
  else duplicate(chosen());
}, true);
onNews((what) => {
  if (what.has("board")) sendWhatWasLeft();
  const g = held() && state.gesture;
  if (!g || !g.moved) return;
  if (what.has("camera") || (box && what.has("board"))) follow(g);
  else if (box && boxed && what.has("selection")) showBoxed();
});

// ----- undo and redo ----------------------------------------------------------------------
// An entry is { changed: [{ id, from, to }] }, { added: [{ id, was }] } or { cards, edges } for what was removed. Undoing one gives the entry that
// undoes that, for the other stack. A card that is no longer as the entry left it belongs to who changed it, and is left alone.

const ours = new Map(); // design -> its revision after our own last edit in it
const showsRevision = showRevision;
showRevision = (cardId, revision) => {
  ours.set(cardId, revision);
  return showsRevision(cardId, revision);
};
// Nothing, null and "" are the same, and the server may give the parts of a pin in another order.
function alike(a, b) {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 0.01;
  if (a && b && typeof a === "object" && typeof b === "object") return Object.keys({ ...a, ...b }).every((key) => alike(a[key], b[key]));
  return (a ?? "") === (b ?? "");
}
const isAs = (card, what) => Object.entries(what).every(([key, value]) => alike(card[key], value));
const snapshot = (card) => ({ id: card.id, was: Object.fromEntries(["x", "y", "title", "text", "image", "color", "revision"].map((key) => [key, card[key]])) });
const isUntouched = ({ id, was }) => {
  const card = getCard(id);
  if (!card || !was) return Boolean(card);
  return isAs(card, { ...was, revision: card.revision === ours.get(id) ? card.revision : was.revision });
};

// What we do ourselves to a card we added is no reason to leave it alone.
function remember({ id, to }) {
  if (getCard(id)) Object.assign(getCard(id), to);
  for (const { added } of state.deleteUndoStack.concat(state.boardRedo)) for (const one of added || []) if (one.id === id && one.was) Object.assign(one.was, to);
}

let acts = 0; // so that a redo from before a new action does not come back after it
const pushUndo = pushBoardUndo;
pushBoardUndo = (entry) => {
  if (entry.added) entry.added = entry.added.map((one) => (typeof one === "string" && getCard(one) ? snapshot(getCard(one)) : one));
  // The server's event may still be on its way, and undo looks at the card.
  for (const one of entry.changed || []) remember(one);
  acts += 1;
  state.boardRedo.length = 0;
  pushUndo(entry);
};

let turn = Promise.resolve();
const oneByOne = (run) => (turn = turn.then(run).catch((err) => console.error("The new look:", err)));
const whyNot = (err) => (err instanceof ApiError ? err.message : "The server could not be reached.").replace(/\.?$/, ".");

function step(from, to, entry, verb) {
  return oneByOne(async () => {
    if (!entry && kit.notesSaved) await kit.notesSaved(); // a note just written is the last thing done only once it is saved
    const one = entry || from[from.length - 1], at = from.lastIndexOf(one), before = acts;
    if (at < 0) return;
    from.splice(at, 1);
    news("undo");
    if (kit.undone) kit.undone(one);
    const { back, rest, error, left } = await turnBack(one);
    if (back && (verb === "undo" ? acts === before : true)) to.push(back);
    if (rest) from.splice(Math.min(at, from.length), 0, rest);
    news("undo");
    if (error) kit.say(`Could not ${verb}. ${whyNot(error)}`, { error: true });
    else if (left) kit.say(back ? `${plural(left)} changed since, so ${left === 1 ? "it stays as it is" : "they stay as they are"}` : `Nothing to ${verb}: this was changed since`);
  });
}

/** { back: what undoes this, rest: what is still to do after an error, error, left: how many were left alone }. */
async function turnBack(entry) {
  const project = state.project;
  if (entry.changed) return changeBack(entry, project);
  try {
    if (entry.added) {
      const ids = entry.added.filter(isUntouched).map(({ id }) => id), left = entry.added.filter(({ id }) => getCard(id)).length - ids.length;
      return ids.length ? { back: await remove(ids, project), left } : { left };
    }
    const res = await apiPost("board.restore", { cards: entry.cards, edges: entry.edges || [] }, project);
    if (state.project !== project) return {};
    const cards = res.cards || [];
    for (const card of cards) if (!getCard(card.id)) state.cards.push(card);
    for (const edge of res.edges || []) if (!state.edges.some((other) => other.id === edge.id)) state.edges.push(edge);
    if (!state.edit.cardId) choose(cards.map((card) => card.id));
    renderBoard();
    return cards.length ? { back: { added: cards.map(snapshot) }, left: 0 } : { left: 0 };
  } catch (error) {
    // Somebody was faster: there is nothing left to remove.
    if (entry.added && error.status === 404) return { left: 0 };
    return { rest: entry, error };
  }
}

async function changeBack(entry, project) {
  const mine = entry.changed.filter(({ id, to }) => getCard(id) && isAs(getCard(id), to)), done = [], rest = [];
  let error = null;
  const isPlace = ({ from }) => Object.keys(from).every((key) => ["x", "y", "w", "h"].includes(key));
  // Words wait for the server's answer, as they are not kept for a retry.
  await inTurns(mine.filter((one) => !isPlace(one)), TOGETHER, async (one) => {
    try {
      const card = await apiPost("card.update", { id: one.id, ...one.from }, project);
      if (state.project === project && getCard(one.id)) Object.assign(getCard(one.id), one.from, { updatedBy: card.updatedBy });
      done.push(one);
    } catch (err) {
      if (err.status === 404) return;
      error = err;
      rest.push(one);
    }
  });
  if (state.project !== project) return {};
  const places = mine.filter((one) => isPlace(one) && getCard(one.id));
  for (const { id, from } of places) {
    Object.assign(getCard(id), from);
    // What cannot be saved now stays on the screen and in the banner, and is tried again.
    saveCardLayout(id, from);
  }
  const back = done.concat(places).map(({ id, from, to }) => ({ id, from: to, to: from }));
  for (const one of back) remember(one);
  renderBoard();
  return { back: back.length ? { changed: back } : null, rest: rest.length ? { changed: rest } : null, error, left: entry.changed.filter(({ id }) => getCard(id)).length - mine.length };
}

function choose(ids) {
  const before = state.selectedIds;
  state.selectedIds = new Set(ids.filter(getCard));
  updateCardsSelectionAndModeClasses();
  renderEdges();
  if (!sameIds(before, state.selectedIds)) syncSelectionToServer();
}

undoOnBoard = () => step(state.deleteUndoStack, state.boardRedo, null, "undo");
kit.canRedo = () => state.boardRedo.length > 0;
kit.redo = () => step(state.boardRedo, state.deleteUndoStack, null, "redo");
/** Puts what was just done on the stack of undo, and gives the function that undoes this and nothing newer, for a message: kit.say("Renamed", { undo: kit.did(entry) }). */
kit.did = (entry) => {
  pushBoardUndo(entry);
  const undo = () => step(state.deleteUndoStack, state.boardRedo, entry, "undo");
  undo.entry = entry;
  return undo;
};

// ----- delete -----------------------------------------------------------------------------

/** Takes cards off the board in one request. What it answers brings them back, with their arrows. */
async function remove(ids, project) {
  if (kit.requestsOf) ids = Array.from(new Set([...ids, ...kit.requestsOf(ids)]));
  await settled(ids); // or they would come back where they were before
  const places = new Map(ids.map((id) => [id, state.unsaved.get(id)?.patch]));
  const res = await apiPost("card.delete", { ids }, project);
  if (state.project !== project) return null;
  const gone = new Set(res.ids || ids), before = state.selectedIds.size;
  const cards = (res.cards || []).map((card) => ({ ...card, ...places.get(card.id) }));
  state.cards = state.cards.filter((card) => !gone.has(card.id));
  state.edges = state.edges.filter((edge) => !gone.has(edge.from) && !gone.has(edge.to));
  for (const id of gone) state.selectedIds.delete(id);
  if (gone.has(state.toastCardId)) state.toastCardId = null;
  if (gone.has(state.lastTap.cardId)) state.lastTap.cardId = null;
  renderBoard();
  if (state.selectedIds.size !== before) syncSelectionToServer();
  return { cards, edges: res.edges || [] };
}

deleteSelectedCards = () => {
  if (READ_ONLY || state.edit.cardId) return;
  const wanted = chosen(), all = withNotes(wanted), project = state.project;
  if (!wanted.length) return;
  const name = wanted.length === 1 ? cardLabel(getCard(wanted[0])) : "", kinds = new Set(wanted.map((id) => getCard(id).kind));
  const kind = (kinds.size === 1 && { artboard: "design", note: "note", image: "picture" }[[...kinds][0]]) || "thing";
  return oneByOne(async () => {
    const ids = all.filter(getCard);
    if (!ids.length || state.project !== project) return;
    try {
      const entry = await remove(ids, project);
      if (!entry) return;
      const undo = kit.did(entry);
      const missed = Math.max(0, ids.length - entry.cards.length);
      kit.say(`Deleted ${name || plural(wanted.length, kind)}${missed > 0 ? `. ${plural(missed)} had gone already` : ""}`, { undo });
    } catch (err) {
      kit.say(`Nothing was deleted. ${whyNot(err)}`, { error: true });
    }
  });
};

// ----- duplicate --------------------------------------------------------------------------

const coming = new Set(); // files of copies that are not in their place yet

// Puts a copy where the server said, also when an event from before that still comes.
function land(card) {
  const there = getCard(card.id), { x, y, w, h } = card, one = { id: card.id, project: state.project, want: { x, y, w, h } };
  if (there) Object.assign(there, card);
  else state.cards.push(card);
  going.set(card.id, one);
  confirmSoon(one);
}

// A free place for all of them together: beside, below, and so on outwards. The same step for each, so that they keep their pattern.
function stepFor(cards) {
  const left = Math.min(...cards.map((c) => c.x)), top = Math.min(...cards.map((c) => c.y));
  const w = Math.ceil(Math.max(...cards.map((c) => c.x + c.w)) - left) + 48, h = Math.ceil(Math.max(...cards.map((c) => c.y + c.h)) - top) + 72;
  const others = state.cards.filter((card) => card.kind !== "area");
  const isFree = (dx, dy) => !cards.some((c) => others.some((o) => c.x + dx < o.x + o.w + 24 && c.x + dx + c.w + 24 > o.x && c.y + dy < o.y + o.h + 24 && c.y + dy + c.h + 24 > o.y));
  for (let away = 1; away <= 12; away += 1) {
    if (isFree(away * w, 0)) return [away * w, 0];
    if (isFree(0, away * h)) return [0, away * h];
  }
  return [Math.ceil(Math.max(...state.cards.map((c) => c.x + c.w)) - left) + 48, 0];
}

// Not artboard.duplicate: that draws an arrow and moves others away.
async function copyOf(card, dx, dy, project) {
  const { kind, title, image, w, h, viewport, points, ink, color, figure, fill } = card;
  // A copy of a request is not a request: the invisible character of notes.js keeps its tag from the agents until Send.
  const text = card.text && card.text.replace(/(^|[^\w.+-])@(?=[A-Za-z])|@(?=agent\b)/gi, (all) => `${all}\u2060`);
  const place = { title, x: card.x + dx, y: card.y + dy, w, h, viewport };
  const done = (made) => {
    if (state.project === project) land(made);
    return made;
  };
  const add = (more) => apiPost("card.add", { kind, text, image, points, ink, color, figure, fill, ...place, ...more, exact: true }, project).then(done);
  if (kind !== "artboard") return add();
  const { path: from, content } = await apiPost("file.read", { path: card.htmlPath }, project);
  const dot = from.lastIndexOf("."), path = `${from.slice(0, dot).replace(/-copy-[0-9a-f]{8}$/, "")}-copy-${shortId()}${from.slice(dot)}`;
  coming.add(path); // beside the first one, so that it finds the same pictures and styles
  try {
    await apiPost("file.write", { path, content }, project);
    // The first project makes a card for a new page by itself, somewhere. The others do not.
    if (project !== state.auth.defaultProject) return await add({ htmlPath: path });
    try {
      return done(await apiPost("card.update", { id: path, ...place }, project));
    } catch (err) {
      await apiPost("card.delete", { ids: [path] }, project).catch(() => {});
      throw err;
    }
  } finally {
    coming.delete(path);
  }
}
const isComing = (card) => Boolean(card.htmlPath) && Array.from(coming).some((path) => card.htmlPath.endsWith(`/${path}`));
onNews((what) => {
  if (!what.has("board")) return;
  for (const card of state.cards) {
    const node = state.cardDom.get(card.id), hide = coming.size > 0 && isComing(card);
    if (node && (node.style.visibility === "hidden") !== hide) node.style.visibility = hide ? "hidden" : "";
  }
});

function duplicate(ids) {
  if (READ_ONLY || !ids.length) return;
  const project = state.project;
  return oneByOne(async () => {
    await flushNudge();
    await state.editQueue; // the copy is of the design with its last edit
    const cards = ids.map(getCard).filter(Boolean).map((card) => ({ ...card, w: Math.max(card.w || 160, 1), h: Math.max(card.h || 80, 1) }));
    if (!cards.length || state.project !== project) return;
    const [dx, dy] = stepFor(cards), made = [];
    let why = null;
    if (cards.length > 3) kit.say(`Duplicating ${plural(cards.length)}…`, { duration: 60000 });
    await inTurns(cards, TOGETHER, async (card) => {
      try {
        made.push(await copyOf(card, dx, dy, project));
      } catch (err) {
        why = err;
      }
    });
    if (state.project !== project) return;
    const failed = cards.length - made.length;
    if (!made.length) return void kit.say(`Nothing was duplicated. ${whyNot(why)}`, { error: true });
    exitArtboardEdit({ silent: true });
    const undo = kit.did({ added: made.map((card) => card.id) });
    choose(made.map((card) => card.id));
    renderBoard();
    bringIntoView(cards.concat(made), made);
    if (failed) kit.say(`Duplicated ${made.length} of ${cards.length}. ${failed} failed: ${whyNot(why)}`, { error: true, undo });
    else kit.say(cards.length === 1 ? `Duplicated ${cardLabel(cards[0])}` : `Duplicated ${plural(cards.length)}`, { undo });
  });
}
function bringIntoView(all, made) {
  const { x, y, z } = state.camera, { width, height } = dom.viewport.getBoundingClientRect();
  const isIn = (c) => c.x * z + x >= 0 && c.y * z + y >= 0 && (c.x + c.w) * z + x <= width && (c.y + c.h) * z + y <= height - MARGINS.bottom / 2;
  if (!made.every(isIn)) animateCameraTo(computeFitCamera(all), 280);
}
kit.duplicate = duplicate;
duplicateCard = (card) => duplicate([card.id]);
duplicateActiveArtboard = () => duplicate([state.edit.cardId].filter(Boolean));

// ----- download ---------------------------------------------------------------------------

const hasPicture = (card) => card.kind === "artboard" || card.kind === "image";
const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i += 1) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function crcOf(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}
/** Little-endian: [value, bytes] each. */
function record(...fields) {
  const out = new DataView(new ArrayBuffer(fields.reduce((sum, [, size]) => sum + size, 0)));
  let at = 0;
  for (const [value, size] of fields) {
    if (size === 2) out.setUint16(at, value, true);
    else out.setUint32(at, value, true);
    at += size;
  }
  return out.buffer;
}

/** A ZIP without compression, as pictures are compressed already. `add` takes one file after the other; only Blobs are kept, which the browser may put on the disk. */
function zipFile() {
  const now = new Date(), parts = [], list = [];
  const when = [[(now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1), 2], [((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(), 2]];
  let size = 0, listSize = 0;
  return {
    async add(name, blob) {
      if (size + blob.size > 0xf0000000) throw new Error("Together they are larger than 4 GB. Choose fewer.");
      const title = new TextEncoder().encode(name), crc = crcOf(new Uint8Array(await blob.arrayBuffer()));
      const about = [[20, 2], [0x0800, 2], [0, 2], ...when, [crc, 4], [blob.size, 4], [blob.size, 4], [title.length, 2], [0, 2]]; // 0x0800: the name is UTF-8
      parts.push(new Blob([record([0x04034b50, 4], ...about), title]), blob);
      // As if made on Unix, a plain file: else `unzip` on a Mac reads the names as those of old DOS.
      list.push(record([0x02014b50, 4], [0x0314, 2], ...about, [0, 2], [0, 2], [0, 2], [0x81a40000, 4], [size, 4]), title);
      size += 30 + title.length + blob.size;
      listSize += 46 + title.length;
    },
    end: () => new Blob([...parts, ...list, record([0x06054b50, 4], [0, 2], [0, 2], [list.length / 2, 2], [list.length / 2, 2], [listSize, 4], [size, 4], [0, 2])], { type: "application/zip" }),
  };
}

/** Names that every system can write, each only once. */
function fileNames() {
  const taken = new Set();
  return (card) => {
    const own = card.kind === "image" ? (basename(card.image).match(PICTURE_FILE) || [])[1] : null, end = (own || "png").toLowerCase();
    let name = Array.from(cardLabel(card).normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._-]+/gu, "-")).slice(0, 60).join("").replace(/^[. ]+|[. ]+$/g, "") || "design";
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `_${name}`;
    let full = `${name}.${end}`;
    for (let n = 2; taken.has(full.toLowerCase()); n += 1) full = `${name} ${n}.${end}`;
    taken.add(full.toLowerCase());
    return full;
  };
}

let loading = ""; // "2 of 5" while files are being fetched
/** Saves one picture and says when it had to be smaller than asked. */
kit.savePicture = async (card) => {
  const { blob, less } = await pictureOf(card), link = kit.el("a", { href: URL.createObjectURL(blob), download: fileNames()(card) });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  return less;
};

async function download(ids) {
  const cards = ids.map(getCard).filter((card) => card && hasPicture(card)).map((card) => ({ ...card }));
  if (!cards.length || loading) return;
  if (cards.length === 1) return downloadPicture(cards[0]);
  const zip = zipFile(), nameOf = fileNames();
  let done = 0, smaller = 0, why = null;
  try {
    for (const [i, card] of cards.entries()) {
      loading = `${i + 1} of ${cards.length}`;
      kit.showBar();
      kit.say(`Downloading ${loading}…`, { duration: 60000 });
      try {
        const { blob, less } = await pictureOf(card);
        await zip.add(nameOf(card), blob);
        done += 1;
        if (less) smaller += 1;
      } catch (err) {
        why = err;
      }
    }
    const because = why ? (why instanceof TypeError ? "The server could not be reached." : why.message.replace(/\.?$/, ".")) : "";
    if (!done) return void kit.say(`Nothing was downloaded. ${because}`, { error: true });
    const link = kit.el("a", { href: URL.createObjectURL(zip.end()), download: `${plural(done, "design")}.zip` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    if (why) kit.say(`Downloaded ${done} of ${cards.length}. ${cards.length - done} failed: ${because}`, { error: true });
    else kit.say(`Downloaded ${plural(done, "picture")}${smaller ? `, ${smaller} smaller than usual as they are heavy to draw` : ""}`);
  } finally {
    loading = "";
    kit.showBar();
  }
}
kit.download = download;

// ----- the name of a design or a picture, typed where it stands ----------------------------

let naming = null, namesOnTheWay = 0, namesRefused = 0; // { id, box, strip, was, over }
/** False when the name is not where one can type: the window asks then. */
function startNaming(card) {
  const strip = state.cardDom.get(card.id)?.querySelector(".card-title-strip"), name = strip?.querySelector(".card-title-text");
  if (READ_ONLY || !name) return false;
  if (naming) endNaming(true);
  const { left, top, right, bottom } = strip.getBoundingClientRect();
  const isCovered = ["lk-left", "lk-right", "lk-bar"].some((id) => {
    const bar = document.getElementById(id)?.getBoundingClientRect();
    return bar && bar.width > 0 && left < bar.right && Math.min(right, left + 160) > bar.left && top < bar.bottom && bottom > bar.top;
  });
  // The keyboard of a phone comes over the lower half.
  const lowest = window.innerHeight * (matchMedia("(pointer: coarse)").matches ? 0.5 : 1);
  if (isCovered || top < 0 || bottom > lowest || left < 0 || left > window.innerWidth - 100) return false;
  const was = name.textContent, box = kit.el("span", { class: "lk-naming", role: "textbox", "aria-label": "Name", spellcheck: "false" }, was);
  try {
    box.contentEditable = "plaintext-only";
  } catch (_) {
    box.contentEditable = "true"; // an older browser; only its text is read
  }
  strip.classList.add("is-naming");
  name.after(box);
  const mine = (naming = { id: card.id, box, strip, was });
  box.addEventListener("pointerdown", (e) => e.stopPropagation()); // moves the caret, not the design
  box.addEventListener("blur", () => naming === mine && document.activeElement !== box && endNaming(true)); // not when only another window comes in front
  box.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229 || !["Enter", "Escape", "Tab"].includes(e.key)) return;
    e.preventDefault();
    endNaming(e.key !== "Escape");
    focusViewport();
  });
  box.addEventListener("beforeinput", (e) => {
    if (e.inputType !== "insertParagraph" && e.inputType !== "insertLineBreak") return;
    e.preventDefault(); // Enter of some phone keyboards
    if (!e.isComposing) endNaming(true);
  });
  box.focus({ preventScroll: true });
  getSelection().selectAllChildren(box);
  return true;
}

function endNaming(save) {
  const { id, box, strip, was } = naming;
  naming = null;
  const title = box.textContent.replace(/\s+/g, " ").trim(), card = getCard(id), project = state.project;
  box.remove();
  strip.classList.remove("is-naming");
  if (!save || !title || title === was || !card) return;
  const from = { title: card.title || "" };
  const show = (next) => {
    const now = getCard(id), el = state.cardDom.get(id);
    if (!now || state.project !== project) return;
    now.title = next;
    if (el) updateCardContent(el, now);
  };
  show(title);
  namesOnTheWay += 1;
  oneByOne(async () => {
    try {
      await apiPost("card.update", { id, title }, project);
      if (state.project === project) kit.did({ changed: [{ id, from, to: { title } }] });
    } catch (err) {
      namesRefused += 1;
      if (getCard(id)?.title === title) show(from.title);
      kit.say(`The name was not saved. ${whyNot(err)}`, { error: true });
    } finally {
      namesOnTheWay -= 1;
    }
  });
}
/** Before the page goes: what is typed is sent, and waited for. */
kit.namesSaved = () => {
  if (naming) endNaming(true);
  return turn;
};
kit.namesLeft = () => namesOnTheWay;
kit.namesRefused = () => namesRefused;
window.addEventListener("beforeunload", (e) => {
  if (!namesOnTheWay && !(naming && naming.box.textContent !== naming.was)) return;
  e.preventDefault();
  e.returnValue = "";
});

const askForName = openRenameModal;
openRenameModal = (card) => startNaming(card) || askForName(card);

if (!READ_ONLY) {
  let press = null, last = null, justOpened = false; // { id, x, y, time }
  window.addEventListener("pointerdown", (e) => {
    justOpened = false;
    if (naming && !naming.box.contains(e.target)) endNaming(true);
    const isPress = e.isPrimary && e.button === 0 && !e.shiftKey && state.tool === "select" && !state.spaceDown && !e.target.closest?.(".lk-naming, .lk-pop, #lk-bar, #lk-left, #lk-right");
    // The first click may move the board a little, to keep the design above the bar: then the second one is meant for the same name.
    const isAgain = last && e.timeStamp - last.time < 400 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 28;
    const id = isPress && (isAgain ? last.id : e.target.closest?.(".card-title-strip")?.closest(".card")?.dataset.cardId);
    press = id ? { id, x: e.clientX, y: e.clientY } : null;
    kit.onName = Boolean(id);
    if (!press) last = null;
  }, true);
  window.addEventListener("pointercancel", () => (press = last = null), true);
  window.addEventListener("pointerup", (e) => {
    const one = press, before = last;
    press = last = null;
    if (!one?.id || !e.isPrimary || Math.hypot(e.clientX - one.x, e.clientY - one.y) > 5) return;
    if (!before || before.id !== one.id || e.timeStamp - before.time > 600 || Math.hypot(e.clientX - before.x, e.clientY - before.y) > 28) return void (last = { ...one, time: e.timeStamp });
    one.isSecond = true;
    press = one;
  }, true);
  window.addEventListener("pointerup", () => {
    const one = press;
    press = null;
    const card = one?.isSecond && getCard(one.id);
    if (!card) return;
    openRenameModal(card);
    justOpened = Boolean(naming);
  });
  // After a tap the browser still sends the mouse's events, which would take the focus away again or put a caret into the chosen name.
  window.addEventListener("mousedown", (e) => {
    if (justOpened) e.preventDefault();
    justOpened = false;
  }, true);
}

// ----- Download: what comes ------------------------------------------------

kit.icon.add("asPng", "<rect x='3.5' y='5' width='17' height='14' rx='2.5'/><path d='M4 16.500l4.500-4.500 3.500 3.500 2.500-2.500 5.500 5'/><circle cx='15.500' cy='9.300' r='1.200'/>");
kit.icon.add("asPdf", "<path d='M13.500 3.500H7.500a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8.500zM13.500 3.500v5h5'/><path d='M9 12.500h6M9 16h4'/>");
/** Buttons that give a file. The drawing says what comes, an arrow under the pointer that it comes to you, then a ring while it is made and a tick. */
kit.downloads = (...choices) => {
  for (const btn of choices) {
    const face = kit.el("i", { class: "lk-get-face", "aria-hidden": "true" });
    btn.querySelector("svg").replaceWith(face);
    face.append(kit.icon(btn.dataset.gives, 20), kit.icon("down", 20), kit.el("i", { class: "lk-get-ring" }), kit.icon("check", 20));
    btn.says = (now) => { // "making", "made" or nothing
      if (now) btn.dataset.now = now;
      else delete btn.dataset.now;
    };
  }
  return kit.el("div", { class: "lk-get", role: "group", "aria-label": "Download" }, ...choices);
};

// ----- the bar and the menu ---------------------------------------------------------------

const exportPdf = kit.exportPdf = () => {
  openModal("pdf");
  // The window starts with all; who chose some means those.
  if (!dom.pdfScopeField.classList.contains("is-hidden")) dom.inputPdfScope.value = "selected";
};

kit.addBar({
  name: "several",
  rank: 20,
  when: () => (!state.edit.cardId && state.selectedIds.size > 1 ? "several" : null),
  build(row) {
    const many = kit.el("b"), count = kit.el("span", { class: "lk-count" }, many, kit.el("span", {}, " selected"));
    const words = (label, icon, more) => kit.button({ label, icon, words: true, "aria-label": label, "data-tip": label, ...more });
    const copy = kit.button({ label: "Duplicate", icon: "copy", key: "⌘D", run: () => duplicate(chosen()) });
    const get = words("Download", "asPng", { "data-gives": "asPng", run: () => download(chosen()) });
    const pdf = words("PDF", "asPdf", { "data-gives": "asPdf", "aria-label": "Download PDF", "data-tip": "Download PDF", run: exportPdf });
    const bin = kit.button({ label: "Delete", icon: "bin", key: "⌫", run: () => deleteSelectedCards() });
    const both = kit.downloads(get, pdf);
    row.append(kit.row(count, copy, both, bin));
    const says = get.querySelector(":scope > span");
    return () => {
      const cards = chosen().map(getCard);
      setText(many, String(cards.length));
      const png = cards.every((card) => card.kind !== "image"); // a picture comes as the file it is
      setText(says, loading || (png ? "PNG" : "Download"));
      for (const one of ["aria-label", "data-tip"]) get.setAttribute(one, png ? "Download PNG" : "Download");
      get.says(loading && "making");
      get.setAttribute("aria-disabled", String(Boolean(loading) || !cards.some(hasPicture)));
      pdf.hidden = !cards.some((card) => card.kind === "artboard");
    };
  },
});

severalMenu = (n) => {
  const cards = chosen().map(getCard);
  return [
    ["Duplicate", () => duplicate(chosen()), "⌘D"],
    cards.some(hasPicture) && ["Download pictures", () => download(chosen())],
    cards.some((card) => card.kind === "artboard") && ["Download PDF…", exportPdf],
    null,
    [`Delete ${n} cards`, () => deleteSelectedCards(), "⌫", "danger"],
  ];
};
const plainBoardMenu = boardMenu;
boardMenu = (at) => plainBoardMenu(at).concat([kit.canRedo() && ["Redo", kit.redo, "⇧⌘Z"]]);

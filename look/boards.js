// Section 7 (Boards and sharing) and F11 (You) of the new look: the board's name and list, Share, and You.
// It runs inside app.js, after bindEvents() and before the board loads, so it uses the page's own functions and state.
const el = kit.el, icon = kit.icon;
icon.add("person", "<circle cx='12' cy='8' r='3.5'/><path d='M5 20c.8-4 3.4-6 7-6s6.2 2 7 6'/>");
icon.add("share", "<path d='M8.500 9.500H7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7a2 2 0 0 0-2-2h-1.500M12 14.500v-11M8.500 6.700L12 3.200l3.500 3.500'/>");

const STORE_BOARDS = "napkin_canvas_look_boards";
const STORE_SHARES = "napkin_canvas_look_shares";
const BOARD_ASK = "This board still has changes that are not saved. Wait a moment, then try again.";

const params = () => new URLSearchParams(window.location.search);
const currentId = () => state.board || params().get("board") || (boards.find((b) => b.yours) || {}).id || "";

function readBoardsCache() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_BOARDS) || "null");
    if (Array.isArray(saved)) return saved.filter((b) => b && typeof b.id === "string" && typeof b.name === "string");
  } catch (_) {}
  return [];
}
function saveBoardsCache() {
  try {
    localStorage.setItem(STORE_BOARDS, JSON.stringify(boards));
  } catch (_) {}
}
let boards = readBoardsCache();
function cachedName(id) {
  const found = boards.find((b) => b.id === id);
  return found ? found.name : "";
}

function readShares() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_SHARES) || "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved;
  } catch (_) {}
  return {};
}
function writeShares(all) {
  try {
    localStorage.setItem(STORE_SHARES, JSON.stringify(all));
  } catch (_) {}
}
function storedShare(boardId) {
  const one = readShares()[boardId];
  return one && typeof one.id === "string" && typeof one.url === "string" ? one : null;
}
function rememberShare(boardId, one) {
  const all = readShares();
  if (one) all[boardId] = one;
  else delete all[boardId];
  writeShares(all);
}

const pending = new Map(); // board id -> { board, index, timer, committing }, a delete waiting out its 7 seconds
let boardName = "";
let nameAsked = false;
let leaving = false;
let creating = false;
let listUi = null;
let shareUi = null;
let meUi = null;
let cover = null;
let renameOp = null;

// ----- the board's name, top left --------------------------------------------------------

let boardNameEl = null, boardPill = null;
if (READ_ONLY) {
  boardNameEl = el("span", { class: "lk-board-name" }, "");
  boardPill = el("div", { class: "lk-board-pill" }, boardNameEl);
  kit.left.append(boardPill);
} else {
  boardNameEl = el("span", { class: "lk-board-name" }, "");
  const button = kit.button({ label: "Boards", face: boardNameEl, opens: true, run: openBoardList });
  button.classList.add("lk-board-btn");
  button.append(icon("chev", 20));
  kit.left.append(button);
}
function renderBoardName() {
  const fromCache = cachedName(currentId());
  const shown = boardName || fromCache;
  if (READ_ONLY) {
    boardPill.hidden = !shown;
    boardNameEl.textContent = shown || "";
  } else {
    boardNameEl.textContent = shown || "Board";
  }
}
renderBoardName();

async function askBoardName() {
  if (nameAsked) return;
  nameAsked = true;
  try {
    const me = await apiGet(onBoard("/api/auth/me"));
    if (me && typeof me.boardName === "string" && me.boardName) {
      boardName = me.boardName;
      renderBoardName();
    }
  } catch (_) {
    nameAsked = false;
  }
}

// ----- another board: a normal page load, after edits are saved ---------------------------
// A new page, so that nothing of one board can get into another. The browser keeps the old one on the screen until the new board is there, and the bars
// stay where they are. Where it cannot do that, the board's colour closes over the page.

const root = document.documentElement, canHold = "PageRevealEvent" in window && CSS.supports("view-transition-name", "a");
const HOLD_MS = 1500, PICTURES_MS = 400;
const allowHold = el("style", {}, "@view-transition { navigation: auto }"); // only for this way from page to page
const hold = (on) => {
  root.classList.toggle("lk-moving", on);
  if (on) document.head.append(allowHold);
  else allowHold.remove();
};
const pause = (ms) => new Promise((go) => setTimeout(go, ms));
async function boardIsThere() {
  const until = performance.now() + HOLD_MS;
  while (!state.boardReady && !state.loadError && dom.authScreen.classList.contains("is-hidden") && performance.now() < until) await pause(16);
  const pictures = () => Array.from(dom.layerCards.querySelectorAll("img")).every((img) => img.complete);
  const last = performance.now() + PICTURES_MS;
  do await pause(32);
  while (!pictures() && performance.now() < last);
}
if (canHold) {
  hold(true);
  window.addEventListener("pagereveal", async ({ viewTransition: way }) => {
    if (!way) return hold(false);
    way.finished.finally(() => hold(false));
    try {
      await way.ready;
    } catch (_) {
      return;
    }
    for (const type of ["pointerdown", "keydown"]) window.addEventListener(type, () => way.skipTransition(), { capture: true, once: true }); // does not wait when the person does not
    const on = (part, name, frames, duration) => root.animate(frames, { pseudoElement: `::view-transition-${part}(${name})`, duration, easing: "ease-out", fill: "both" });
    const names = ["root", "lk-right", "lk-zoom"], stay = names.flatMap((name) => [on("old", name, { opacity: [1, 1] }, 60000), ...(name === "root" ? [] : [on("new", name, { opacity: [0, 0] }, 60000)])]);
    await boardIsThere();
    const ms = kit.calm() ? 1 : 180;
    for (const name of names) on("old", name, { opacity: [1, 0] }, ms), name !== "root" && on("new", name, { opacity: [0, 1] }, ms);
    for (const one of stay) one.cancel();
  }, { once: true });
  // What was open does not stand still on the old picture.
  window.addEventListener("pageswap", (e) => e.viewTransition && document.querySelectorAll(".lk-pop, #lk-tip").forEach((node) => node.remove()));
  window.addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    hold(false);
    if (cover) cover.style.pointerEvents = "";
  });
}

function coverNow() {
  if (!cover) {
    cover = el("div", { id: "lk-cover", "aria-hidden": "true" });
    document.body.append(cover);
  }
  return cover;
}

async function leaveToBoard(id, { force = false } = {}) {
  if (!id || id === currentId() || leaving) return;
  leaving = true;
  if (!force) {
    // What is still being typed, moved or patched belongs to this board; finish it before the board changes.
    closeInlineText(true);
    await flushNudge();
    await state.editQueue;
    if (kit.namesSaved) {
      const refused = kit.namesRefused();
      await Promise.race([kit.namesSaved(), new Promise((go) => setTimeout(go, 5000))]);
      if (kit.namesRefused() !== refused) return void (leaving = false); // its message stays to be read
    }
    if (kit.settled) await Promise.race([kit.settled(), new Promise((go) => setTimeout(go, 5000))]);
    if ((await kit.notesLeft()) > 0 || state.unsaved.size > 0 || (kit.namesLeft && kit.namesLeft() > 0) || (kit.textLeft && kit.textLeft())) {
      leaving = false;
      kit.say(BOARD_ASK, { error: true });
      return;
    }
  } else {
    // The board is already gone on the server (it was just deleted): nothing left to write to it.
    closeInlineText(false);
  }
  kit.closePopup();
  // Their message with Undo goes with this page, and a deleted board must not come back on the next one.
  for (const id of Array.from(pending.keys())) await commitDelete(id);
  const url = new URL(window.location.href);
  url.searchParams.set("board", id);
  url.searchParams.delete("project");
  const sheet = coverNow();
  sheet.style.pointerEvents = "auto"; // nothing may be begun here any more
  if (canHold || kit.calm()) {
    if (canHold) hold(true);
    sheet.style.cursor = "progress";
    setTimeout(() => (sheet.style.pointerEvents = ""), 5000); // stopped by the person: the page is theirs again
    window.location.assign(url.toString());
    leaving = false;
    return;
  }
  const fade = sheet.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 130, easing: kit.EASE, fill: "both" });
  kit.after(fade, () => window.location.assign(url.toString()));
}

// ----- the board list --------------------------------------------------------------------

const projectHome = dom.projectSelect && dom.btnNewProject ? { parent: dom.projectSelect.parentElement, next: dom.projectSelect.nextSibling } : null;
if (!READ_ONLY && dom.btnNewProject && !dom.btnNewProject.querySelector(".lk-n")) {
  dom.btnNewProject.append(el("span", { class: "lk-n" }, "New project"));
  dom.btnNewProject.addEventListener("click", () => {
    if (listUi) kit.closePopup();
  });
}
if (!READ_ONLY && dom.projectSelect) {
  dom.projectSelect.addEventListener("change", () => {
    if (listUi) kit.closePopup();
  });
}

function hueOf(text) {
  let hash = 0;
  for (const char of String(text || "")) hash = (hash * 31 + char.codePointAt(0)) % 360000;
  return hash % 360;
}

// The small pictures: this browser keeps one of each board it has shown, so the list never wakes a board for them.
const STORE_PICTURES = "napkin_canvas_look_pictures";
function readPictures() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_PICTURES) || "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved;
  } catch (_) {}
  return {};
}
let pictures = readPictures();
function writePictures() {
  try {
    localStorage.setItem(STORE_PICTURES, JSON.stringify(pictures));
  } catch (_) {} // full: letters do as well
}
/** The first design that is drawn on the screen, from its top. */
function takePicture() {
  const id = currentId();
  if (READ_ONLY || !id) return;
  for (const card of state.cards) {
    if (card.kind !== "artboard") continue;
    const img = document.querySelector(`#stage [data-card-id="${CSS.escape(card.id)}"] img`);
    if (!img || !img.complete || !img.naturalWidth) continue;
    const canvas = el("canvas", { width: 136, height: 84 }), pen = canvas.getContext("2d");
    const scale = Math.max(136 / img.naturalWidth, 84 / img.naturalHeight), w = img.naturalWidth * scale;
    pen.imageSmoothingQuality = "high";
    try {
      pen.drawImage(img, (136 - w) / 2, 0, w, img.naturalHeight * scale);
      pictures = readPictures(); // another tab may have added its own
      pictures[id] = canvas.toDataURL("image/jpeg", 0.8);
      writePictures();
    } catch (_) {}
    return;
  }
}
if (!READ_ONLY) window.addEventListener("pagehide", takePicture);
// Signed out in another tab: this one leaves nothing behind either.
window.addEventListener("storage", (e) => {
  if (e.key !== STORE_BOARDS || e.newValue !== null) return;
  pictures = {};
  window.removeEventListener("pagehide", takePicture);
});

function thumbOf(board) {
  const picture = pictures[board.id];
  if (typeof picture === "string" && picture.startsWith("data:image/")) {
    return el("span", { class: "lk-mini lk-mini-pic", "aria-hidden": "true" }, el("img", { src: picture, alt: "", draggable: "false" }));
  }
  const name = String(board.name || "").trim();
  const letter = (name[0] || "?").toUpperCase();
  return el("span", { class: "lk-mini lk-letter", "aria-hidden": "true", style: `--lk-h:${hueOf(board.id || name)}` }, letter);
}

function updateFoot(foot) {
  const multi = state.projects.length > 1;
  foot.querySelector(".lk-foot-label").hidden = !multi;
  dom.projectSelect.hidden = !multi;
  foot.classList.toggle("is-single", !multi);
}

function openBoardList(by) {
  if (READ_ONLY) return;
  if (kit.isOpen(by)) return void kit.closePopup(); // before its rows are taken for a new one
  const find = el("input", {
    type: "search",
    class: "lk-find",
    placeholder: "Find a board",
    "aria-label": "Find a board",
    autocomplete: "off",
    spellcheck: "false",
  });
  const add = el("button", { type: "button", class: "lk-plus", "aria-label": "New board" }, icon("plus", 20), el("span", {}, "New"));
  const head = el("div", { class: "lk-head" }, find, add);
  const listEl = el("div", { class: "lk-list", role: "listbox", "aria-label": "Boards" });
  const foot = el("div", { class: "lk-board-foot" }, el("span", { class: "lk-foot-label" }, "Project"), dom.projectSelect, dom.btnNewProject);
  const box = el("div", { class: "lk-boardbox" }, head, listEl, foot);

  const node = kit.popup(by, box, {
    down: true,
    label: "Boards",
    className: "lk-boards-pop",
    closed: () => {
      if (renameOp) finishRename(renameOp, true);
      restoreProjectControls();
      listUi = null;
    },
  });
  if (!node) return;

  takePicture();
  listUi = { by, node, find, listEl, foot, add, atId: "", loading: false, scrollToCurrent: true };
  if (projectHome) {
    foot.insertBefore(dom.projectSelect, dom.btnNewProject);
  }
  updateFoot(foot);
  renderList();
  renderListLoading();

  add.addEventListener("click", () => createBoard(find.value.trim()));
  find.addEventListener("input", () => {
    cancelConfirm();
    renderList({ resetScroll: true });
  });
  find.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const rows = Array.from(listEl.querySelectorAll(".lk-opt[data-id]"));
      if (!rows.length) return;
      const at = rows.findIndex((row) => row.classList.contains("is-at"));
      const down = e.key === "ArrowDown";
      const next = at < 0 ? rows[down ? 0 : rows.length - 1] : rows[(at + (down ? 1 : -1) + rows.length) % rows.length];
      markAt(rows, next);
      next.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const at = listEl.querySelector(".lk-opt.is-at .lk-open");
      if (at) at.click();
      else if (find.value.trim()) createBoard(find.value.trim());
    }
  });

  kit.placePopup();
  // The list may be refreshed once more before its layout is done; keep asking for the current row until then.
  setTimeout(() => { if (listUi && listUi.node.isConnected) scrollToCurrent(); }, 0);
  requestAnimationFrame(() => { if (listUi && listUi.node.isConnected) scrollToCurrent(); });
  if (window.matchMedia("(hover: hover)").matches) find.focus({ preventScroll: true });

  refreshBoards();
}

/** The page's own buttons go home when a menu closes; a copy stays until it is gone, or the other rows would jump. */
function leaveCopy(...all) {
  for (const one of all) {
    if (!one || !one.closest(".lk-pop")) continue;
    const copy = one.cloneNode(true), theirs = [copy, ...copy.querySelectorAll("*")];
    // Two with one id would be wrong, and the styles go by the id: it gets them written on it.
    [one, ...one.querySelectorAll("*")].forEach((from, i) => {
      const style = getComputedStyle(from);
      for (const name of style) theirs[i].style.setProperty(name, style.getPropertyValue(name));
      theirs[i].removeAttribute("id");
    });
    if (one.matches("select")) copy.value = one.value;
    one.before(copy);
  }
}

function restoreProjectControls() {
  if (!projectHome || !dom.projectSelect) return;
  leaveCopy(dom.projectSelect, dom.btnNewProject);
  const parent = projectHome.parent;
  if (dom.projectSelect.parentElement !== parent || dom.btnNewProject.parentElement !== parent) {
    if (projectHome.next && projectHome.next.parentElement === parent) parent.insertBefore(dom.projectSelect, projectHome.next);
    else parent.append(dom.projectSelect);
    parent.append(dom.btnNewProject);
  }
}

async function refreshBoards() {
  const ui = listUi;
  if (!ui || ui.loading) return;
  ui.loading = true;
  try {
    const res = await apiPost("boards.list", { plain: true });
    if (Array.isArray(res.boards)) {
      boards = res.boards.map((b) => ({ id: b.id, name: b.name, inFront: Boolean(b.inFront), yours: Boolean(b.yours) }));
      // One deleted elsewhere is no longer waiting for its turn here.
      for (const [id, one] of Array.from(pending)) {
        if (!boards.some((b) => b.id === id)) {
          clearTimeout(one.timer);
          pending.delete(id);
        }
      }
      saveBoardsCache();
      const gone = Object.keys(pictures).filter((id) => !boards.some((b) => b.id === id));
      for (const id of gone) delete pictures[id];
      if (gone.length) writePictures();
      const mine = boards.find((b) => b.id === currentId() || b.yours);
      if (mine && !boardName) {
        boardName = mine.name;
        renderBoardName();
      }
    }
  } catch (err) {
    if (!boards.length) ui.error = err && err.message ? err.message : "Could not read the boards";
  }
  ui.loading = false;
  if (listUi === ui && ui.node.isConnected) {
    // Not under somebody's hands: a name being typed or a question that is open would go.
    if (renameOp || ui.listEl.querySelector(".is-ask")) return void (ui.late = true);
    kit.grow(() => renderList());
    requestAnimationFrame(() => { if (listUi === ui && ui.node.isConnected) scrollToCurrent(); });
  }
}

function renderListLoading() {
  if (!listUi || !listUi.node.isConnected) return;
  if (boards.length) return;
  const line = el("div", { class: "lk-board-empty", role: "status" }, listUi.error || "Loading boards…");
  listUi.listEl.append(line);
}

function markAt(rows, row) {
  for (const one of rows) one.classList.toggle("is-at", one === row);
  if (listUi) listUi.atId = row ? row.dataset.id : "";
}

function scrollToCurrent() {
  if (!listUi) return;
  const listEl = listUi.listEl;
  const target = listEl.querySelector('.lk-open[aria-current="true"]')?.closest(".lk-opt")
    || listEl.querySelector(".lk-opt.is-at");
  if (!target) return;
  const r = target.getBoundingClientRect(), lr = listEl.getBoundingClientRect();
  listEl.scrollTop = Math.max(0, listEl.scrollTop + (r.top - lr.top) - (listEl.clientHeight - r.height) / 2);
}

function renderList({ resetScroll = false } = {}) {
  if (!listUi || !listUi.node.isConnected) return;
  const { listEl, find } = listUi;
  const before = resetScroll ? 0 : listEl.scrollTop;
  const query = find.value.trim().toLowerCase();
  const visible = boards.filter((b) => !pending.has(b.id) && (!query || b.name.toLowerCase().includes(query)));
  const cur = currentId() || (boards.find((b) => b.yours) || {}).id || "";
  const multi = boards.filter((b) => !pending.has(b.id)).length > 1;
  const keepAt = listUi.atId && visible.some((b) => b.id === listUi.atId) && !resetScroll ? listUi.atId : "";
  const preferred = keepAt || (query ? "" : cur) || (visible[0] && visible[0].id) || "";
  listUi.atId = preferred;
  listEl.textContent = "";

  for (const b of visible) {
    const isCurrent = b.id === cur || b.yours;
    const row = el("div", {
      class: `lk-opt${b.id === preferred ? " is-at" : ""}${multi ? "" : " lk-no-bin"}`,
      role: "option",
      "aria-selected": isCurrent ? "true" : "false",
      "aria-label": b.name,
      "data-id": b.id,
    });
    const open = el(
      "button",
      {
        type: "button",
        class: "lk-open",
        "aria-current": isCurrent ? "true" : null,
        onclick: (e) => {
          e.stopPropagation();
          cancelConfirm();
          if (renameOp) finishRename(renameOp, true);
          openBoard(b.id);
        },
      },
      thumbOf(b),
      el("span", { class: "lk-n" }, b.name)
    );
    const rename = el(
      "button",
      {
        type: "button",
        class: "lk-del lk-ren",
        "aria-label": `Rename ${b.name}`,
        onclick: (e) => {
          e.stopPropagation();
          cancelConfirm();
          startRename(b, row);
        },
      },
      icon("pen", 20)
    );
    row.append(open, rename);
    if (multi) {
      const bin = el(
        "button",
        {
          type: "button",
          class: "lk-del lk-bin",
          "aria-label": `Delete ${b.name}`,
          onclick: (e) => {
            e.stopPropagation();
            startConfirm(b, row, bin);
          },
        },
        icon("bin", 20)
      );
      row.append(bin);
    }
    listEl.append(row);
  }

  if (!visible.length && boards.length) {
    const typed = find.value.trim();
    const label = typed ? `Create “${typed}”` : "New board";
    const row = el("div", { class: "lk-opt lk-new-opt", role: "option", "aria-label": label });
    const open = el(
      "button",
      {
        type: "button",
        class: "lk-open lk-new-row",
        onclick: (e) => {
          e.stopPropagation();
          createBoard(typed);
        },
      },
      el("span", { class: "lk-mini lk-new", "aria-hidden": "true" }, icon("plus", 20)),
      el("span", { class: "lk-n" }, label)
    );
    row.append(open);
    listEl.append(row);
  }
  if (!boards.length) renderListLoading();
  listEl.scrollTop = before;
  if (listUi.scrollToCurrent) {
    listUi.scrollToCurrent = false;
    requestAnimationFrame(() => { if (listUi && listUi.node.isConnected) scrollToCurrent(); });
    setTimeout(() => { if (listUi && listUi.node.isConnected) scrollToCurrent(); }, 40);
  }
  if (resetScroll) listEl.scrollTop = 0;
}

function drawLate() {
  setTimeout(() => {
    if (!listUi || !listUi.late || renameOp || listUi.listEl.querySelector(".is-ask")) return;
    listUi.late = false;
    renderList();
  }, 0);
}

function cancelConfirm() {
  if (!listUi || !listUi.node.isConnected) return;
  drawLate();
  for (const row of listUi.listEl.querySelectorAll(".lk-opt.is-ask")) {
    row.classList.remove("is-ask");
    row.querySelector(".lk-sure")?.remove();
  }
}

function startConfirm(b, row, binButton) {
  cancelConfirm();
  if (renameOp) finishRename(renameOp, true);
  row.classList.add("is-ask");
  const keep = el(
    "button",
    {
      type: "button",
      class: "lk-keep",
      onclick: (e) => {
        e.stopPropagation();
        cancelConfirm();
        if (binButton.isConnected) binButton.focus({ preventScroll: true });
      },
    },
    "Keep"
  );
  const yes = el(
    "button",
    {
      type: "button",
      class: "lk-yes",
      onclick: (e) => {
        e.stopPropagation();
        cancelConfirm();
        beginDelete(b);
      },
    },
    "Delete"
  );
  const sure = el("div", { class: "lk-sure", role: "group", "aria-label": `Delete ${b.name}?` }, yes, keep);
  row.append(sure);
  if (!kit.calm()) {
    kit.move(
      sure,
      [
        { clipPath: "inset(0 0 0 100% round 12px)", opacity: 0 },
        { opacity: 1, offset: 0.3 },
        { clipPath: "inset(0 0 0 0 round 12px)", opacity: 1 },
      ],
      260
    );
  }
  keep.focus({ preventScroll: true });
}

// Rename is inline in the row. The old name stays until the server says yes.
function startRename(b, row) {
  if (renameOp) finishRename(renameOp, true);
  cancelConfirm();
  const input = el("input", {
    type: "text",
    class: "lk-name-input",
    value: b.name,
    "aria-label": "Name of the board",
    "data-own-esc": "",
    autocomplete: "off",
    spellcheck: "false",
  });
  input.value = b.name;
  row.classList.add("is-renaming");
  row.append(input);
  const op = { id: b.id, board: b, row, input, original: b.name, done: false };
  renameOp = op;
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      finishRename(op, true);
      row.querySelector(".lk-ren")?.focus({ preventScroll: true });
    } else if (e.key === "Escape") {
      e.preventDefault();
      finishRename(op, false);
      row.querySelector(".lk-ren")?.focus({ preventScroll: true });
    }
  });
  input.addEventListener("blur", () => {
    setTimeout(() => {
      if (!op.done) finishRename(op, true);
    }, 0);
  });
  requestAnimationFrame(() => {
    if (!input.isConnected) return;
    input.focus();
    input.select();
  });
}

function cleanupRename(op) {
  if (renameOp === op) renameOp = null;
  op.input.remove();
  op.row.classList.remove("is-renaming", "is-busy");
  drawLate();
}

async function finishRename(op, save) {
  if (!op || op.done) return;
  op.done = true;
  const value = op.input.value.trim();
  if (!save || !value || value === op.original) {
    cleanupRename(op);
    return;
  }
  op.input.readOnly = true;
  op.row.classList.add("is-busy");
  try {
    const res = await apiPost("boards.rename", { board: op.id, name: value });
    const made = (res && res.board && res.board.name) || value;
    const found = boards.find((b) => b.id === op.id);
    if (found) found.name = made;
    saveBoardsCache();
    if (op.id === currentId() || (res && res.board && res.board.id === state.board)) {
      boardName = made;
      renderBoardName();
    }
    cleanupRename(op);
    renameRow(op.row, made);
  } catch (err) {
    cleanupRename(op);
    kit.say(err && err.message ? err.message : "Could not rename the board", { error: true });
  }
}

function renameRow(row, name) {
  row.setAttribute("aria-label", name);
  const label = row.querySelector(".lk-open .lk-n");
  if (label) label.textContent = name;
  const ren = row.querySelector(".lk-ren");
  if (ren) ren.setAttribute("aria-label", `Rename ${name}`);
  const bin = row.querySelector(".lk-bin");
  if (bin) bin.setAttribute("aria-label", `Delete ${name}`);
}

// New: the words in Find, else Untitled; a taken name gets 2, 3, ... as the server refuses it.
async function createBoard(typed) {
  if (creating) return;
  creating = true;
  if (listUi) listUi.add.disabled = true;
  const base = typed || "Untitled";
  let res = null;
  try {
    for (let n = 1; n <= 100; n += 1) {
      const name = n === 1 ? base : `${base} ${n}`;
      try {
        res = await apiPost("boards.create", { name });
        break;
      } catch (err) {
        if (err && err.status === 409 && n < 100) continue;
        throw err;
      }
    }
    const made = res && res.board;
    if (made && !boards.some((b) => b.id === made.id)) {
      boards.push({ id: made.id, name: made.name, inFront: Boolean(made.inFront), yours: false });
      saveBoardsCache();
    }
    creating = false;
    if (listUi) {
      listUi.add.disabled = false;
      renderList();
    }
    if (made) await leaveToBoard(made.id);
  } catch (err) {
    creating = false;
    if (listUi) listUi.add.disabled = false;
    kit.say(err && err.message ? err.message : "Could not make the board", { error: true });
  }
}

// Delete: nothing goes to the server before 7 seconds, nor while the message with Undo can still be read (the
// pointer on it stops its clock). So Undo always holds what it says, and closing the tab keeps the board.
// The board on the screen stays there until then too: the simplest order that can never lose a board is to
// wait out Undo, delete on the server, and only then move to the next board.
function beginDelete(b) {
  if (pending.has(b.id)) return;
  const index = boards.findIndex((x) => x.id === b.id);
  const one = { board: b, index, timer: 0, waited: false, gone: false, committing: false };
  pending.set(b.id, one);
  const go = () => one.waited && one.gone && pending.get(b.id) === one && commitDelete(b.id);
  one.timer = setTimeout(() => { one.waited = true; go(); }, 7000);
  if (listUi) renderList();
  kit.say(`${b.name} deleted`, { duration: 7000, undo: () => undoDelete(b.id), gone: () => { one.gone = true; go(); } });
}

function undoDelete(id) {
  const one = pending.get(id);
  if (!one || one.committing) return;
  clearTimeout(one.timer);
  pending.delete(id);
  if (listUi) renderList();
}

async function commitDelete(id) {
  const one = pending.get(id);
  if (!one || one.committing) return;
  one.committing = true;
  const b = one.board;
  const wasCurrent = b.id === currentId();
  try {
    await apiPost("boards.delete", { board: b.id });
    pending.delete(b.id);
    const at = boards.findIndex((x) => x.id === b.id);
    if (at >= 0) boards.splice(at, 1);
    saveBoardsCache();
    rememberShare(b.id, null);
    if (listUi) renderList();
    if (wasCurrent) {
      const available = boards.filter((x) => !pending.has(x.id));
      const next = available[Math.min(one.index, available.length - 1)] || null;
      if (next) await leaveToBoard(next.id, { force: true });
      else window.location.reload();
    }
  } catch (err) {
    pending.delete(b.id);
    if (listUi) renderList();
    kit.say(err && err.message ? err.message : "The board could not be deleted", { error: true });
  }
}

function openBoard(id) {
  if (!id || id === currentId()) {
    kit.closePopup();
    return;
  }
  leaveToBoard(id);
}

// ----- Share -----------------------------------------------------------------------------

const pdfHome = dom.btnPdf ? { parent: dom.btnPdf.parentElement, next: dom.btnPdf.nextSibling } : null;
if (dom.btnPdf) {
  const label = dom.btnPdf.querySelector("span");
  if (label) label.textContent = "Download PDF";
  dom.btnPdf.setAttribute("aria-label", "Download PDF");
  dom.btnPdf.addEventListener("click", () => {
    if (shareUi) kit.closePopup();
  });
}

async function resolveShareUrl() {
  const boardId = state.board || currentId();
  if (!boardId) throw new Error("There is no board to share");
  const stored = storedShare(boardId);
  const listed = await apiPost("share.list", {});
  const shares = Array.isArray(listed.shares) ? listed.shares : [];
  const active = shares.filter((s) => s.board === boardId && s.project === state.project);
  if (stored && active.some((s) => s.id === stored.id)) {
    if (shareUi) showTurnOff();
    return stored.url;
  }
  const made = await apiPost("share.create", { board: boardId });
  if (!made || !made.share || !made.url) throw new Error("The link was not made");
  rememberShare(boardId, { id: made.share.id, url: made.url, project: made.share.project || state.project });
  if (shareUi) showTurnOff();
  return made.url;
}

function openShare(by) {
  if (READ_ONLY) return;
  if (kit.isOpen(by)) return void kit.closePopup(); // before its rows are taken for a new one
  const rows = el("div", { class: "lk-share-main", role: "none" });
  const copy = el(
    "button",
    { type: "button", class: "lk-it", role: "menuitem", tabindex: "-1", "aria-label": "Copy view link" },
    icon("link", 20),
    el("span", { class: "lk-n" }, "Copy view link")
  );
  const turn = el(
    "button",
    { type: "button", class: "lk-it lk-danger-row", role: "menuitem", tabindex: "-1", "aria-label": "Turn off link", hidden: true },
    icon("x", 20),
    el("span", { class: "lk-n" }, "Turn off link")
  );
  const note = el("p", { class: "lk-share-note" }, "Visitors see the designs only. Notes are not shown.");
  const fieldWrap = el("div", { class: "lk-share-field", hidden: true });
  rows.append(copy, turn, note, fieldWrap);

  const question = el("p", {}, "Turn off every link for this board?");
  const cancel = el("button", { type: "button", class: "lk-keep" }, "Keep");
  const confirm = el("button", { type: "button", class: "lk-danger" }, "Turn off");
  const askBox = el("div", { class: "lk-share-confirm", hidden: true }, question, el("div", { class: "lk-confirm-row" }, cancel, confirm));
  const box = el("div", { class: "lk-sharebox" }, rows, askBox);

  const boardId = state.board || currentId();
  if (pdfHome) rows.insertBefore(dom.btnPdf, turn);
  turn.hidden = !readShares()[boardId]; // a link this page knows is there from the start
  const node = kit.popup(by, box, {
    down: true,
    label: "Share",
    className: "lk-share-pop",
    closed: () => {
      returnPdf();
      shareUi = null;
    },
  });
  if (!node) return void returnPdf();

  shareUi = { by, node, box, rows, copy, turn, fieldWrap, askBox, copying: false };
  dom.btnPdf.classList.add("lk-it");
  dom.btnPdf.setAttribute("role", "menuitem");
  dom.btnPdf.setAttribute("tabindex", "-1");
  kit.arrows(node, ".lk-it");
  kit.focusFirst(node);

  copy.addEventListener("click", () => copyViewLink());
  turn.addEventListener("click", () => {
    if (!shareUi) return;
    kit.grow(() => {
      rows.hidden = true;
      askBox.hidden = false;
    }, askBox);
    cancel.focus({ preventScroll: true });
  });
  cancel.addEventListener("click", () => {
    if (!shareUi) return;
    kit.grow(() => {
      askBox.hidden = true;
      rows.hidden = false;
    }, rows);
    turn.focus({ preventScroll: true });
  });
  confirm.addEventListener("click", () => withdrawAll(confirm));

  // Find out if this board has a link to turn off, without blocking the menu.
  const known = readShares()[boardId]?.id;
  apiPost("share.list", {})
    .then((res) => {
      if (!shareUi || shareUi.turn !== turn || !node.isConnected) return;
      const any = (Array.isArray(res.shares) ? res.shares : []).some((s) => s.board === boardId);
      if (any) return showTurnOff();
      // Somebody turned it off in another browser.
      if (shareUi.copying || !askBox.hidden || turn.hidden || readShares()[boardId]?.id !== known) return;
      rememberShare(boardId, null);
      if (document.activeElement === turn) copy.focus({ preventScroll: true });
      kit.grow(() => (turn.hidden = true));
    })
    .catch(() => {});
}

/** The board has a link now. Its row comes in under the others. */
function showTurnOff() {
  const { turn, askBox } = shareUi;
  if (turn.hidden && askBox.hidden) kit.grow(() => (turn.hidden = false), turn);
  else turn.hidden = false;
}

function returnPdf() {
  if (!dom.btnPdf) return;
  leaveCopy(dom.btnPdf);
  dom.btnPdf.classList.remove("lk-it");
  dom.btnPdf.removeAttribute("role");
  dom.btnPdf.removeAttribute("tabindex");
  if (pdfHome) {
    if (pdfHome.parent && pdfHome.next && pdfHome.next.parentElement === pdfHome.parent) pdfHome.parent.insertBefore(dom.btnPdf, pdfHome.next);
    else (pdfHome.parent || document.body).append(dom.btnPdf);
  }
}

async function copyViewLink() {
  if (shareUi && shareUi.copying) return;
  if (shareUi) shareUi.copying = true;
  let url = null;
  const urlP = resolveShareUrl().then((u) => {
    url = u;
    return u;
  });
  try {
    if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
      // Safari needs the item to be made inside the click, with a promise for the text.
      const blob = urlP.then((u) => new Blob([u], { type: "text/plain" }));
      const item = new ClipboardItem({ "text/plain": blob });
      await navigator.clipboard.write([item]);
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      url = await urlP;
      await navigator.clipboard.writeText(url);
    } else {
      url = await urlP;
      throw new Error("no clipboard");
    }
    if (shareUi) shareUi.copying = false;
    markCopied();
  } catch (err) {
    if (shareUi) shareUi.copying = false;
    if (url === null) {
      try {
        url = await urlP;
      } catch (reason) {
        kit.say(reason && reason.message ? reason.message : "Could not make a view link", { error: true });
        return;
      }
    }
    showLinkField(url);
  }
}

function markCopied() {
  if (!shareUi || !shareUi.node.isConnected) return;
  const { copy, node } = shareUi, mine = shareUi, tick = icon("check", 20), said = el("span", { class: "lk-n" }, "Copied");
  copy.replaceChildren(tick, said);
  kit.move(tick, [{ scale: 0.5, opacity: 0 }, { scale: 1, opacity: 1 }], 220);
  kit.move(said, [{ translate: "-4px 0", opacity: 0 }, { translate: "0 0", opacity: 1 }], 200, kit.EASE);
  showTurnOff();
  clearTimeout(mine.timer);
  mine.timer = setTimeout(() => {
    if (shareUi !== mine) return; // not one that was opened since
    // Somebody whose pointer is still in it may want the next row, or has a question to answer.
    if (!node.matches(":hover") && mine.askBox.hidden) return void kit.closePopup();
    const words = el("span", { class: "lk-n" }, "Copy view link"), sign = icon("link", 20);
    copy.replaceChildren(sign, words);
    for (const one of [sign, words]) kit.move(one, [{ opacity: 0 }, { opacity: 1 }], 200, "ease-out");
  }, 1400);
}

function showLinkField(url) {
  if (!shareUi || !shareUi.node.isConnected) return;
  const wrap = shareUi.fieldWrap;
  wrap.textContent = "";
  const field = el("input", {
    type: "text",
    class: "lk-link-field",
    "aria-label": "View link",
    readonly: true,
    spellcheck: "false",
  });
  field.value = url;
  wrap.append(el("p", { class: "lk-share-note" }, "The browser did not allow copying. Copy this link:"), field);
  requestAnimationFrame(() => {
    if (!field.isConnected) return;
    field.focus({ preventScroll: true });
    field.select();
  });
  field.addEventListener("focus", () => field.select());
  kit.grow(() => (wrap.hidden = false), wrap);
}

async function withdrawAll(button) {
  const boardId = state.board || currentId();
  if (!boardId) return;
  button.disabled = true;
  try {
    const res = await apiPost("share.list", {});
    const links = (Array.isArray(res.shares) ? res.shares : []).filter((s) => s.board === boardId);
    for (const link of links) await apiPost("share.withdraw", { id: link.id });
    rememberShare(boardId, null);
    kit.closePopup();
    kit.say("Link turned off");
  } catch (err) {
    button.disabled = false;
    kit.say(err && err.message ? err.message : "Could not turn off the link", { error: true });
  }
}

if (!READ_ONLY) {
  const shareButton = kit.button({ label: "Share", words: true, "aria-label": "Share", icon: "share", opens: true, run: openShare });
  shareButton.classList.add("lk-share-btn");
  kit.right.append(shareButton);
}

// ----- You -------------------------------------------------------------------------------

const avatar = el("span", { class: "lk-av" });
const meButton = kit.button({ label: "You", face: avatar, opens: true, run: openYou });
meButton.classList.add("lk-me");
kit.right.append(meButton);

function updateAvatar() {
  const name = state.agentName.trim();
  avatar.textContent = "";
  avatar.classList.toggle("is-empty", !name);
  if (name) avatar.textContent = name[0].toUpperCase();
  else avatar.append(icon("person", 24));
}
updateAvatar();

const themeHome = dom.btnTheme ? { parent: dom.btnTheme.parentElement, next: dom.btnTheme.nextSibling } : null;
const signoutHome = dom.btnSignout ? { parent: dom.btnSignout.parentElement, next: dom.btnSignout.nextSibling } : null;
let themeLabel = null;
if (dom.btnTheme) {
  themeLabel = el("span", { class: "lk-n" }, "");
  dom.btnTheme.append(themeLabel);
  dom.btnTheme.addEventListener("click", () => {
    if (meUi) kit.closePopup();
  });
}
if (dom.btnSignout) {
  const words = dom.btnSignout.textContent.trim() || "Sign out";
  dom.btnSignout.textContent = "";
  dom.btnSignout.append(icon("out", 20), el("span", { class: "lk-n" }, words));
  dom.btnSignout.addEventListener("click", () => {
    // Names, links and pictures of the boards do not stay behind on a shared computer.
    boards = [];
    pictures = {};
    window.removeEventListener("pagehide", takePicture);
    for (const key of [STORE_BOARDS, STORE_SHARES, STORE_PICTURES]) try { localStorage.removeItem(key); } catch (_) {}
    if (meUi) kit.closePopup();
  });
}

function themeWords() {
  return state.theme === "dark" ? "Light" : "Dark";
}
function updateThemeRow() {
  if (!themeLabel) return;
  const words = themeWords();
  themeLabel.textContent = words;
  if (meUi) dom.btnTheme.setAttribute("aria-label", words);
  else dom.btnTheme.setAttribute("aria-label", "Toggle theme");
}
updateThemeRow();

function takeControl(button, role = "menuitem") {
  button.classList.add("lk-it");
  button.setAttribute("role", role);
  button.setAttribute("tabindex", "-1");
}

function giveControl(button) {
  button.classList.remove("lk-it");
  button.removeAttribute("role");
  button.removeAttribute("tabindex");
}

function openYou(by) {
  if (kit.isOpen(by)) return void kit.closePopup(); // before its rows are taken for a new one
  const nameInput = el("input", {
    type: "text",
    class: "lk-name-input",
    placeholder: "Your name",
    "aria-label": "Your name",
    maxlength: "24",
    autocomplete: "off",
    spellcheck: "false",
  });
  nameInput.value = state.agentName || "";
  const nameRow = el("label", { class: "lk-name-row" }, icon("person", 20), nameInput);
  const box = el("div", { class: "lk-menu lk-usermenu", role: "menu", "aria-label": "You" });
  box.append(...(READ_ONLY ? [dom.btnTheme] : [dom.btnTheme, nameRow, dom.btnSignout])); // a visitor has no name and nothing to sign out of

  const node = kit.popup(by, box, {
    down: true,
    label: "You",
    className: "lk-you-pop",
    closed: () => {
      if (meUi) saveName(nameInput);
      leaveCopy(dom.btnTheme, dom.btnSignout);
      giveControl(dom.btnTheme);
      giveControl(dom.btnSignout);
      returnControl(dom.btnTheme, themeHome);
      returnControl(dom.btnSignout, signoutHome);
      updateThemeRow();
      meUi = null;
    },
  });
  if (!node) return;

  meUi = { by, node, box, nameInput };
  takeControl(dom.btnTheme);
  takeControl(dom.btnSignout);
  updateThemeRow();
  kit.arrows(node, ".lk-it");
  kit.focusFirst(node);

  nameInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      nameInput.blur();
    }
  });
  nameInput.addEventListener("input", () => {
    state.agentName = sanitizeAgentName(nameInput.value);
    try {
      localStorage.setItem(STORAGE_AGENT, state.agentName);
    } catch (_) {}
    updateAvatar();
  });
  nameInput.addEventListener("blur", () => {
    setTimeout(() => saveName(nameInput), 0);
  });
}

function saveName(input) {
  if (!input) return;
  const clean = sanitizeAgentName(input.value);
  if (input.value !== clean) input.value = clean;
  state.agentName = clean;
  try {
    localStorage.setItem(STORAGE_AGENT, clean);
  } catch (_) {}
  updateAvatar();
}

function returnControl(button, home) {
  if (!button) return;
  if (home) {
    if (home.parent && home.next && home.next.parentElement === home.parent) home.parent.insertBefore(button, home.next);
    else (home.parent || document.body).append(button);
  }
}

onNews((what) => {
  if (what.has("theme")) updateThemeRow();
  if (what.has("projects") && listUi && listUi.node.isConnected) updateFoot(listUi.foot);
  if (what.has("auth")) {
    if (READ_ONLY) {
      const fromStart = state.start && state.start.me && state.start.me.boardName;
      if (typeof fromStart === "string" && fromStart) {
        boardName = fromStart;
        renderBoardName();
      }
    } else if (state.auth.authenticated) askBoardName();
  }
  if (what.has("board") && READ_ONLY && state.start && state.start.me && state.start.me.boardName) {
    // Only there before the board takes `start` away.
    boardName = state.start.me.boardName;
    renderBoardName();
  }
  if (what.has("board") && !READ_ONLY && !boardName && state.auth.authenticated) askBoardName();
});

nameOfPdf = (name) => {
  const board = String(boardName || "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return board ? `${board}${/-(lossless|share)\.pdf$/.test(name) ? name.slice(name.lastIndexOf("-")) : ".pdf"}` : name;
};

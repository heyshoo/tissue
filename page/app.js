(() => {
  "use strict";

  // =========================================================================
  // Constants & Theme/Agent Palette (exact parity with canvas-model/presence.rs)
  // =========================================================================

  const AGENT_PALETTE = [
    "#3b82f6",
    "#ef4444",
    "#10b981",
    "#f59e0b",
    "#8b5cf6",
    "#ec4899",
    "#06b6d4",
    "#84cc16",
    "#f97316",
    "#6366f1",
    "#14b8a6",
    "#d946ef",
  ];

  const INK_COLORS = {
    dark: {
      ink: "#eeece6",
      red: "#e5484d",
      blue: "#3b82f6",
      green: "#2f9e5f",
      yellow: "#f2c200",
    },
    light: {
      ink: "#17150f",
      red: "#e5484d",
      blue: "#3b82f6",
      green: "#2f9e5f",
      yellow: "#f2c200",
    },
  };

  const STATUS_LABELS = {
    idle: "idle",
    inspecting: "inspecting",
    editing: "editing",
    rendering: "rendering",
    waiting_for_tag: "waiting",
  };

  const STORAGE_THEME = "napkin_canvas_theme";
  const STORAGE_AGENT = "napkin_canvas_agent_name";
  const STORAGE_UNSAVED = "napkin_canvas_unsaved_";
  const STORAGE_VIEW = "napkin_canvas_view_";
  // Requests that only read, or that change nothing on disk: a failure here is not a lost save.
  const READ_OPS = new Set([
    "board.get",
    "artboard.inspect",
    "artboard.tree",
    "projects.list",
    "selection.set",
    "selection.get",
    "file.read",
    "fonts.list",
  ]);
  // The page behind a link that only shows the board: nothing on it changes anything.
  const READ_ONLY = window.location.pathname === "/s";
  // The new look: files of worker/look/, which the build puts at the end of this one. Each gets a function of its own, which runs once, before
  // the board loads, and may replace functions of this page. With `?look=old` none of them runs.
  const NEW_LOOK = new URLSearchParams(window.location.search).get("look") !== "old";
  const LOOKS = [];
  let marks = null; // of the new look, worker/look/marks.js: { down, move, up } for the box and for moving several cards
  if (NEW_LOOK) document.documentElement.setAttribute("data-look", "new");
  // They are told what changed, once for all changes of one turn. A mistake in one must never stop a save or a load.
  const listeners = [];
  let told = null;
  function onNews(run) {
    listeners.push(run);
  }
  function news(what) {
    if (!listeners.length) return;
    if (told) {
      told.add(what);
      return;
    }
    told = new Set([what]);
    queueMicrotask(() => {
      const all = told;
      told = null;
      for (const run of listeners) guarded(() => run(all));
    });
  }
  function guarded(run) {
    try {
      return run();
    } catch (err) {
      console.error("The new look:", err);
    }
  }
  // What the bars cover, for everything that brings something into view.
  const MARGINS = { top: 92, bottom: 88, side: 72 };
  const SAVE_RETRY_MS = 15000;
  const RENDER_RETRY_MS = 5000;
  const MIN_ZOOM = 0.08;
  const MAX_ZOOM = 10.0;
  const SVG_NS = "http://www.w3.org/2000/svg";

  // =========================================================================
  // Application State
  // =========================================================================

  const state = {
    auth: {
      authRequired: false,
      authenticated: true,
      defaultProject: "default",
      publicUrl: null,
    },
    agentName: "",
    theme: "dark",
    project: "default",
    // The board this page stays on, whichever is in front in the app. Null with an older server.
    board: null,
    projects: [],
    cards: [],
    edges: [],
    areas: [],
    agents: [],
    claims: [],
    selection: { cardIds: [], activeArtboardId: null, element: null },
    selectedIds: new Set(),
    tool: "select", // "select" | "hand" | "note"
    spaceDown: false,
    camera: { x: 64, y: 64, z: 0.45 },
    cameraAnim: null,
    screen: { width: Infinity, height: Infinity }, // the size of the viewport, once it is known
    fitted: null, // where the camera was put to show everything
    hasFittedProject: false,
    edit: {
      cardId: null,
      inspect: null,
      hoverEl: null,
      selectedEl: null,
      overflowOpen: false,
      netFailOpen: false,
      busy: false,
    },
    modal: null, // { type: "project" | "slide" | "text", ... }
    sse: null,
    // Card -> how often its picture was outdated, as the server counts it. Without that, the event after which
    // its picture changed although its page did not: a file that it uses did.
    looks: new Map(),
    reloadedAs: new Map(),
    sseReconnectTimer: null,
    start: null, // the first answers of the server, when they came with the page
    ready: new Map(), // card -> { key, preview, objects }: what can be shown and had at once, while its picture has this key
    picturesAt: "", // the server of stored pictures, when it is another one
    pictureWants: [], // what the screen needs and does not have, best first
    pictureJobs: new Map(), // card -> what is on its way
    picturesHeldUntil: 0,
    picturesAsked: false,
    picturesTimer: null,
    picturesZoom: 0,
    picturesFull: false, // more than this screen gets
    picturesHad: new Set(), // addresses that have been loaded
    failures: 0, // so that each has a number: only the last one of an <img> asks again
    photos: new Map(), // the address of an image card's file -> { longest: its longer side, 0 when there may be no copies, copies: side -> address }, see PHOTO_SIDES
    photosMade: Promise.resolve(), // when no copy is being made
    photoSizes: new Map(), // address -> bytes of the file, once the server said it
    photosHeld: new Set(), // loadPhoto's jobs, also stopped ones that still have their file
    picturesKept: new Map(), // address -> an <img> that was let go, the longest ago first; see PICTURES_KEPT
    tiles: new Map(), // address -> a sharp part of an artboard, there or on its way; the one needed longest ago first
    tileWants: [], // best first
    tileLimits: new Map(), // card -> { key, most }: what its page is too heavy for, while its picture has this key
    tilesHeldUntil: 0,
    tileMs: 0,
    sseFailures: 0,
    hoverRaf: 0,
    pendingHoverPoint: null,
    toastTimer: null,
    toastCardId: null,
    activePointers: new Map(),
    gesture: null,
    lastTap: { time: 0, x: 0, y: 0, cardId: null },
    deleteUndoStack: [], // on the board: { cards, edges }, { moved } or { added }; in the new look { changed } instead of { moved }
    boardRedo: [], // only in the new look
    editUndo: [], // inside artboards: { cardId, change }
    editRedo: [],
    editQueue: Promise.resolve(),
    nudge: null, // arrow keys not written yet
    inlineText: null, // the text being edited where it stands
    menu: null,
    boardReady: false, // before the first answer, `project` is not yet the one that opens
    lastPointer: null, // where the mouse was last over the board
    deletingIds: new Set(),
    cardDom: new Map(),
    cursorDom: new Map(),
    // Save health. `unsaved` holds card positions that are on screen but not on disk.
    sseStatus: "reconnecting",
    unsaved: new Map(), // cardId -> { id, patch, at }
    saveError: null, // why the last save failed: { message, path, hint }
    loadError: null, // why the board could not be loaded
    retryingSaves: false,
    saveRetryTimer: null,
  };

  // =========================================================================
  // DOM References
  // =========================================================================

  const dom = {
    authScreen: document.getElementById("auth-screen"),
    authForm: document.getElementById("auth-form"),
    authToken: document.getElementById("auth-token"),
    authName: document.getElementById("auth-name"),
    authError: document.getElementById("auth-error"),
    authSubmit: document.getElementById("auth-submit"),

    app: document.getElementById("app"),
    viewport: document.getElementById("viewport"),
    stage: document.getElementById("stage"),
    layerAreas: document.getElementById("layer-areas"),
    layerEdges: document.getElementById("layer-edges"),
    edgesGroup: document.getElementById("edges-group"),
    pinLeaderGroup: document.getElementById("pin-leader-group"),
    layerCards: document.getElementById("layer-cards"),
    layerEdit: document.getElementById("layer-edit"),
    layerCursors: document.getElementById("layer-cursors"),

    projectSelect: document.getElementById("project-select"),
    btnNewProject: document.getElementById("btn-new-project"),
    artboardCount: document.getElementById("artboard-count"),
    modePill: document.getElementById("mode-pill"),
    connStatus: document.getElementById("conn-status"),
    connLabel: document.querySelector("#conn-status .conn-label"),

    agentAvatars: document.getElementById("agent-avatars"),
    liveCountPill: document.getElementById("live-count-pill"),
    liveCountText: document.getElementById("live-count-text"),
    presenceSep: document.getElementById("presence-sep"),
    btnNewSlide: document.getElementById("btn-new-slide"),
    btnPdf: document.getElementById("btn-pdf"),
    btnTheme: document.getElementById("btn-theme"),
    iconSun: document.getElementById("icon-sun"),
    iconMoon: document.getElementById("icon-moon"),
    btnSignout: document.getElementById("btn-signout"),

    toast: document.getElementById("toast"),
    toastDot: document.getElementById("toast-dot"),
    toastAgent: document.getElementById("toast-agent"),
    toastText: document.getElementById("toast-text"),
    saveBanner: document.getElementById("save-banner"),
    saveBannerTitle: document.getElementById("save-banner-title"),
    saveBannerDetail: document.getElementById("save-banner-detail"),
    saveBannerRetry: document.getElementById("save-banner-retry"),
    saveBannerCopy: document.getElementById("save-banner-copy"),
    saveBannerDiscard: document.getElementById("save-banner-discard"),

    toolButtons: Array.from(document.querySelectorAll(".tool-btn")),
    btnZoomOut: document.getElementById("btn-zoom-out"),
    btnZoomReset: document.getElementById("btn-zoom-reset"),
    btnZoomIn: document.getElementById("btn-zoom-in"),
    btnZoomFit: document.getElementById("btn-zoom-fit"),

    inspector: document.getElementById("inspector"),
    inspCardCode: document.getElementById("insp-card-code"),
    inspCardTitle: document.getElementById("insp-card-title"),
    btnInspClose: document.getElementById("btn-insp-close"),
    inspDiagnostics: document.getElementById("insp-diagnostics"),
    btnDiagOverflows: document.getElementById("btn-diag-overflows"),
    btnDiagNet: document.getElementById("btn-diag-net"),
    diagOverflowsList: document.getElementById("diag-overflows-list"),
    diagNetList: document.getElementById("diag-net-list"),
    inspEmpty: document.getElementById("insp-empty"),
    btnInspDuplicateEmpty: document.getElementById("btn-insp-duplicate-empty"),
    inspBody: document.getElementById("insp-body"),
    inspTag: document.getElementById("insp-tag"),
    inspLabel: document.getElementById("insp-label"),
    inspSelector: document.getElementById("insp-selector"),
    inspSource: document.getElementById("insp-source"),
    inspX: document.getElementById("insp-x"),
    inspY: document.getElementById("insp-y"),
    inspW: document.getElementById("insp-w"),
    inspH: document.getElementById("insp-h"),
    inspFontSize: document.getElementById("insp-font-size"),
    inspFont: document.getElementById("insp-font"),
    inspBold: document.getElementById("insp-bold"),
    inspItalic: document.getElementById("insp-italic"),
    inspColorPick: document.getElementById("insp-color-pick"),
    inspColor: document.getElementById("insp-color"),
    inspBgPick: document.getElementById("insp-bg-pick"),
    inspBg: document.getElementById("insp-bg"),
    inspBgNone: document.getElementById("insp-bg-none"),
    inspRadius: document.getElementById("insp-radius"),
    inspPadding: document.getElementById("insp-padding"),
    btnInspEditText: document.getElementById("btn-insp-edit-text"),
    btnInspFontDec: document.getElementById("btn-insp-font-dec"),
    btnInspFontInc: document.getElementById("btn-insp-font-inc"),
    btnInspHide: document.getElementById("btn-insp-hide"),
    btnInspDuplicate: document.getElementById("btn-insp-duplicate"),
    btnInspPin: document.getElementById("btn-insp-pin"),

    modalBackdrop: document.getElementById("modal-backdrop"),
    modalProject: document.getElementById("modal-project"),
    formProject: document.getElementById("form-project"),
    inputProjectName: document.getElementById("input-project-name"),
    errorProject: document.getElementById("error-project"),

    modalSlide: document.getElementById("modal-slide"),
    formSlide: document.getElementById("form-slide"),
    inputSlideTitle: document.getElementById("input-slide-title"),
    inputSlideViewport: document.getElementById("input-slide-viewport"),
    inputSlidePath: document.getElementById("input-slide-path"),
    errorSlide: document.getElementById("error-slide"),

    modalPdf: document.getElementById("modal-pdf"),
    formPdf: document.getElementById("form-pdf"),
    pdfScopeField: document.getElementById("pdf-scope-field"),
    inputPdfScope: document.getElementById("input-pdf-scope"),
    pdfExportStatus: document.getElementById("pdf-export-status"),
    errorPdf: document.getElementById("error-pdf"),
    btnPdfSubmit: document.getElementById("btn-pdf-submit"),

    modalText: document.getElementById("modal-text"),
    modalTextTitle: document.getElementById("modal-text-title"),
    modalTextContext: document.getElementById("modal-text-context"),
    modalTextLabel: document.getElementById("modal-text-label"),
    modalTextHint: document.getElementById("modal-text-hint"),
    formText: document.getElementById("form-text"),
    inputTextValue: document.getElementById("input-text-value"),
    errorText: document.getElementById("error-text"),
    btnTextSubmit: document.getElementById("btn-text-submit"),
  };

  // =========================================================================
  // Utilities
  // =========================================================================

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  function sanitizeAgentName(raw) {
    if (!raw || typeof raw !== "string") return "";
    // Plain ASCII safe for HTTP X-Canvas-Agent header & server sanitize_agent_name
    const cleaned = raw
      .replace(/[^A-Za-z0-9 ._-]/g, "")
      .trim()
      .slice(0, 24)
      .trimEnd();
    return cleaned;
  }

  function agentColor(name) {
    const str = String(name || "").trim().toLowerCase();
    const bytes = new TextEncoder().encode(str);
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i += 1) {
      hash ^= bytes[i];
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return AGENT_PALETTE[hash % AGENT_PALETTE.length];
  }

  function agentColorOf(name) {
    const lower = String(name || "").toLowerCase();
    const found = state.agents.find((a) => a.name && a.name.toLowerCase() === lower);
    if (found && found.color && /^#[0-9a-fA-F]{3,8}$/.test(found.color)) {
      return found.color;
    }
    return agentColor(name);
  }

  function safeCssColor(val) {
    if (!val || typeof val !== "string") return null;
    const trimmed = val.trim();
    if (!trimmed || trimmed === "transparent" || trimmed === "rgba(0, 0, 0, 0)") {
      return null;
    }
    if (
      /^#[0-9a-fA-F]{3,8}$/.test(trimmed) ||
      /^(rgb|rgba|hsl|hsla|oklch|lab|lch)\([^;{}<>]+\)$/i.test(trimmed) ||
      /^[a-zA-Z]{3,24}$/.test(trimmed)
    ) {
      return trimmed;
    }
    return null;
  }

  function inkColorValue(colorKey) {
    const palette = INK_COLORS[state.theme] || INK_COLORS.dark;
    const key = String(colorKey || "ink").toLowerCase();
    return palette[key] || palette.ink;
  }

  function basename(pathStr) {
    if (!pathStr) return "";
    const parts = String(pathStr).split(/[\\/]/);
    return parts[parts.length - 1] || String(pathStr);
  }

  function fileStem(pathStr) {
    const base = basename(pathStr);
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(0, dot) : base;
  }

  function cardLabel(card) {
    if (card.title && card.title.trim()) return card.title.trim();
    if (card.htmlPath) return fileStem(card.htmlPath);
    if (card.image) return fileStem(card.image);
    if (card.code) return card.code;
    return card.kind;
  }

  function resolveImageUrl(card, project) {
    const raw = card.image || card.mediaFile || card.url || card.src || "";
    if (!raw) return "";
    if (raw.startsWith("/media/")) return onBoard(raw);
    if (raw.startsWith("data:") || raw.startsWith("blob:")) {
      return raw;
    }
    if (/^https?:\/\//i.test(raw)) {
      return raw;
    }
    // A file of the board: it can be anywhere in its folder, and have any name. The numbers are for another file under the same name, as for an artboard.
    const look = `rev=${encodeURIComponent(card.revision || "0")}&as=${state.looks.get(card.id) || 0}`;
    return onBoard(`/render/${encodeURIComponent(project)}/${encodeURIComponent(card.id)}?file=${encodeURIComponent(basename(raw))}&${look}`);
  }

  function getCard(id) {
    return state.cards.find((c) => c.id === id) || null;
  }

  function getClaimForCard(cardId) {
    const now = Date.now();
    return (
      state.claims.find(
        (cl) => cl.targetId === cardId && (!cl.expiresAtMs || cl.expiresAtMs > now)
      ) || null
    );
  }

  function isEditableTarget(target) {
    if (!target) return false;
    const el = target.nodeType === 1 ? target : target.parentElement;
    if (!el) return false;
    const tag = el.tagName;
    return (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      Boolean(el.isContentEditable) ||
      Boolean(el.closest && el.closest('[contenteditable=""], [contenteditable="true"]'))
    );
  }

  function matchesShortcutKey(e, letter, code) {
    if (typeof e.key === "string" && /^[a-z]$/i.test(e.key)) {
      return e.key.toLowerCase() === letter;
    }
    return e.code === code;
  }

  function focusViewport() {
    if (dom.authScreen && !dom.authScreen.classList.contains("is-hidden")) return;
    const active = document.activeElement;
    if (
      active &&
      active !== dom.viewport &&
      active !== document.body &&
      typeof active.blur === "function"
    ) {
      active.blur();
    }
    if (typeof window.focus === "function") {
      window.focus();
    }
    if (document.activeElement !== dom.viewport) {
      dom.viewport.focus({ preventScroll: true });
    }
  }

  function screenToWorld(clientX, clientY) {
    const rect = dom.viewport.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return {
      x: (sx - state.camera.x) / state.camera.z,
      y: (sy - state.camera.y) / state.camera.z,
    };
  }

  function artboardRenderUrl(card, scale) {
    const rev = card.revision || "0";
    // Always there: without it the address would be one that browsers were once told to keep for a year.
    const look = state.looks.get(card.id) || 0;
    return onBoard(`/render/${encodeURIComponent(state.project)}/${encodeURIComponent(card.id)}?rev=${encodeURIComponent(rev)}&as=${look}&scale=${scale}`);
  }

  // With each board the server says all of its counts, so what changed while this page was not connected shows too.
  function takeLooks(looks) {
    for (const [cardId, look] of Object.entries(looks || {})) state.looks.set(cardId, look);
  }

  // After `takeLooks` and with the cards in place, as the key has the numbers of both.
  function takeReady(ready) {
    const { previews = {}, objects = {} } = ready || {};
    state.ready = new Map(
      state.cards
        .filter((card) => card.kind === "artboard")
        .map((card) => [card.id, { key: artboardRenderUrl(card, ""), preview: previews[card.id] || "", objects: { ...objects[card.id] } }])
    );
  }

  function formatElShort(el) {
    if (!el) return "";
    if (el.idAttr) return `${el.tag}#${el.idAttr}`;
    if (el.classes && el.classes.length > 0) return `${el.tag}.${el.classes[0]}`;
    return el.tag || "el";
  }

  function buildElementPin(card, inspectData, el) {
    const pin = {
      artboardId: card.id,
      file: (inspectData && inspectData.file) || card.htmlPath || "",
      selector: el.selector,
      tag: el.tag,
      line: el.line || 0,
      byteSpan: el.byteSpan || { start: 0, end: 0 },
      rect: el.rect,
    };
    if (el.textSpan) {
      pin.textSpan = el.textSpan;
    }
    return pin;
  }

  function renderMentionText(container, text) {
    container.textContent = "";
    const str = String(text || "");
    const re = /(^|[\s(])(@[A-Za-z0-9._-]+)/g;
    let lastIndex = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      const lead = match[1];
      const mention = match[2];
      const start = match.index + lead.length;
      if (start > lastIndex) {
        container.appendChild(document.createTextNode(str.slice(lastIndex, start)));
      }
      const chip = document.createElement("span");
      chip.className = "mention-chip";
      chip.style.setProperty("--mention-color", agentColorOf(mention.slice(1)));
      chip.textContent = mention;
      container.appendChild(chip);
      lastIndex = start + mention.length;
    }
    if (lastIndex < str.length) {
      container.appendChild(document.createTextNode(str.slice(lastIndex)));
    }
  }

  // =========================================================================
  // Theme & Toast
  // =========================================================================

  function applyTheme(mode) {
    state.theme = mode === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", state.theme);
    try {
      localStorage.setItem(STORAGE_THEME, state.theme);
    } catch (_) {
      // ignore storage errors
    }
    dom.iconSun.classList.toggle("is-hidden", state.theme !== "dark");
    dom.iconMoon.classList.toggle("is-hidden", state.theme === "dark");
    news("theme");
    // Re-render ink/shape cards whose default Ink swatch flips with theme
    if (state.cards.some((c) => c.kind === "shape" || c.kind === "ink")) {
      renderBoard();
    }
  }

  function showToast(text, opts = {}) {
    if (!text) return;
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    state.toastCardId = opts.cardId || null;
    dom.toastDot.style.backgroundColor = opts.color || "var(--accent)";
    if (opts.agent) {
      dom.toastAgent.textContent = opts.agent;
      dom.toastAgent.classList.remove("is-hidden");
    } else {
      dom.toastAgent.textContent = "";
      dom.toastAgent.classList.add("is-hidden");
    }
    dom.toastText.textContent = text;
    dom.toast.classList.remove("is-hidden");
    const duration = opts.duration || (opts.agent ? 9000 : 4200);
    state.toastTimer = setTimeout(hideToast, duration);
  }

  function hideToast() {
    if (state.toastTimer) {
      clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
    state.toastCardId = null;
    dom.toast.classList.add("is-hidden");
  }

  function setConnStatus(status) {
    state.sseStatus = status;
    renderConnStatus();
  }

  // The pill says "live" only when the event stream is up AND nothing is waiting to be saved:
  // a healthy connection must not hide a save that failed.
  function renderConnStatus() {
    news("health");
    const status = state.sseStatus;
    if (!isNews(dom.connStatus, [status, Boolean(state.loadError), state.unsaved.size > 0 || Boolean(state.saveError)])) return;
    dom.connStatus.classList.remove("is-reconnecting", "is-offline", "is-unsaved");
    if (state.loadError) {
      dom.connStatus.classList.add("is-offline");
      dom.connLabel.textContent = "board not loaded";
    } else if (state.unsaved.size > 0 || state.saveError) {
      dom.connStatus.classList.add("is-unsaved");
      dom.connLabel.textContent = "not saved";
    } else if (status === "live") {
      dom.connLabel.textContent = "live";
    } else if (status === "reconnecting") {
      dom.connStatus.classList.add("is-reconnecting");
      dom.connLabel.textContent = "reconnecting...";
    } else {
      dom.connStatus.classList.add("is-offline");
      dom.connLabel.textContent = "offline";
    }
  }

  // =========================================================================
  // API Client
  // =========================================================================

  class ApiError extends Error {
    constructor(message, status, body) {
      super(message);
      this.status = status;
      this.body = body;
    }
  }

  function buildHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    const safeAgent = sanitizeAgentName(state.agentName);
    if (safeAgent) {
      headers["X-Canvas-Agent"] = safeAgent;
    }
    return headers;
  }

  async function parseResponse(res) {
    let data = null;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) {
      try {
        data = await res.json();
      } catch (_) {
        data = null;
      }
    } else {
      const txt = await res.text();
      if (txt) {
        try {
          data = JSON.parse(txt);
        } catch (_) {
          data = { error: txt };
        }
      }
    }
    if (!res.ok) {
      const msg =
        (data && (data.error || data.message)) ||
        `Request failed (${res.status})`;
      if (res.status === 401 && state.auth.authRequired) {
        handleUnauthorized();
      }
      throw new ApiError(msg, res.status, data);
    }
    return data || {};
  }

  // Pictures and event streams cannot carry a header, so the address names the board.
  function onBoard(url) {
    if (!state.board) return url;
    return `${url}${url.includes("?") ? "&" : "?"}board=${encodeURIComponent(state.board)}`;
  }

  async function apiGet(path) {
    const res = await fetch(path, {
      method: "GET",
      credentials: "same-origin",
      headers: buildHeaders(),
    });
    return parseResponse(res);
  }

  // `picture`, from `pictureWithChange`: the new picture is to come with the answer.
  async function apiPost(op, body, projectOverride, more = "", picture = null) {
    const proj = projectOverride !== undefined ? projectOverride : state.project;
    const qs = proj ? `?project=${encodeURIComponent(proj)}` : "";
    const writes = !READ_OPS.has(op);
    try {
      const res = await fetch(onBoard(`/api/${op}${qs}${more}${picture ? picture.ask : ""}`), {
        method: "POST",
        credentials: "same-origin",
        headers: buildHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(body || {}),
      });
      const data = picture && res.ok && (res.headers.get("content-type") || "").startsWith(EDIT_PICTURE) ? await answerBeforePicture(res, picture) : await parseResponse(res);
      if (writes) noteSaveSucceeded();
      return data;
    } catch (err) {
      // A rejected request (4xx) is an answer; a 5xx or no answer at all is a save that did
      // not happen, and that must stay visible.
      if (writes && !(err instanceof ApiError && err.status < 500)) {
        noteSaveFailed(err);
      }
      throw err;
    } finally {
      if (picture && !picture.reads) pictureCame(picture);
    }
  }

  // =========================================================================
  // Save health: failed saves stay visible, survive a reload, and can be retried
  // =========================================================================

  function errorInfo(err) {
    const body = err && err.body && typeof err.body === "object" ? err.body : {};
    const reached = err instanceof ApiError;
    return {
      message: reached
        ? err.message || "The server could not complete the request."
        : "The server could not be reached.",
      path: typeof body.path === "string" ? body.path : null,
      hint: typeof body.hint === "string" ? body.hint : null,
    };
  }

  function errorDetail(info) {
    if (!info) return "";
    const lines = [info.message];
    if (info.path && !info.message.includes(info.path)) lines.push(info.path);
    if (info.hint) lines.push(info.hint);
    return lines.join("\n");
  }

  function noteSaveFailed(err) {
    state.saveError = errorInfo(err);
    renderSaveHealth();
  }

  function noteSaveSucceeded() {
    if (!state.saveError) return;
    if (state.unsaved.size === 0) {
      state.saveError = null;
      renderSaveHealth();
    } else {
      // Saving works again: send what was held back.
      retryUnsaved();
    }
  }

  function unsavedKey(project) {
    return STORAGE_UNSAVED + (state.board ? `${state.board}/` : "") + project;
  }

  function persistUnsaved() {
    try {
      const key = unsavedKey(state.project);
      if (state.unsaved.size === 0) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, JSON.stringify(Array.from(state.unsaved.values())));
      }
    } catch (_) {
      // storage unavailable: the edits still live in this tab
    }
  }

  // Unsaved positions from an earlier visit to this project (a reload, a crashed tab).
  function loadStoredUnsaved() {
    state.unsaved = new Map();
    try {
      const list = safeJsonParse(localStorage.getItem(unsavedKey(state.project)) || "");
      if (!Array.isArray(list)) return;
      for (const entry of list) {
        if (entry && typeof entry.id === "string" && entry.patch && typeof entry.patch === "object") {
          state.unsaved.set(entry.id, { id: entry.id, patch: entry.patch, at: entry.at || 0 });
        }
      }
    } catch (_) {
      // ignore storage errors
    }
  }

  // Lays unsaved positions over a board that just came from the server, so a reload or a live
  // update never silently puts a card back where the disk still has it.
  function applyUnsavedTo(cards) {
    if (state.unsaved.size === 0) return;
    const byId = new Map(cards.map((card) => [card.id, card]));
    let dropped = false;
    for (const [id, entry] of Array.from(state.unsaved.entries())) {
      const card = byId.get(id);
      if (card) {
        Object.assign(card, entry.patch);
      } else {
        // The card is gone on the server; there is nothing left to save.
        state.unsaved.delete(id);
        dropped = true;
      }
    }
    if (dropped) persistUnsaved();
  }

  // Sends a card's new position; a failure keeps it queued, marked and stored.
  function saveCardLayout(id, patch) {
    const held = state.unsaved.get(id);
    const merged = Object.assign({}, held ? held.patch : null, patch);
    const entry = { id, patch: merged, at: Date.now() };
    return apiPost("card.update", Object.assign({ id }, merged))
      .then(() => {
        if (state.unsaved.get(id) === entry || state.unsaved.get(id) === held) {
          state.unsaved.delete(id);
          persistUnsaved();
        }
        if (state.unsaved.size === 0) state.saveError = null;
        renderSaveHealth();
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status < 500) {
          // The server answered and said no (card deleted, bad value): nothing to retry.
          state.unsaved.delete(id);
          persistUnsaved();
          renderSaveHealth();
          showToast(err.message || "Could not move card", { color: "var(--danger)" });
          return;
        }
        state.unsaved.set(id, entry);
        persistUnsaved();
        renderSaveHealth();
        scheduleSaveRetry();
      });
  }

  function scheduleSaveRetry() {
    if (state.saveRetryTimer || state.unsaved.size === 0) return;
    state.saveRetryTimer = setTimeout(() => {
      state.saveRetryTimer = null;
      retryUnsaved();
    }, SAVE_RETRY_MS);
  }

  async function retryUnsaved() {
    if (state.retryingSaves || state.unsaved.size === 0) return;
    state.retryingSaves = true;
    renderSaveHealth();
    const project = state.project;
    try {
      for (const entry of Array.from(state.unsaved.values())) {
        if (state.project !== project) return;
        if (state.unsaved.get(entry.id) !== entry) continue;
        try {
          await fetchSave(entry);
          if (state.unsaved.get(entry.id) === entry) state.unsaved.delete(entry.id);
        } catch (err) {
          if (err instanceof ApiError && err.status < 500) {
            state.unsaved.delete(entry.id);
          } else {
            state.saveError = errorInfo(err);
            break; // the same failure would hit every other card
          }
        }
      }
    } finally {
      state.retryingSaves = false;
      if (state.project === project) {
        persistUnsaved();
        if (state.unsaved.size === 0) {
          state.saveError = null;
          showToast("All changes saved");
          retryFailedArtboards();
        } else {
          scheduleSaveRetry();
        }
        renderSaveHealth();
      }
    }
  }

  // One queued save, without going through the save-health hooks in apiPost (retryUnsaved
  // does its own bookkeeping).
  async function fetchSave(entry) {
    const qs = `?project=${encodeURIComponent(state.project)}`;
    const res = await fetch(onBoard(`/api/card.update${qs}`), {
      method: "POST",
      credentials: "same-origin",
      headers: buildHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(Object.assign({ id: entry.id }, entry.patch)),
    });
    return parseResponse(res);
  }

  function unsavedLayoutText() {
    const rows = Array.from(state.unsaved.values()).map((entry) => {
      const card = getCard(entry.id);
      return Object.assign(
        { id: entry.id, code: (card && card.code) || null, title: card ? cardLabel(card) : null },
        entry.patch
      );
    });
    return JSON.stringify({ project: state.project, unsaved: rows }, null, 2);
  }

  async function copyUnsavedLayout() {
    const text = unsavedLayoutText();
    try {
      await navigator.clipboard.writeText(text);
      showToast("Copied the unsaved layout");
    } catch (_) {
      window.prompt("Copy the unsaved layout:", text);
    }
  }

  function dismissSaveHealth() {
    if (state.unsaved.size > 0) {
      const n = state.unsaved.size;
      const ok = window.confirm(
        `Discard ${n} unsaved ${n === 1 ? "change" : "changes"}? The cards go back to where they were last saved.`
      );
      if (!ok) return;
      state.unsaved.clear();
      persistUnsaved();
      state.saveError = null;
      renderSaveHealth();
      loadBoard({ fit: false });
      return;
    }
    state.saveError = null;
    renderSaveHealth();
  }

  function renderSaveHealth() {
    const n = state.unsaved.size;
    const load = state.loadError;
    const visible = Boolean(load) || n > 0 || Boolean(state.saveError);
    dom.saveBanner.classList.toggle("is-hidden", !visible);
    dom.saveBanner.classList.toggle("is-error", Boolean(load));
    if (load) {
      dom.saveBannerTitle.textContent =
        state.cards.length > 0
          ? "Could not reload the board. Showing the last version that loaded."
          : "Could not load the board.";
      dom.saveBannerDetail.textContent = errorDetail(load);
    } else if (n > 0) {
      dom.saveBannerTitle.textContent =
        n === 1 ? "1 change is not saved" : `${n} changes are not saved`;
      dom.saveBannerDetail.textContent =
        errorDetail(state.saveError) ||
        "These positions were not saved earlier. Retry to save them, or discard them.";
    } else if (state.saveError) {
      dom.saveBannerTitle.textContent = "The last change was not saved";
      dom.saveBannerDetail.textContent = errorDetail(state.saveError);
    }
    dom.saveBannerRetry.classList.toggle("is-hidden", !load && n === 0);
    dom.saveBannerRetry.disabled = state.retryingSaves;
    dom.saveBannerRetry.textContent = state.retryingSaves ? "Retrying..." : "Retry";
    dom.saveBannerCopy.classList.toggle("is-hidden", n === 0);
    dom.saveBannerDiscard.classList.toggle("is-hidden", Boolean(load) && n === 0);
    dom.saveBannerDiscard.textContent = n > 0 ? "Discard" : "Dismiss";
    for (const [id, node] of state.cardDom.entries()) {
      node.classList.toggle("is-unsaved", state.unsaved.has(id));
    }
    renderConnStatus();
  }

  async function apiAuthPost(path, body) {
    const res = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    return parseResponse(res);
  }

  // =========================================================================
  // Auth Flow
  // =========================================================================

  function showAuthScreen(errorMsg) {
    disconnectSse();
    dom.authScreen.classList.remove("is-hidden");
    dom.authName.value = state.agentName;
    if (errorMsg) {
      dom.authError.textContent = errorMsg;
      dom.authError.classList.remove("is-hidden");
    } else {
      dom.authError.textContent = "";
      dom.authError.classList.add("is-hidden");
    }
    setTimeout(() => dom.authToken.focus(), 30);
  }

  function hideAuthScreen() {
    dom.authScreen.classList.add("is-hidden");
    dom.authToken.value = "";
    dom.authError.classList.add("is-hidden");
  }

  function handleUnauthorized() {
    state.auth.authenticated = false;
    showAuthScreen("Session expired. Please sign in again.");
  }

  async function checkAuthAndBoot() {
    try {
      state.board = new URLSearchParams(window.location.search).get("board");
      const start = document.getElementById("start");
      state.start = start && safeJsonParse(start.textContent);
      const me = state.start ? state.start.me : await apiGet(onBoard("/api/auth/me"));
      if (me.board) state.board = me.board;
      state.picturesAt = me.picturesAt || "";
      state.auth = {
        authRequired: Boolean(me.authRequired),
        authenticated: me.authenticated !== false,
        defaultProject: me.defaultProject || "default",
        publicUrl: me.publicUrl || null,
      };
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        state.auth = {
          authRequired: false,
          authenticated: true,
          defaultProject: "default",
          publicUrl: null,
        };
      } else {
        showToast(err.message || "Could not reach canvas server", { color: "var(--danger)" });
        return;
      }
    }

    dom.btnSignout.classList.toggle("is-hidden", !state.auth.authRequired);
    news("auth");

    if (state.auth.authRequired && !state.auth.authenticated) {
      showAuthScreen();
      return;
    }

    hideAuthScreen();
    await bootWorkspace();
  }

  async function onAuthSubmit(e) {
    e.preventDefault();
    const token = dom.authToken.value.trim();
    if (!token) {
      dom.authError.textContent = "Please enter your access token.";
      dom.authError.classList.remove("is-hidden");
      dom.authToken.focus();
      return;
    }
    const name = sanitizeAgentName(dom.authName.value);
    state.agentName = name;
    try {
      localStorage.setItem(STORAGE_AGENT, name);
    } catch (_) {
      // ignore
    }

    dom.authSubmit.disabled = true;
    dom.authError.classList.add("is-hidden");
    try {
      const res = await apiAuthPost("/api/auth/login", { token });
      if (res && res.authenticated !== false) {
        state.auth.authenticated = true;
        hideAuthScreen();
        await bootWorkspace();
      } else {
        dom.authError.textContent = "Invalid access token.";
        dom.authError.classList.remove("is-hidden");
      }
    } catch (err) {
      dom.authError.textContent =
        err.status === 401
          ? "Invalid access token. Please try again."
          : err.message || "Sign in failed.";
      dom.authError.classList.remove("is-hidden");
    } finally {
      dom.authSubmit.disabled = false;
    }
  }

  async function onSignOut() {
    disconnectSse();
    try {
      await apiAuthPost("/api/auth/logout", {});
    } catch (_) {
      // proceed to auth gate regardless
    }
    state.auth.authenticated = false;
    showAuthScreen();
  }

  // =========================================================================
  // Projects & Workspace Boot
  // =========================================================================

  async function loadProjects() {
    try {
      // Who got the board with the page may not see a list.
      const res = state.start ? {} : await apiPost("projects.list", {}, "");
      if (Array.isArray(res.projects)) {
        state.projects = res.projects;
      }
    } catch (_) {
      // Fallback if server doesn't list projects yet
    }
    if (!state.projects.length) {
      state.projects = [{ name: state.auth.defaultProject || "default", isDefault: true }];
    }
    renderProjectSelect();
  }

  function renderProjectSelect() {
    news("projects");
    dom.projectSelect.textContent = "";
    const list = state.projects.length
      ? state.projects
      : [{ name: state.project || "default", isDefault: true }];
    let hasCurrent = false;
    for (const p of list) {
      const opt = document.createElement("option");
      opt.value = p.name;
      opt.textContent = p.name;
      if (p.name === state.project) {
        opt.selected = true;
        hasCurrent = true;
      }
      dom.projectSelect.appendChild(opt);
    }
    if (!hasCurrent && state.project) {
      const opt = document.createElement("option");
      opt.value = state.project;
      opt.textContent = state.project;
      opt.selected = true;
      dom.projectSelect.appendChild(opt);
    }
  }

  function updatePdfLink() {
    if (!dom.btnPdf) return;
    dom.btnPdf.title = `Export ${state.project} as vector PDF`;
  }

  async function bootWorkspace() {
    if (!state.board) {
      // Just signed in: only now does the server say which board this is.
      try {
        const me = await apiGet("/api/auth/me");
        state.board = me.board || null;
        state.auth.defaultProject = me.defaultProject || state.auth.defaultProject;
      } catch (_) {
        // an older server has one board
      }
    }
    await loadProjects();
    const params = new URLSearchParams(window.location.search);
    const requested = (params.get("project") || "").trim();
    const defaultProj =
      state.auth.defaultProject ||
      (state.projects.find((p) => p.isDefault) || state.projects[0] || { name: "default" }).name;
    const initial = requested || defaultProj;
    await switchProject(initial, { fit: true });
  }

  async function switchProject(projectName, opts = {}) {
    if (!projectName) return;
    state.boardReady = false;
    exitArtboardEdit({ silent: true });
    await state.editQueue; // a change that is still on its way belongs to the board being left
    const sameProject = state.project === projectName && state.cardDom.size > 0;
    state.selectedIds.clear();
    state.deleteUndoStack = [];
    state.boardRedo = [];
    state.editUndo = [];
    state.editRedo = [];
    state.boardReady = false;
    state.deletingIds.clear();
    state.project = projectName;
    state.hasFittedProject = sameProject && state.hasFittedProject;
    renderProjectSelect();
    updatePdfLink();

    try {
      const url = new URL(window.location.href);
      url.searchParams.set("project", projectName);
      if (state.board) url.searchParams.set("board", state.board);
      window.history.replaceState(null, "", url.toString());
    } catch (_) {
      // ignore
    }

    if (!sameProject) {
      // Another project's cards cannot stand in for this one: clear them. Reloading the same
      // project keeps what is on screen until the new board has actually arrived.
      for (const node of state.cardDom.values()) node.remove();
      state.cardDom.clear();
      for (const node of state.cursorDom.values()) node.remove();
      state.cursorDom.clear();
      dom.edgesGroup.textContent = "";
      dom.pinLeaderGroup.textContent = "";
      state.cards = [];
      state.edges = [];
      state.areas = [];
      state.saveError = null;
      loadStoredUnsaved();
    }

    await loadBoard(opts);
    connectSse();
  }

  // Fetches the board. On failure the last board that loaded stays on screen, with the reason
  // and a Retry in the banner.
  async function loadBoard(opts = {}) {
    const project = state.project;
    try {
      const first = state.start && state.start.board.project === project ? state.start : null;
      state.start = null; // only once: later it is out of date
      const data = first ? first.board : await apiPost("board.get", {}, project, "&ready=1");
      if (state.project !== project) return;
      state.loadError = null;
      state.boardReady = true;
      takeLooks(data.looks);
      state.cards = Array.isArray(data.cards) ? data.cards : [];
      state.edges = Array.isArray(data.edges) ? data.edges : [];
      state.areas = Array.isArray(data.areas) ? data.areas : [];
      state.agents = Array.isArray(data.agents) ? data.agents : [];
      state.claims = Array.isArray(data.claims) ? data.claims : [];
      if (data.selection) state.selection = data.selection;
      takeReady(data.ready);
      applyUnsavedTo(state.cards);
      if (opts.fit !== false) {
        openView(); // first: which pictures are asked for depends on where and how large they are seen
        state.hasFittedProject = true;
      }
      renderBoard();
      renderPresence();
      retryFailedArtboards();
      if (state.unsaved.size > 0) scheduleSaveRetry();
      if (state.sse && state.sse.readyState === EventSource.CLOSED) connectSse();
    } catch (err) {
      if (state.project !== project) return;
      state.loadError = errorInfo(err);
    }
    renderSaveHealth();
  }

  // =========================================================================
  // Real-time SSE Stream
  // =========================================================================

  function disconnectSse() {
    if (state.sseReconnectTimer) {
      clearTimeout(state.sseReconnectTimer);
      state.sseReconnectTimer = null;
    }
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
  }

  const SILENT_MS = 40000;
  function connectSse() {
    disconnectSse();
    lastRead = null; // nobody says what is missed meanwhile
    setConnStatus("reconnecting");
    const url = onBoard(`/api/events?project=${encodeURIComponent(state.project)}`);
    const es = new EventSource(url, { withCredentials: true });
    state.sse = es;

    // A connection can go silent without an end, for example when a phone changes its network. The server pings every 15 s.
    let heardAt = Date.now();
    for (const type of ["open", "error", "ping"]) es.addEventListener(type, () => { heardAt = Date.now(); });
    const watch = setInterval(() => {
      if (state.sse !== es) clearInterval(watch);
      else if (es.readyState !== EventSource.CLOSED && Date.now() - heardAt > SILENT_MS) connectSse();
    }, 5000);

    es.addEventListener("open", () => {
      state.sseFailures = 0;
      setConnStatus("live");
      askFailedAgain();
    });

    es.addEventListener("error", () => {
      if (state.sse !== es) return;
      lastRead = null;
      setConnStatus("reconnecting");
      // The browser retries a dropped stream by itself, but gives up for good when the server
      // answers with an error (for example while the board cannot be read). Try again then.
      if (es.readyState === EventSource.CLOSED && !state.sseReconnectTimer) {
        state.sseReconnectTimer = setTimeout(() => {
          state.sseReconnectTimer = null;
          if (state.sse === es) connectSse();
        }, 5000 * clamp(state.sseFailures - 2, 1, 6)); // less and less often, as many may be waiting
        state.sseFailures += 1;
      }
      // Check if session expired when auth is enabled
      if (state.auth.authRequired) {
        apiGet("/api/auth/me")
          .then((me) => {
            if (me.authRequired && !me.authenticated) {
              handleUnauthorized();
            }
          })
          .catch(() => {});
      }
    });

    es.addEventListener("ping", () => {
      setConnStatus("live");
    });

    es.addEventListener("board", (evt) => {
      setConnStatus("live");
      const payload = safeJsonParse(evt.data);
      if (!payload || !payload.board) return;
      if (payload.project && payload.project !== state.project) return;
      const prevEditCard = state.edit.cardId ? getCard(state.edit.cardId) : null;
      const prevRev = prevEditCard ? prevEditCard.revision : null;

      takeLooks(payload.looks);
      state.cards = Array.isArray(payload.board.cards) ? payload.board.cards : [];
      state.edges = Array.isArray(payload.board.edges) ? payload.board.edges : [];
      state.areas = Array.isArray(payload.areas) ? payload.areas : [];
      // A snapshot is the board as saved: positions still waiting to be saved go back on top.
      applyUnsavedTo(state.cards);
      forgetOldSource();
      if (state.loadError) {
        state.loadError = null;
      }

      // Prune deleted IDs from selection
      const validIds = new Set(state.cards.map((c) => c.id));
      for (const id of Array.from(state.selectedIds)) {
        if (!validIds.has(id)) state.selectedIds.delete(id);
      }

      if (!state.hasFittedProject && state.cards.length > 0) {
        openView();
        state.hasFittedProject = true;
      }
      renderBoard();

      if (state.edit.cardId) {
        const nextCard = getCard(state.edit.cardId);
        if (!nextCard) {
          exitArtboardEdit({ silent: true });
        } else if (nextCard.revision && nextCard.revision !== prevRev) {
          refreshActiveInspect(state.edit.selectedEl && state.edit.selectedEl.selector);
        }
      }
    });

    es.addEventListener("artboard_reloaded", (evt) => {
      setConnStatus("live");
      const payload = safeJsonParse(evt.data);
      if (!payload) return;
      if (payload.project && payload.project !== state.project) return;
      const cardId = payload.card_id || payload.cardId;
      const revision = payload.revision;
      if (!cardId) return;
      const card = getCard(cardId);
      if (card) {
        if (revision) card.revision = revision;
        forgetOldSource();
        const node = state.cardDom.get(cardId);
        const shown = node && node.querySelector(".artboard-img")?.dataset.currentUrl;
        if (payload.look) {
          state.looks.set(cardId, payload.look);
        } else if (!shown || shown.includes(`?rev=${encodeURIComponent(revision)}&`) || state.reloadedAs.get(cardId) === revision) {
          state.looks.set(cardId, payload.seq);
        }
        state.reloadedAs.set(cardId, revision);
        if (node) {
          const img = node.querySelector(".artboard-img");
          const frame = node.querySelector(".artboard-frame");
          if (img && frame) {
            updateArtboardImage(img, frame, card, true);
          }
        }
      }
      if (state.edit.cardId === cardId) {
        refreshActiveInspect(state.edit.selectedEl && state.edit.selectedEl.selector);
      }
    });

    es.addEventListener("presence", (evt) => {
      setConnStatus("live");
      const payload = safeJsonParse(evt.data);
      if (!payload) return;
      if (payload.project && payload.project !== state.project) return;
      state.agents = Array.isArray(payload.agents) ? payload.agents : [];
      state.claims = Array.isArray(payload.claims) ? payload.claims : [];
      renderPresence();
      updateCardsPresenceChrome();
    });

    es.addEventListener("selection", (evt) => {
      const payload = safeJsonParse(evt.data);
      if (!payload || !payload.selection) return;
      if (payload.project && payload.project !== state.project) return;
      state.selection = payload.selection;
    });

    es.addEventListener("broadcast", (evt) => {
      const payload = safeJsonParse(evt.data);
      if (!payload || !payload.message) return;
      if (payload.project && payload.project !== state.project) return;
      const msg = payload.message;
      showToast(msg.text || "", {
        agent: msg.agent || "Agent",
        color: agentColorOf(msg.agent),
        cardId: msg.cardId || null,
        duration: 9000,
      });
    });
  }

  function safeJsonParse(raw) {
    try {
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }

  // =========================================================================
  // Camera, Adaptive Dot Grid & Scale Buckets
  // =========================================================================

  function applyCamera() {
    const { x, y, z } = state.camera;
    // In two dimensions, as everything on the board: it is then painted into the one layer of the screen. With a layer of its own (translate3d,
    // will-change, an animated transform or opacity) Safari keeps what is on it at the size of the board, three times: 2 GB for 100 cards.
    dom.stage.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
    scaleLabels();
    keepViewSoon();

    // Adaptive dot-grid spacing: keep screen dot spacing cleanly between 16px and 38px
    let step = 32;
    while (step * z < 16) step *= 2;
    while (step * z > 38) step /= 2;
    const sizePx = step * z;
    const gx = ((x % sizePx) + sizePx) % sizePx;
    const gy = ((y % sizePx) + sizePx) % sizePx;
    const dotR = z < 0.28 ? 0.9 : 1.15;

    dom.viewport.style.setProperty("--grid-size", `${sizePx.toFixed(2)}px`);
    dom.viewport.style.setProperty("--grid-x", `${gx.toFixed(2)}px`);
    dom.viewport.style.setProperty("--grid-y", `${gy.toFixed(2)}px`);
    dom.viewport.style.setProperty("--grid-dot-r", `${dotR}px`);

    setText(dom.btnZoomReset, `${Math.round(z * 100)}%`);
    showCursorNames();

    askPicturesAfterMove();
    news("camera");
  }

  // Labels, handles and cursors keep their size on the screen. Each is told the scale by itself, when it changes and, of the titles, only those on
  // the screen: a custom property of the board is a new style for everything on it at each step of a zoom, and Safari keeps those for minutes.
  const LABELS_AROUND = 200; // pixels beside the screen, as a title is above its card

  function scaleLabels() {
    const invZ = 1 / state.camera.z;
    // How large titles and labels are at least: the same at 10x as at 4x.
    const leastLabel = Math.min(1, 4 * invZ);
    const titleScale = clamp(invZ, 0.75 * leastLabel, 2.35);
    const areaScale = clamp(invZ, 0.78 * leastLabel, 2.1);
    for (const card of state.cards) {
      const node = state.cardDom.get(card.id);
      const scale = card.kind === "area" ? areaScale : titleScale;
      if (!node || node.labelScale === scale) continue;
      const label = node.querySelector(".card-title-strip, .area-tab");
      if (!label) continue;
      if (card.kind !== "area" && Math.max(...besideScreen(onScreen(card), state.screen)) > LABELS_AROUND) continue;
      node.labelScale = scale;
      label.style.transform = `scale(${scale})`;
      if (card.kind !== "area") label.style.maxWidth = `${(100 / scale).toFixed(4)}%`;
    }
    for (const node of [dom.layerEdit.firstChild && dom.layerEdit, state.inlineText && state.inlineText.area]) {
      if (!node || node.labelScale === invZ) continue;
      node.labelScale = invZ;
      node.style.setProperty("--inv-z", String(invZ));
      node.style.setProperty("--least-label", String(leastLabel));
    }
    for (const node of state.cursorDom.values()) {
      if (node.labelScale === invZ) continue;
      node.labelScale = invZ;
      node.firstChild.style.transform = `scale(${invZ})`;
    }
  }

  // Of a node with nothing but text. `textContent` makes a new node each time, also when it says the same.
  function setText(node, text) {
    if (node.textContent === text) return;
    if (node.firstChild && node.firstChild === node.lastChild) node.firstChild.data = text;
    else node.textContent = text;
  }

  function cancelCameraAnim() {
    if (state.cameraAnim) {
      cancelAnimationFrame(state.cameraAnim);
      state.cameraAnim = null;
    }
  }

  function animateCameraTo(target, durationMs = 260) {
    cancelCameraAnim();
    state.fitted = null;
    const start = { x: state.camera.x, y: state.camera.y, z: state.camera.z };
    const t0 = performance.now();
    const step = (now) => {
      const p = clamp((now - t0) / durationMs, 0, 1);
      const ease = 1 - Math.pow(1 - p, 3);
      state.camera.x = start.x + (target.x - start.x) * ease;
      state.camera.y = start.y + (target.y - start.y) * ease;
      state.camera.z = start.z + (target.z - start.z) * ease;
      applyCamera();
      if (p < 1) {
        state.cameraAnim = requestAnimationFrame(step);
      } else {
        state.cameraAnim = null;
        state.camera = { ...target }; // not a rounding error beside it
      }
    };
    state.cameraAnim = requestAnimationFrame(step);
  }

  function zoomAroundScreenPoint(factor, clientX, clientY) {
    cancelCameraAnim();
    const rect = dom.viewport.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const oldZ = state.camera.z;
    const newZ = clamp(oldZ * factor, MIN_ZOOM, MAX_ZOOM);
    const ratio = newZ / oldZ;
    state.camera.x = sx - (sx - state.camera.x) * ratio;
    state.camera.y = sy - (sy - state.camera.y) * ratio;
    state.camera.z = newZ;
    applyCamera();
  }

  function resetZoomTo100() {
    const rect = dom.viewport.getBoundingClientRect();
    const cx = rect.width * 0.5;
    const cy = rect.height * 0.5;
    const wx = (cx - state.camera.x) / state.camera.z;
    const wy = (cy - state.camera.y) / state.camera.z;
    animateCameraTo({ x: cx - wx, y: cy - wy, z: 1.0 }, 200);
  }

  function computeFitCamera(cards, padTop = MARGINS.top, padBottom = MARGINS.bottom, padSide = MARGINS.side) {
    const rect = dom.viewport.getBoundingClientRect();
    const vw = Math.max(200, rect.width);
    const vh = Math.max(200, rect.height);
    if (!cards.length) {
      return { x: vw * 0.15, y: vh * 0.15, z: 0.65 };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const c of cards) {
      minX = Math.min(minX, c.x);
      minY = Math.min(minY, c.y - 28);
      maxX = Math.max(maxX, c.x + Math.max(c.w || 100, 1));
      maxY = Math.max(maxY, c.y + Math.max(c.h || 100, 1));
    }
    const bw = Math.max(100, maxX - minX);
    const bh = Math.max(100, maxY - minY);
    const availW = Math.max(120, vw - padSide * 2);
    const availH = Math.max(120, vh - padTop - padBottom);
    const z = clamp(Math.min(availW / bw, availH / bh), MIN_ZOOM, 1.35);
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const centerScreenX = vw * 0.5;
    const centerScreenY = padTop + availH * 0.5;
    return {
      x: centerScreenX - cx * z,
      y: centerScreenY - cy * z,
      z,
    };
  }

  // -------------------------------------------------------------------------
  // The view of last time: a page that is opened again shows the place where the person was
  // -------------------------------------------------------------------------

  let viewTimer = 0;
  let placed = null; // the view that was brought back, and the camera it gave, until the person moves

  const viewKey = () => STORAGE_VIEW + (state.board ? `${state.board}/` : "") + state.project;

  const isCamera = (a) => Boolean(a) && a.x === state.camera.x && a.y === state.camera.y && a.z === state.camera.z;

  // As the point in the middle, so that it holds in a window of another size. Everything at once is no place: the next time all is shown again.
  function keepView() {
    clearTimeout(viewTimer);
    viewTimer = 0;
    if (READ_ONLY || !state.boardReady || !state.hasFittedProject || state.cards.length === 0) return;
    const { x, y, z } = state.camera;
    const { width, height } = dom.viewport.getBoundingClientRect();
    if (!width || !height) return;
    try {
      if (isCamera(state.fitted)) localStorage.removeItem(viewKey());
      else localStorage.setItem(viewKey(), JSON.stringify({ x: (width / 2 - x) / z, y: (height / 2 - y) / z, z }));
    } catch (_) {}
  }

  function keepViewSoon() {
    if (!READ_ONLY && !viewTimer) viewTimer = setTimeout(keepView, 500);
  }

  function placeView(view) {
    const { width, height } = dom.viewport.getBoundingClientRect();
    const camera = { x: width / 2 - view.x * view.z, y: height / 2 - view.y * view.z, z: view.z };
    const seen = (c) => c.x * view.z + camera.x < width && (c.x + (c.w || 0)) * view.z + camera.x > 0 && c.y * view.z + camera.y < height && (c.y + (c.h || 0)) * view.z + camera.y > 0;
    if (!state.cards.some(seen)) return false;
    cancelCameraAnim();
    state.camera = camera;
    state.fitted = null;
    placed = { view, camera: { ...camera } };
    applyCamera();
    return true;
  }

  function openView() {
    placed = null;
    if (!READ_ONLY) {
      let view = null;
      try {
        view = safeJsonParse(localStorage.getItem(viewKey()) || "");
      } catch (_) {}
      if (view && [view.x, view.y, view.z].every(Number.isFinite) && view.z >= MIN_ZOOM && view.z <= MAX_ZOOM && placeView(view)) return;
    }
    fitAll(false);
  }

  function fitAll(animate = true) {
    const target = computeFitCamera(state.cards);
    if (animate) {
      animateCameraTo(target, 280);
    } else {
      cancelCameraAnim();
      state.camera = target;
      applyCamera();
    }
    state.fitted = { ...target };
  }

  function focusCard(cardId, opts = {}) {
    const card = getCard(cardId);
    if (!card) return;
    const rect = dom.viewport.getBoundingClientRect();
    const inspectorW =
      opts.accountForInspector && window.innerWidth > 720 ? 324 : 0;
    const availW = Math.max(160, rect.width - inspectorW - 110);
    const availH = Math.max(160, rect.height - 170);
    const z = clamp(
      Math.min(availW / Math.max(card.w, 120), availH / Math.max(card.h, 120)),
      0.25,
      1.6
    );
    const cx = card.x + card.w * 0.5;
    const cy = card.y + card.h * 0.5;
    const targetX = (rect.width - inspectorW) * 0.5 - cx * z;
    const targetY = rect.height * 0.5 - cy * z;
    animateCameraTo({ x: targetX, y: targetY, z }, 280);
  }

  function focusPoint(wx, wy) {
    const rect = dom.viewport.getBoundingClientRect();
    const z = clamp(state.camera.z, 0.45, 1.25);
    animateCameraTo(
      {
        x: rect.width * 0.5 - wx * z,
        y: rect.height * 0.5 - wy * z,
        z,
      },
      260
    );
  }

  // =========================================================================
  // Pictures of artboards and image cards
  // =========================================================================
  // One list of what the screen needs now, best first, and a few requests at a time. A picture that is
  // shown stays until a better or a newer one is ready to be painted.

  // Pixels for each CSS pixel of the design. The server draws nothing smaller than the first.
  const PICTURE_SCALES = [0.25, 0.5, 1, 2];
  // Nobody sees that a picture is stretched by this much.
  const PICTURE_STRETCH = 1.15;
  const PICTURES_AT_ONCE = 16;
  const LARGE_AT_ONCE = 4; // from scale 1 on
  const PICTURES_SETTLE_MS = 180;
  const PICTURE_BYTES = 96 * 1024 * 1024; // of all pictures on the cards, unpacked
  const PICTURE_SCREENS = 5; // and, down to half of that, not more than so many times what fills the screen: 50 MB on a phone
  // Chrome keeps the file and the unpacked picture of each <img> it has painted, also after that is gone, and the same picture in a new <img> is
  // another one to it: 200 MB after three minutes of moving about. So there the <img> itself comes back; what it has unpacked, Chrome drops when
  // memory is short. Safari would keep it unpacked.
  const PICTURES_KEPT = "userAgentData" in navigator ? 300 : 0; // on a large screen; their files are 0.2 MB each

  // The file of an image card, a photo of 12 million pixels say, takes 48 MB unpacked. However small it is seen, Safari keeps a quarter of that for
  // each one on the screen. So there the page makes copies of it, this many pixels on the longer side, each when it is needed first, and shows the
  // smallest that is sharp. Chrome unpacks a file only as large as it is seen, and drops that when it needs room: copies would take more than they save.
  const COPIES_PHOTOS = !("userAgentData" in navigator);
  const PHOTO_SIDES = [256, 512, 1024, 2048, Infinity]; // the last is the file itself
  const PHOTOS_AT_ONCE = 32; // beside PICTURES_AT_ONCE: designs do not wait for them
  const PHOTO_BYTES = 48 * 1024 * 1024; // of files that wait for their copies, or are on their way to that

  // The <img> of an artboard or of an image card.
  function shownPicture(card) {
    const node = state.cardDom.get(card.id);
    return node ? node.querySelector(".artboard-img, .card-image-el") : null;
  }

  // What the picture of a card is made from: while that is the same, only its size can be wrong. "" for none.
  function pictureKey(card) {
    return card.kind === "image" ? resolveImageUrl(card, state.project) : artboardRenderUrl(card, "");
  }

  function onScreen(card) {
    const { x, y, z } = state.camera;
    const left = x + card.x * z;
    const top = y + card.y * z;
    return { left, top, right: left + Math.max(card.w || 160, 1) * z, bottom: top + Math.max(card.h || 80, 1) * z };
  }

  // Pixels for each CSS pixel of the design, so that it is sharp where it is seen now.
  function neededScale(card) {
    const { left, top, right, bottom } = onScreen(card);
    if (card.kind === "image") return (Math.max(right - left, bottom - top) * (window.devicePixelRatio || 1)) / PICTURE_STRETCH; // of PHOTO_SIDES
    const designWidth = Array.isArray(card.viewport) && card.viewport[0] > 0 ? card.viewport[0] : card.w || 1;
    return ((right - left) * (window.devicePixelRatio || 1)) / designWidth / PICTURE_STRETCH;
  }

  // How much of PICTURE_BYTES this screen gets.
  function pictureShare() {
    const { width, height } = state.screen;
    return clamp((PICTURE_SCREENS * width * height * (window.devicePixelRatio || 1) ** 2 * 4) / PICTURE_BYTES, 0.5, 1);
  }

  // How far a card is beside the screen, in pixels; below 0 where it is on it.
  function besideScreen({ left, top, right, bottom }, screen) {
    return [Math.max(-right, left - screen.width), Math.max(-bottom, top - screen.height)];
  }

  function isSeen(card) {
    return Boolean(card) && Math.max(...besideScreen(onScreen(card), state.screen)) < 0;
  }

  // What of this card should be loaded now, or null. For more than the last scale there are tiles.
  function wantedPicture(card, screen) {
    const photo = card.kind === "image";
    const img = shownPicture(card);
    const key = img && pictureKey(card);
    if (!key || comingPictures.has(card.id)) return null;
    const { left, top, right, bottom } = onScreen(card);
    const [outX, outY] = besideScreen({ left, top, right, bottom }, screen);
    if (outX > screen.width || outY > screen.height) return null; // more than one screen away
    const visible = outX < 0 && outY < 0;
    const close = outX < screen.width / 2 && outY < screen.height / 2;
    const fresh = img.dataset.key === key;
    const need = neededScale(card);
    // Sharp before it comes into view. Farther away the smallest will do.
    const scales = photo ? PHOTO_SIDES : PICTURE_SCALES;
    let scale = close ? scales.find((s) => s >= need) || 2 : scales[0];
    if (photo && !mayCopy(state.photos.get(key), scale)) scale = Infinity;
    const have = Number(img.dataset.scale);
    if (fresh && (have === scale || (have > scale && !state.picturesFull))) return null;
    const url = photo ? key : artboardRenderUrl(card, scale);
    // One that failed is not asked for again on every repaint, see askLater.
    if (img.dataset.failedUrl === url && Date.now() < Number(img.dataset.askAgainAt)) return null;
    return {
      id: card.id,
      key,
      scale,
      url,
      photo,
      beside: visible ? 0 : 1,
      soft: fresh ? 1 : 0, // nothing there, or an outdated one, before one that is only too small
      far: Math.hypot((left + right - screen.width) / 2, (top + bottom - screen.height) / 2),
    };
  }

  function refreshPictures() {
    const screen = dom.viewport.getBoundingClientRect();
    freePictures(screen);
    const wants = [];
    for (const card of state.cards) {
      const want = wantedPicture(card, screen);
      if (want) wants.push(want);
    }
    wants.sort((a, b) => a.beside - b.beside || a.soft - b.soft || a.far - b.far);
    // What no longer helps makes room. One that is smaller than wanted by now may finish: it is on its way.
    const byId = new Map(wants.map((want) => [want.id, want]));
    for (const [id, job] of state.pictureJobs) {
      const want = byId.get(id);
      if (want && want.key === job.key && (job.stop || job.scale <= want.scale)) continue; // of a photo each size needs the file
      state.pictureJobs.delete(id);
      if (job.stop) job.stop.abort();
      if (!job.had) job.next.src = ""; // ends the request
    }
    const photos = new Set(state.cards.filter((card) => card.kind === "image").map(pictureKey));
    for (const [key, photo] of state.photos) {
      if (photos.has(key)) continue;
      for (const at of photo.copies.values()) URL.revokeObjectURL(at);
      state.photos.delete(key);
      state.photoSizes.delete(key);
    }
    state.pictureWants = wants;
    startPictures();
    refreshTiles(screen);
  }

  // Above that the pictures that are farthest from the screen go, and what is seen gets the size that is needed there. The smallest ones stay as
  // long as all together are under PICTURE_BYTES: they are 0.2 MB each, and are what is seen after zooming out.
  function freePictures(screen) {
    const most = PICTURE_BYTES * pictureShare();
    let bytes = 0;
    let large = 0;
    const away = [];
    for (const card of state.cards) {
      const img = shownPicture(card);
      if (!img || !img.naturalWidth) continue;
      const photo = card.kind === "image";
      if (photo && !COPIES_PHOTOS) continue; // Chrome does it by itself
      const size = img.naturalWidth * img.naturalHeight * 4;
      const small = photo ? size <= PHOTO_SIDES[0] ** 2 * 4 : Number(img.dataset.scale) === PICTURE_SCALES[0];
      const [outX, outY] = besideScreen(onScreen(card), screen);
      bytes += size;
      if (!small) large += size;
      if (photo && small) continue; // it has no preview under it, and would come into view empty
      // Nearer than one screen it would be asked for again.
      if (outX > screen.width || outY > screen.height) away.push({ card, photo, img, size, small, far: Math.max(outX / screen.width, outY / screen.height) });
    }
    away.sort((a, b) => a.small - b.small || b.far - a.far);
    for (const { card, photo, img, size, small } of away) {
      if (bytes <= PICTURE_BYTES && (small || large <= most)) continue;
      bytes -= size;
      if (!small) large -= size;
      const none = new Image();
      none.className = img.className;
      none.alt = img.alt;
      none.draggable = false;
      const smallest = photo && state.photos.get(pictureKey(card))?.copies.get(PHOTO_SIDES[0]);
      if (smallest) {
        none.src = smallest;
        Object.assign(none.dataset, { key: pictureKey(card), scale: PHOTO_SIDES[0] });
      }
      letGo(img, none, true);
      if (!photo) updateArtboardImage(none, none.closest(".artboard-frame"), card, false);
    }
    state.picturesFull = large > most || bytes > PICTURE_BYTES;
  }

  // Takes an <img> off the page; `again` when it may be wanted again. Without its address, or the browser keeps the picture for a while. That goes
  // first: Chrome keeps an <img> that loses its address when it is off the page already, until the page is closed.
  function letGo(img, next, again = false) {
    const { currentUrl } = img.dataset; // a tile has none
    if (again && PICTURES_KEPT && currentUrl) {
      state.picturesKept.set(currentUrl, img);
      if (state.picturesKept.size > PICTURES_KEPT * pictureShare()) state.picturesKept.delete(state.picturesKept.keys().next().value);
    } else {
      img.removeAttribute("src");
    }
    if (next) img.replaceWith(next);
    else img.remove();
  }

  function startPictures() {
    if (Date.now() < state.picturesHeldUntil) return;
    const jobs = state.pictureJobs;
    const designs = [...jobs.values()].filter((job) => !job.stop);
    let some = designs.length;
    let large = designs.filter((job) => job.scale >= 1).length;
    for (const want of state.pictureWants) {
      if (jobs.has(want.id)) continue;
      if (want.photo) {
        if (jobs.size - some < PHOTOS_AT_ONCE && hasRoom(want)) loadPhoto(want);
      } else if (some < PICTURES_AT_ONCE && (want.scale < 1 || large < LARGE_AT_ONCE)) {
        some += 1;
        if (want.scale >= 1) large += 1;
        loadPicture(want);
      }
    }
  }

  // Whether the file of a photo may be held too. How large it is the server says when it comes: until then it counts nothing.
  function hasRoom({ key, scale }) {
    if (!COPIES_PHOTOS || state.photos.get(key)?.copies.has(scale)) return true;
    const held = [...state.photosHeld].reduce((sum, job) => sum + job.bytes, 0);
    return !held || held + (state.photoSizes.get(key) || 1) <= PHOTO_BYTES;
  }

  // The name of a stored picture, which the server says with the board: it is had without asking the board.
  function storedPicture(card, scale) {
    const ready = state.ready.get(card.id);
    return (ready && ready.key === artboardRenderUrl(card, "") && ready.objects[scale]) || null;
  }

  // What is seen is decoded before it is shown, so that nothing flickers. What is beside the screen is not: a browser
  // keeps what was decoded and never painted, also after the page let the picture go (300 MB in Chrome after a minute of moving about).
  function unpack(img, seen) {
    return new Promise((done) => {
      if (!seen()) return done();
      setTimeout(done, 1000); // a page in the background may never get to that
      img.decode().then(done, done);
    });
  }

  // Whether it has come.
  function loadImage(img, src, seen) {
    return new Promise((done) => {
      img.decoding = "sync"; // else it may come into view as an empty place first
      img.onerror = () => done(false);
      img.onload = () => unpack(img, seen).then(() => done(true));
      img.src = src;
    });
  }

  async function loadPicture({ id, key, scale, url, beside }) {
    const had = state.picturesKept.get(url);
    const next = had || new Image();
    const job = { key, scale, next, had };
    state.pictureJobs.set(id, job);
    next.fetchPriority = beside ? "low" : "high";
    const stored = storedPicture(getCard(id), scale);
    let held = false;
    const checked = had || stored ? null : await checkEarly(id, key, scale, url, () => state.pictureJobs.get(id) === job);
    if (state.pictureJobs.get(id) !== job) return; // stopped
    if (checked === true) {
      state.pictureJobs.delete(id);
      askPictures();
      return;
    }
    // One that was let go is still in the browser's cache. An <img> would have it ask the server whether that has changed, which the address says.
    const kept = checked || (!had && !stored && state.picturesHad.has(url) && (await fetch(url, { cache: "force-cache" }).then((res) => (res.ok ? res.blob() : null), () => null)));
    if (state.pictureJobs.get(id) !== job) return; // stopped
    const keptAt = kept ? URL.createObjectURL(kept) : "";
    const seen = () => isSeen(getCard(id));
    const ready = had ? await unpack(had, seen).then(() => true) : await loadImage(next, stored ? onBoard(`${state.picturesAt}/picture/${stored}`) : keptAt || url, seen);
    if (ready) state.picturesHad.add(url);
    if (keptAt) URL.revokeObjectURL(keptAt);
    if (!ready && stored && state.pictureJobs.get(id) === job) {
      // An <img> does not say why. Too many requests are no reason to ask the board instead.
      held = Date.now() < state.picturesHeldUntil || holdPictures(await fetch(onBoard(`/picture/${stored}`)).catch(() => null));
    }
    if (state.pictureJobs.get(id) !== job) return; // stopped
    state.pictureJobs.delete(id);
    const card = getCard(id);
    const node = state.cardDom.get(id);
    if (held) {
      // It keeps its name, and is asked for again later.
    } else if (!ready && stored) {
      // Gone since, or its server is: the board has it, or draws it.
      const known = state.ready.get(id);
      if (known && known.objects[scale] === stored) delete known.objects[scale];
    } else if (card && node && artboardRenderUrl(card, "") === key) {
      showPicture(node, card, next, { key, scale, url, ready });
    }
    askPictures();
  }

  // Whether there may be such a copy of a file. As long as nothing is known of it there may.
  function mayCopy(photo, side) {
    return COPIES_PHOTOS && side < Infinity && (!photo || side * PICTURE_STRETCH < photo.longest);
  }

  function loadPhoto(want) {
    const job = { key: want.key, scale: want.scale, next: new Image(), stop: new AbortController(), bytes: 0 };
    state.pictureJobs.set(want.id, job);
    state.photosHeld.add(job);
    showPhoto(want, job).finally(() => {
      state.photosHeld.delete(job);
      askPictures();
    });
  }

  // Nothing is known of the file, not even whether there may be copies: reading it failed, once.
  function isUnknown(photo) {
    return !photo || photo.longest === Infinity;
  }

  // The file of an image card, or a copy of it.
  async function showPhoto({ id, key, scale }, job) {
    const { next } = job;
    const stopped = () => state.pictureJobs.get(id) !== job;
    const seen = () => COPIES_PHOTOS && isSeen(getCard(id)); // `decode` has Chrome unpack all of it
    const had = state.photos.get(key);
    let copy = had && had.copies.get(scale);
    let at = copy || key;
    let res = null;
    next.fetchPriority = "low"; // designs first: they are small
    if (COPIES_PHOTOS && !copy) {
      job.bytes = state.photoSizes.get(key) || 0;
      // One that was let go is still in the browser's cache. That of another server only an <img> may have.
      res = await fetch(key, { credentials: "same-origin", cache: state.picturesHad.has(key) ? "force-cache" : "default", priority: "low", signal: job.stop.signal }).catch(() => null);
      if (stopped()) return;
      if (res && res.ok) {
        const bytes = Number(res.headers.get("content-length")) || PHOTO_BYTES / 4;
        state.photoSizes.set(key, bytes);
        if (!job.bytes && !hasRoom({ key, scale })) {
          state.pictureJobs.delete(id); // it is asked for again when there is room
          job.stop.abort();
          return;
        }
        job.bytes = bytes;
      }
      const file = res && res.ok ? await res.blob().catch(() => null) : null;
      if (stopped()) return;
      if (holdPictures(res)) at = "";
      // The smallest too: it is what stays when a larger one is let go.
      const sides = [scale, PHOTO_SIDES[0]].filter((side) => mayCopy(had, side) && !(had && had.copies.has(side)));
      if (file && sides.length) {
        // One at a time: each may take 48 MB until its copies are there.
        state.photosMade = state.photosMade.then(() => (stopped() ? null : copyPhoto(key, file, sides))).catch(() => {});
        await state.photosMade;
        copy = state.photos.get(key)?.copies.get(scale);
      }
      if (stopped()) return;
      // Not the whole file because there was no room for a moment to make a small one: what is shown stays, and a little later there may be.
      const later = file && mayCopy(state.photos.get(key), scale);
      at = copy || (file && !later ? URL.createObjectURL(file) : res ? "" : key);
    }
    const ready = Boolean(at) && (await loadImage(next, at, seen));
    if (!ready && !res && !copy && !stopped() && Date.now() >= state.picturesHeldUntil) {
      res = await fetch(key).catch(() => null); // an <img> does not say why
      holdPictures(res);
    }
    if (ready) state.picturesHad.add(key);
    if (at && at !== copy && at !== key) URL.revokeObjectURL(at);
    if (stopped()) return;
    state.pictureJobs.delete(id);
    // Safari's copies end with its network process, which it may end when memory is short. The next one is made from the file.
    if (!ready && copy) {
      state.photos.get(key)?.copies.delete(scale);
      URL.revokeObjectURL(copy);
    }
    const card = getCard(id);
    const old = card && shownPicture(card);
    if (!old || pictureKey(card) !== key) {
      // Gone, or it has another file by now.
    } else if (!ready && copy && !res) {
      // One from before: at once.
    } else if (ready) {
      next.className = old.className;
      next.alt = old.alt;
      next.draggable = false;
      Object.assign(next.dataset, { key, scale: copy ? scale : Infinity });
      letGo(old, next);
    } else if (Date.now() >= state.picturesHeldUntil && !askLater(old, key, res) && !old.hasAttribute("src")) {
      old.src = key; // the browser shows that it is broken
    }
  }

  async function copyPhoto(key, file, sides) {
    let photo = state.photos.get(key);
    sides = sides.filter((side) => !photo?.copies.has(side)); // made meanwhile, for the same card before it was moved away and back
    if (!sides.length) return;
    if (!photo) {
      const start = await file.slice(0, 4096).text(); // throws when the file ended with Safari's network process: then nothing is known of it
      // The first bytes say what it is, and not its name: a JPEG begins with three that are no text. All others may be transparent.
      photo = { longest: 0, copies: new Map(), type: /^\ufffd{3}/.test(start) ? "image/jpeg" : "image/webp" };
      state.photos.set(key, photo);
      // What moves would stand still, and an SVG is sharp at any size.
      if (/svg/.test(file.type) || /^GIF8|ANIM|acTL|avis/.test(start)) return;
    }
    // Unlike an <img> it can be closed, and is gone then. What fails for want of memory may do so once: a second time it is no picture for this.
    const whole = await createImageBitmap(file).catch((err) => {
      if (isUnknown(photo)) photo.longest = 0;
      else if (!photo.longest) photo.longest = Infinity;
      throw err;
    });
    photo.longest = Math.max(whole.width, whole.height);
    for (const side of new Set(sides)) {
      if (!mayCopy(photo, side)) continue;
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round((whole.width * side) / photo.longest));
      canvas.height = Math.max(1, Math.round((whole.height * side) / photo.longest));
      const context = contextOf(canvas);
      context.imageSmoothingQuality = "high";
      context.drawImage(whole, 0, 0, canvas.width, canvas.height);
      if (side === PHOTO_SIDES[0]) {
        photo.copies.set(side, canvas.toDataURL(photo.type, 0.9)); // some 10 KB that the page has itself: it must be there whatever else ends
      } else {
        const copy = await new Promise((done) => canvas.toBlob(done, photo.type, 0.9));
        if (copy && state.photos.get(key) === photo) photo.copies.set(side, URL.createObjectURL(copy));
      }
      canvas.width = 0; // Safari keeps a canvas for a while
    }
    whole.close(); // before `toBlob` that would take Safari 0.4 s longer
  }

  // Photos of phones have more colours than sRGB. A browser that does not know the word throws.
  function contextOf(canvas) {
    try {
      return canvas.getContext("2d", { colorSpace: "display-p3" });
    } catch (_) {
      return canvas.getContext("2d");
    }
  }

  // After "too many requests" nothing is asked for until that is allowed again. Whether `res` says so.
  function holdPictures(res) {
    if (!res || res.status !== 429) return false;
    const wait = clamp(Number(res.headers.get("retry-after")) || 5, 1, 60) * 1000;
    state.picturesHeldUntil = Date.now() + wait;
    setTimeout(refreshPictures, wait + 50);
    return true;
  }

  // The new picture of a design that this page changes comes with the answer to the change (worker/src/edit-picture.ts), so that nobody waits
  // for one more way there and back. It is shown at once, but not taken for right: its key says so, and the page asks for the picture as
  // ever, with the tag of this one. Mostly the server then says "the same", without any bytes. Whatever fails here, the page asks as ever.
  const EDIT_PICTURE = "application/x-napkin-edit";
  // From the change on. Until then the picture is not asked for as well. After that the server gives who asks the one it is drawing.
  const EDIT_PICTURE_MS = 4000;
  const comingPictures = new Map(); // card -> what `pictureWithChange` gave last

  function pictureWithChange(cardId) {
    const card = getCard(cardId);
    if (!card || card.kind !== "artboard" || !isSeen(card) || !window.ReadableStream) return null;
    const need = neededScale(card);
    const scale = PICTURE_SCALES.find((s) => s >= need) || 2;
    const coming = { cardId, scale, project: state.project, revision: null, reads: false, ask: `&picture=${encodeURIComponent(cardId)}&scale=${scale}` };
    comingPictures.get(cardId)?.stop?.(); // nobody will show that one, and a browser has few connections
    comingPictures.set(cardId, coming);
    coming.timer = setTimeout(pictureCame, EDIT_PICTURE_MS, coming);
    return coming;
  }

  // Or will not come any more, or not soon.
  function pictureCame(coming) {
    clearTimeout(coming.timer);
    coming.stop?.();
    if (comingPictures.get(coming.cardId) !== coming) return;
    comingPictures.delete(coming.cardId);
    askPictures();
  }

  // The answer, as soon as it is there. The picture may still be drawn then, and nobody waits for it here.
  async function answerBeforePicture(res, coming) {
    const reader = res.body.getReader();
    let had = new Uint8Array(0);
    const take = async (length) => {
      const parts = [had];
      let size = had.length;
      while (size < length) {
        const { done, value } = await reader.read();
        if (done) throw new Error("The answer ended too early");
        parts.push(value);
        size += value.length;
      }
      const all = new Uint8Array(size);
      let at = 0;
      for (const part of parts) {
        all.set(part, at);
        at += part.length;
      }
      had = all.subarray(length);
      return all.subarray(0, length);
    };
    const takeJson = async () => {
      const length = await take(4);
      return JSON.parse(new TextDecoder().decode(await take(new DataView(length.buffer, length.byteOffset, 4).getUint32(0))));
    };
    const stop = () => reader.cancel().catch(() => {}); // else the connection is taken until the picture ends
    // Cut off here, the change is saved all the same: the server answers after that. As with any other answer that cannot be read.
    const data = await takeJson().catch(() => ({}));
    if (!data.revision || comingPictures.get(coming.cardId) !== coming) {
      stop();
      return data;
    }
    coming.stop = stop;
    coming.revision = data.revision;
    coming.reads = true;
    (async () => {
      const { status, etag, type, size } = await takeJson();
      if (status === 200 && etag && size) await showEarly(coming, new Blob([await take(size)], { type }), etag);
    })()
      .catch(() => {})
      .finally(() => pictureCame(coming));
    return data;
  }

  async function showEarly(coming, file, etag) {
    const { cardId, scale } = coming;
    // Not over a picture that was asked for meanwhile, nor when the design or the board is another one by now.
    const place = () => {
      const card = state.project === coming.project && comingPictures.get(cardId) === coming ? getCard(cardId) : null;
      const node = card && card.revision === coming.revision ? state.cardDom.get(cardId) : null;
      const old = node && shownPicture(card);
      return old && old.dataset.key !== artboardRenderUrl(card, "") ? { card, node } : null;
    };
    await new Promise((done) => setTimeout(done)); // whoever made the change first hears that it is saved
    if (!place()) return;
    const next = new Image();
    const at = URL.createObjectURL(file);
    const ready = await loadImage(next, at, () => isSeen(getCard(cardId)));
    URL.revokeObjectURL(at);
    const here = ready && next.naturalWidth ? place() : null;
    if (!here || (PICTURE_SCALES.find((s) => s >= neededScale(here.card)) || 2) > scale) return; // seen from nearer by now
    next.dataset.etag = etag;
    showPicture(here.node, here.card, next, { key: `early ${etag}`, scale, url: artboardRenderUrl(here.card, scale), ready });
  }

  // What the server says of a picture that `showEarly` put there: true when it is the right one, and has its key now, or the right one.
  async function checkEarly(id, key, scale, url, isStill) {
    const card = getCard(id);
    const early = card && shownPicture(card);
    if (!early || !early.dataset.etag || Number(early.dataset.scale) !== scale) return null;
    const res = await fetch(url, { credentials: "same-origin", headers: buildHeaders({ "If-None-Match": early.dataset.etag }) }).catch(() => null);
    if (res && res.status === 200) return res.blob().catch(() => null);
    if (!res || res.status !== 304 || !isStill() || !early.isConnected) return null;
    const now = getCard(id);
    if (!now || artboardRenderUrl(now, "") !== key) return null;
    Object.assign(early.dataset, { key, currentUrl: url });
    for (const name of ["failedUrl", "triedUrl", "passing"]) delete early.dataset[name];
    return true;
  }

  function showPicture(node, card, next, { key, scale, url, ready }) {
    const frame = node.querySelector(".artboard-frame");
    const old = frame.querySelector(".artboard-img");
    frame.classList.remove("is-loading");
    if (!ready) {
      Object.assign(old.dataset, { failedUrl: url, askAgainAt: Infinity, passing: "yes", failure: (state.failures += 1) });
      pictureFailed(old, frame, card.id, key, url);
      return;
    }
    clearArtboardError(frame);
    // Where its memory is short the server draws smaller than asked.
    if (old.dataset.key === key && old.naturalWidth >= next.naturalWidth && !(state.picturesFull && scale < Number(old.dataset.scale))) {
      old.dataset.scale = String(scale);
      return;
    }
    next.className = "artboard-img";
    next.alt = old.alt;
    next.draggable = false;
    Object.assign(next.dataset, { key, scale, currentUrl: url });
    for (const name of ["failedUrl", "triedUrl", "passing"]) delete next.dataset[name]; // of one that was let go
    state.picturesKept.delete(url);
    letGo(old, next, old.dataset.key === key);
    // Sharp parts of an older design go with its picture, all at once.
    if (old.dataset.key !== key) {
      dropTiles((tile) => tile.id === card.id && tile.key !== key);
      for (const [at, img] of state.picturesKept) if (img.dataset.key === old.dataset.key) state.picturesKept.delete(at);
    }
    if (!frame.classList.contains("has-preview")) return;
    if (!isSeen(card) || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      showPreview(frame, "");
      return;
    }
    fadeIn(next, () => showPreview(frame, ""));
  }

  // Step by step: of an animation of a custom property Safari keeps something each time, 8 MB a minute where pictures come and go. An
  // animated `opacity` would make a layer, see applyCamera.
  function fadeIn(img, done) {
    const began = performance.now();
    const step = () => {
      const part = clamp((performance.now() - began) / 180, 0, 1);
      img.style.opacity = part < 1 ? String(1 - (1 - part) ** 2) : "";
      if (part < 1) requestAnimationFrame(step);
      else done();
    };
    step();
  }

  // Tiles: seen from near, sharp parts of a design lie over its picture, which stays. Only what is on the screen
  // and a little around it is asked for, the middle first. A part that is missing shows the picture below it.

  const TILE = 512; // pixels from one to the next; each has one px of the design more, so that they overlap
  const TILE_SCALES = [2, 4, 8];
  const TILES_AT_ONCE = 6;
  // The board draws one at a time, and those it was asked for cannot be taken back.
  const SLOW_TILES_AT_ONCE = 2;
  const SLOW_TILE_MS = 600;
  const TILES_AROUND = 0.25; // of the shorter side of the screen
  const TILES_KEPT = 80; // that are not needed now, on a large screen

  // The scale of the tiles that a card needs now, 0 for none.
  function tileScale(card, img) {
    if (!Array.isArray(card.viewport)) return 0;
    // Where its memory is short the server has drawn it smaller than asked. Then no larger picture comes, whatever its scale.
    const largest = PICTURE_SCALES[PICTURE_SCALES.length - 1];
    const asked = Number(img.dataset.scale);
    const less = img.naturalWidth < Math.floor(card.viewport[0] * asked);
    const have = asked >= largest || less ? img.naturalWidth / card.viewport[0] : largest;
    const need = neededScale(card);
    if (need <= have) return 0;
    const key = artboardRenderUrl(card, "");
    if (img.dataset.key !== key) return 0; // its picture comes first
    const limit = state.tileLimits.get(card.id);
    const scale = Math.min(TILE_SCALES.find((s) => s >= need) || 8, limit && limit.key === key ? limit.most : 8);
    return scale > have ? scale : 0;
  }

  // The picture of a card lies inside its border, whose width is for the browser to say.
  function pictureSize(node) {
    const { width, height } = getComputedStyle(node.querySelector(".artboard-frame"));
    return [parseFloat(width), parseFloat(height)];
  }

  function wantedTiles(card, node, scale, screen) {
    const outer = onScreen(card);
    const [w, h] = pictureSize(node).map((side) => side * state.camera.z);
    const left = (outer.left + outer.right - w) / 2;
    const top = (outer.top + outer.bottom - h) / 2;
    // Of a tile on the screen.
    const wide = ((TILE / scale) * w) / card.viewport[0];
    const high = ((TILE / scale) * h) / card.viewport[1];
    const more = Math.min(screen.width, screen.height) * TILES_AROUND;
    const [across, down] = card.viewport.map((side) => Math.ceil((side * scale) / TILE));
    const first = (from, size) => Math.max(0, Math.floor((-more - from) / size));
    const last = (from, size, length, count) => Math.min(count - 1, Math.floor((length + more - from) / size));
    const key = artboardRenderUrl(card, "");
    const wants = [];
    for (let y = first(top, high); y <= last(top, high, screen.height, down); y++) {
      for (let x = first(left, wide); x <= last(left, wide, screen.width, across); x++) {
        const atX = left + x * wide;
        const atY = top + y * high;
        wants.push({
          id: card.id,
          key,
          scale,
          x,
          y,
          url: `${artboardRenderUrl(card, scale)}&tile=${x},${y}`,
          beside: atX < screen.width && atY < screen.height && atX + wide > 0 && atY + high > 0 ? 0 : 1,
          far: Math.hypot(atX + wide / 2 - screen.width / 2, atY + high / 2 - screen.height / 2),
        });
      }
    }
    return wants;
  }

  function refreshTiles(screen) {
    const wants = new Map();
    const done = new Set(); // cards that have all they need, so that tiles of another scale may go
    for (const card of state.cards) {
      const node = card.kind === "artboard" ? state.cardDom.get(card.id) : null;
      const img = node && node.querySelector(".artboard-img");
      if (!img) continue;
      const scale = tileScale(card, img);
      if (!scale && !node.querySelector(".artboard-tile")) continue;
      const tiles = scale ? wantedTiles(card, node, scale, screen) : [];
      if (scale && node.querySelector(".artboard-tile")) tilesLayer(node, card); // the card may have another size
      for (const tile of tiles) wants.set(tile.url, tile);
      const missing = scale ? tiles.some((tile) => !tile.beside && !(state.tiles.get(tile.url) || {}).img) : wantedPicture(card, screen) || img.dataset.key !== artboardRenderUrl(card, "");
      if (!missing) done.add(`${card.id} ${scale}`);
    }
    dropTiles((tile) => !getCard(tile.id) || [...TILE_SCALES, 0].some((s) => s !== tile.scale && done.has(`${tile.id} ${s}`)));
    for (const url of wants.keys()) {
      const tile = state.tiles.get(url);
      if (tile && state.tiles.delete(url)) state.tiles.set(url, tile); // needed last
    }
    let spare = [...state.tiles.keys()].filter((url) => !wants.has(url)).length - TILES_KEPT * pictureShare();
    dropTiles((tile, url) => !wants.has(url) && spare-- > 0);
    state.tileWants = [...wants.values()].sort((a, b) => a.beside - b.beside || a.far - b.far);
    startTiles();
  }

  // One that is on its way stays until it is there, as the board draws it anyway.
  function dropTiles(which) {
    for (const [url, tile] of state.tiles) {
      if (!tile.img || !which(tile, url)) continue;
      state.tiles.delete(url);
      letGo(tile.img);
    }
  }

  function startTiles() {
    if (Date.now() < state.tilesHeldUntil) return;
    const most = state.tileMs > SLOW_TILE_MS ? SLOW_TILES_AT_ONCE : TILES_AT_ONCE;
    let busy = [...state.tiles.values()].filter((tile) => !tile.img).length;
    for (const want of state.tileWants) {
      if (busy >= most) return;
      if (state.tiles.has(want.url)) continue;
      busy += 1;
      loadTile(want);
    }
  }

  async function loadTile(tile) {
    const { id, key, scale, x, y, url, beside } = tile;
    const asked = state.cardDom.get(id);
    state.tiles.set(url, tile);
    const began = performance.now();
    const res = await fetch(url, { credentials: "same-origin", headers: buildHeaders(), priority: beside ? "low" : "high" }).catch(() => null);
    const blob = res && res.ok ? await res.blob().catch(() => null) : null;
    const img = new Image();
    const at = blob ? URL.createObjectURL(blob) : "";
    const ready = blob && (await loadImage(img, at, () => !beside));
    if (blob) state.tileMs = performance.now() - began;
    if (blob) URL.revokeObjectURL(at); // else the browser keeps the file until the page is closed
    state.tiles.delete(url);
    const card = getCard(id);
    const node = state.cardDom.get(id);
    const picture = node && node.querySelector(".artboard-img");
    if (!ready || !img.naturalWidth) {
      tileFailed(tile, res, node === asked);
    } else if (card && picture && picture.dataset.key === key && artboardRenderUrl(card, "") === key) {
      Object.assign(img, { className: "artboard-tile", alt: "", draggable: false });
      const side = TILE / scale;
      Object.assign(img.style, { left: `${x * side}px`, top: `${y * side}px`, width: `${img.naturalWidth / scale}px`, height: `${img.naturalHeight / scale}px`, zIndex: scale });
      tilesLayer(node, card).append(img);
      state.tiles.set(url, { ...tile, img });
    } // else it is of an older design
    askPictures();
  }

  // `stayed`: the card was on the board all the time. If not, that there is no such part says nothing of the card that undo brought back.
  function tileFailed({ id, key, scale }, res, stayed) {
    if (res && res.status === 429) {
      holdTiles(clamp(Number(res.headers.get("retry-after")) || 5, 1, 60) * 1000);
      return;
    }
    const none = res && (res.status === 400 || res.status === 404); // the board has no such part, or no such card any more
    if (none && !stayed) return;
    // Anything else says nothing about the design: the network or the server may be back soon.
    if (!res || (res.status !== 413 && !none)) {
      holdTiles(RENDER_RETRY_MS);
      return;
    }
    // Too heavy for this scale: the next smaller one, until the design changes.
    const known = state.tileLimits.get(id);
    const most = known && known.key === key ? known.most : 8;
    state.tileLimits.set(id, { key, most: Math.min(most, scale > TILE_SCALES[0] && !none ? scale / 2 : 0) });
  }

  function holdTiles(ms) {
    state.tilesHeldUntil = Date.now() + ms;
    setTimeout(refreshPictures, ms + 50);
  }

  // As large as the design and scaled to its picture: a browser puts a picture on whole CSS pixels before it scales the board, which
  // in pixels of the card would show from near.
  function tilesLayer(node, card) {
    const frame = node.querySelector(".artboard-frame");
    let layer = frame.querySelector(".artboard-tiles");
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "artboard-tiles";
      frame.append(layer);
    }
    const [width, height] = card.viewport;
    const [w, h] = pictureSize(node);
    Object.assign(layer.style, { width: `${width}px`, height: `${height}px`, transform: `scale(${w / width}, ${h / height})` });
    return layer;
  }

  // Under the picture, until that is there. "" takes it away.
  function showPreview(frame, preview) {
    frame.classList.toggle("has-preview", Boolean(preview));
    frame.style.backgroundImage = preview ? `url("data:image/png;base64,${preview}")` : "";
  }

  // At the end of this turn, once for all the cards that ask.
  function askPictures() {
    if (state.picturesAsked) return;
    state.picturesAsked = true;
    queueMicrotask(() => {
      state.picturesAsked = false;
      refreshPictures();
    });
  }

  // Also on the way, as other cards come into view. Only a zoom is waited for: until it ends nobody knows the scale.
  function askPicturesAfterMove() {
    const { z } = state.camera;
    if (state.picturesTimer && state.picturesZoom === z) return;
    clearTimeout(state.picturesTimer);
    state.picturesZoom = z;
    state.picturesTimer = setTimeout(() => {
      state.picturesTimer = null;
      refreshPictures();
    }, PICTURES_SETTLE_MS);
  }

  function updateArtboardImage(img, frame, card, forceReload) {
    if (forceReload) {
      delete img.dataset.key;
      delete img.dataset.failedUrl;
      delete img.dataset.triedUrl;
      for (const scale of PICTURE_SCALES) for (const had of [state.picturesHad, state.picturesKept]) had.delete(artboardRenderUrl(card, scale));
    }
    if (!img.dataset.currentUrl) {
      const ready = state.ready.get(card.id);
      const preview = ready && ready.key === artboardRenderUrl(card, "") ? ready.preview : "";
      showPreview(frame, preview);
      frame.classList.toggle("is-loading", !preview && !img.dataset.failedUrl);
    }
    askPictures();
  }

  // Most failures pass by themselves: a heavy page took all of the board's memory for a moment. So what is shown stays, and the
  // same picture is asked for again, before anybody hears of it.
  const PICTURE_WAITS_MS = [1000, 4000, 15000];
  // Then it is asked for only when the page looks at what it needs, and no sooner than this. What the server refuses may still be put right
  // without a word to the page: a file that was missing is there.
  const REFUSED_MS = 60000;

  // Whether the picture that failed with this answer comes by itself. `askAgainAt` keeps everybody else from asking meanwhile.
  function askLater(img, url, res, soon = false) {
    const held = holdPictures(res);
    const lasting = !held && res && !res.ok && res.status < 500;
    const tries = img.dataset.triedUrl === url ? Number(img.dataset.tries) : 0;
    const again = held || (!lasting && tries < PICTURE_WAITS_MS.length);
    Object.assign(img.dataset, { failedUrl: url, triedUrl: url, tries: again && !held ? tries + 1 : tries });
    const failure = String((state.failures += 1));
    img.dataset.failure = failure;
    img.dataset.askAgainAt = again ? Infinity : Date.now() + (lasting ? REFUSED_MS : PICTURE_WAITS_MS[PICTURE_WAITS_MS.length - 1]);
    if (lasting) delete img.dataset.passing;
    else img.dataset.passing = "yes";
    if (again) {
      setTimeout(() => {
        if (img.dataset.failure !== failure) return;
        delete img.dataset.failedUrl;
        askPictures();
      }, held || soon ? 0 : PICTURE_WAITS_MS[tries]);
    }
    return again;
  }

  // The page is connected again: what failed while the server was away, or still waits for an answer, is worth a try now.
  function askFailedAgain() {
    for (const img of dom.stage.querySelectorAll("img[data-passing]")) {
      for (const name of ["failedUrl", "triedUrl", "passing"]) delete img.dataset[name];
    }
    askPictures();
  }

  async function pictureFailed(img, frame, cardId, key, url) {
    const { failure } = img.dataset;
    frame.classList.toggle("is-loading", !img.dataset.currentUrl && !frame.classList.contains("has-preview"));
    // An <img> cannot say why it failed; ask the same URL for the server's reason.
    const res = await fetch(url, { credentials: "same-origin", headers: buildHeaders() }).catch(() => null);
    const body = res && !res.ok ? await res.json().catch(() => null) : null;
    const card = getCard(cardId);
    if (!img.isConnected || img.dataset.failedUrl !== url || img.dataset.failure !== failure) return;
    if (!card || artboardRenderUrl(card, "") !== key) {
      delete img.dataset.failedUrl; // the design is another one by now, but may be this one again
      return;
    }
    if (askLater(img, url, res, res?.ok)) return;
    frame.classList.remove("is-loading");
    showArtboardError(img, frame, cardId, res ? body : { error: "The server could not be reached." });
  }

  // An artboard that could not be rendered says so on the card, with the server's reason and a
  // Retry. If an older picture is on screen it stays, under a note that it is out of date.
  function showArtboardError(img, frame, cardId, body) {
    let box = frame.querySelector(".artboard-error");
    if (!box) {
      box = document.createElement("div");
      box.className = "artboard-error";
      const title = document.createElement("div");
      title.className = "artboard-error-title";
      const detail = document.createElement("div");
      detail.className = "artboard-error-detail";
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "artboard-retry";
      retry.textContent = "Retry";
      retry.addEventListener("pointerdown", (e) => e.stopPropagation());
      retry.addEventListener("click", (e) => {
        e.stopPropagation();
        const card = getCard(cardId);
        if (card) updateArtboardImage(frame.querySelector(".artboard-img"), frame, card, true);
      });
      box.append(title, detail, retry);
      frame.appendChild(box);
    }
    frame.classList.add("is-failed");
    box.querySelector(".artboard-error-title").textContent = img.dataset.currentUrl
      ? "Could not refresh this artboard"
      : "Could not render this artboard";
    const detail = box.querySelector(".artboard-error-detail");
    detail.textContent = !body || !body.error ? "" : body.code === "permission_denied" ? `${body.error} Access to the file was refused.` : body.error;
  }

  function clearArtboardError(frame) {
    frame.classList.remove("is-failed");
    const box = frame.querySelector(".artboard-error");
    if (box) box.remove();
  }

  function retryFailedArtboards() {
    for (const [id, node] of state.cardDom.entries()) {
      const frame = node.querySelector(".artboard-frame.is-failed");
      const img = node.querySelector(".artboard-img");
      const card = getCard(id);
      if (frame && img && card) updateArtboardImage(img, frame, card, true);
    }
  }

  // =========================================================================
  // Card, Edge, Presence & Edit Overlay Rendering
  // =========================================================================

  function renderBoard() {
    const seen = new Set();
    let artboardTotal = 0;

    for (const card of state.cards) {
      seen.add(card.id);
      if (card.kind === "artboard") artboardTotal += 1;

      let el = state.cardDom.get(card.id);
      if (!el || el.dataset.kind !== card.kind) {
        if (el) el.remove();
        el = createCardElement(card);
        state.cardDom.set(card.id, el);
        if (card.kind === "area") {
          dom.layerAreas.appendChild(el);
        } else {
          dom.layerCards.appendChild(el);
        }
      }

      const at = cardLiveRect(card);
      el.style.transform = `translate(${at.x}px, ${at.y}px)`;
      el.style.width = `${Math.max(card.w || 160, 1)}px`;
      el.style.height = `${Math.max(card.h || 80, 1)}px`;

      updateCardContent(el, card);
    }

    for (const [id, node] of state.cardDom.entries()) {
      if (!seen.has(id)) {
        node.remove();
        state.cardDom.delete(id);
        state.tileLimits.delete(id); // its tiles may have been refused because it was going
        askPictures(); // also lets go what the page has of it
      }
    }

    dom.artboardCount.textContent =
      artboardTotal === 1 ? "1 artboard" : `${artboardTotal} artboards`;

    updateCardsSelectionAndModeClasses();
    updateCardsPresenceChrome();
    renderEdges();
    renderEditOverlay();
    scaleLabels();
    news("board");
  }

  function createCardElement(card) {
    const el = document.createElement("div");
    el.className = `card card-${card.kind}`;
    el.dataset.cardId = card.id;
    el.dataset.kind = card.kind;

    if (card.kind === "artboard") {
      const strip = document.createElement("div");
      strip.className = "card-title-strip";

      const code = document.createElement("span");
      code.className = "code-pill is-hidden";

      const title = document.createElement("span");
      title.className = "card-title-text";

      const dots = document.createElement("span");
      dots.className = "card-agent-dots";

      const claimBadge = document.createElement("span");
      claimBadge.className = "claim-badge is-hidden";

      strip.append(code, title, dots, claimBadge);

      const frame = document.createElement("div");
      frame.className = "artboard-frame is-loading";

      const img = document.createElement("img");
      img.className = "artboard-img";
      img.alt = cardLabel(card);
      img.draggable = false;
      frame.appendChild(img);

      el.append(strip, frame);
    } else if (card.kind === "note" || card.kind === "idea") {
      const header = document.createElement("div");
      header.className = "note-header is-hidden";
      const code = document.createElement("span");
      code.className = "code-pill is-hidden";
      const title = document.createElement("span");
      title.className = "note-title";
      header.append(code, title);

      const body = document.createElement("div");
      body.className = "note-body";

      const footer = document.createElement("div");
      footer.className = "note-footer is-hidden";

      el.append(header, body, footer);
    } else if (card.kind === "area") {
      const tab = document.createElement("div");
      tab.className = "area-tab";
      el.appendChild(tab);
    } else if (card.kind === "image") {
      const strip = document.createElement("div");
      strip.className = "card-title-strip";
      const code = document.createElement("span");
      code.className = "code-pill is-hidden";
      const title = document.createElement("span");
      title.className = "card-title-text";
      strip.append(code, title);

      const img = document.createElement("img");
      img.className = "card-image-el";
      img.draggable = false;

      el.append(strip, img);
    } else if (card.kind === "shape") {
      const svg = document.createElementNS(SVG_NS, "svg");
      svg.classList.add("shape-svg");
      const label = document.createElement("div");
      label.className = "shape-label";
      el.append(svg, label);
    } else if (card.kind === "ink") {
      const svg = document.createElementNS(SVG_NS, "svg");
      svg.classList.add("ink-svg");
      el.appendChild(svg);
    }

    return el;
  }

  function updateCardContent(el, card) {
    if (card.kind === "artboard") {
      const codeEl = el.querySelector(".code-pill");
      const titleEl = el.querySelector(".card-title-text");
      const frame = el.querySelector(".artboard-frame");
      const img = el.querySelector(".artboard-img");

      if (card.code) {
        codeEl.textContent = card.code;
        codeEl.classList.remove("is-hidden");
      } else {
        codeEl.classList.add("is-hidden");
      }
      const label = cardLabel(card);
      setText(titleEl, label);
      titleEl.title = label;
      img.alt = label;
      updateArtboardImage(img, frame, card, false);
    } else if (card.kind === "note" || card.kind === "idea") {
      const sig = JSON.stringify([
        card.code || "",
        card.title || "",
        card.text || "",
        card.pin ? [card.pin.tag, card.pin.line] : null,
        card.picked || "",
        card.answered || [],
      ]);
      if (el.dataset.sig === sig) return;
      el.dataset.sig = sig;

      const header = el.querySelector(".note-header");
      const codeEl = header.querySelector(".code-pill");
      const titleEl = header.querySelector(".note-title");
      const body = el.querySelector(".note-body");
      const footer = el.querySelector(".note-footer");

      if (card.code || card.title) {
        header.classList.remove("is-hidden");
        codeEl.textContent = card.code || "";
        codeEl.classList.toggle("is-hidden", !card.code);
        titleEl.textContent = card.title || "";
      } else {
        header.classList.add("is-hidden");
      }

      renderMentionText(body, card.text || "");

      footer.textContent = "";
      if (card.pin) {
        const pinPill = document.createElement("span");
        pinPill.className = "note-meta-pill";
        pinPill.textContent = `pin · ${card.pin.tag || "el"}${card.pin.line ? ` L${card.pin.line}` : ""}`;
        footer.appendChild(pinPill);
      }
      if (card.answered && card.answered.length > 0) {
        const ansPill = document.createElement("span");
        ansPill.className = "note-meta-pill is-done";
        ansPill.textContent = `done · ${card.answered.join(", ")}`;
        footer.appendChild(ansPill);
      } else if (card.picked) {
        const pickPill = document.createElement("span");
        pickPill.className = "note-meta-pill";
        pickPill.textContent = `picked · ${card.picked}`;
        footer.appendChild(pickPill);
      }
      footer.classList.toggle("is-hidden", footer.childNodes.length === 0);
    } else if (card.kind === "area") {
      const tab = el.querySelector(".area-tab");
      tab.textContent = card.title || card.text || "Area";
    } else if (card.kind === "image") {
      const codeEl = el.querySelector(".code-pill");
      const titleEl = el.querySelector(".card-title-text");
      const img = el.querySelector(".card-image-el");
      if (card.code) {
        codeEl.textContent = card.code;
        codeEl.classList.remove("is-hidden");
      } else {
        codeEl.classList.add("is-hidden");
      }
      const label = cardLabel(card);
      titleEl.textContent = label;
      titleEl.title = label;
      img.alt = label;
      askPictures();
    } else if (card.kind === "shape") {
      renderShapeCard(el, card);
    } else if (card.kind === "ink") {
      renderInkCard(el, card);
    }
  }

  function renderShapeCard(el, card) {
    const sig = JSON.stringify([
      card.figure || "rect",
      card.color || "ink",
      Boolean(card.fill),
      card.w,
      card.h,
      card.text || card.title || "",
      card.points || null,
      state.theme,
    ]);
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;

    const svg = el.querySelector(".shape-svg");
    const label = el.querySelector(".shape-label");
    svg.textContent = "";
    const w = Math.max(card.w || 120, 4);
    const h = Math.max(card.h || 80, 4);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);

    const stroke = inkColorValue(card.color);
    const fill = card.fill ? `${stroke}26` : "none";
    const fig = card.figure || "rect";

    if (fig === "ellipse") {
      const node = document.createElementNS(SVG_NS, "ellipse");
      node.setAttribute("cx", String(w / 2));
      node.setAttribute("cy", String(h / 2));
      node.setAttribute("rx", String(Math.max(w / 2 - 2, 1)));
      node.setAttribute("ry", String(Math.max(h / 2 - 2, 1)));
      node.setAttribute("stroke", stroke);
      node.setAttribute("stroke-width", "2.2");
      node.setAttribute("fill", fill);
      svg.appendChild(node);
    } else if (fig === "triangle") {
      const node = document.createElementNS(SVG_NS, "polygon");
      node.setAttribute("points", `${w / 2},2 ${w - 2},${h - 2} 2,${h - 2}`);
      node.setAttribute("stroke", stroke);
      node.setAttribute("stroke-width", "2.2");
      node.setAttribute("stroke-linejoin", "round");
      node.setAttribute("fill", fill);
      svg.appendChild(node);
    } else if (fig === "diamond") {
      const node = document.createElementNS(SVG_NS, "polygon");
      node.setAttribute("points", `${w / 2},2 ${w - 2},${h / 2} ${w / 2},${h - 2} 2,${h / 2}`);
      node.setAttribute("stroke", stroke);
      node.setAttribute("stroke-width", "2.2");
      node.setAttribute("stroke-linejoin", "round");
      node.setAttribute("fill", fill);
      svg.appendChild(node);
    } else if (fig === "star") {
      const pts = [];
      const cx = w / 2;
      const cy = h / 2;
      const rx = w / 2 - 3;
      const ry = h / 2 - 3;
      for (let i = 0; i < 10; i += 1) {
        const ang = -Math.PI / 2 + (i * Math.PI) / 5;
        const r = i % 2 === 0 ? 1 : 0.45;
        pts.push(`${(cx + Math.cos(ang) * rx * r).toFixed(1)},${(cy + Math.sin(ang) * ry * r).toFixed(1)}`);
      }
      const node = document.createElementNS(SVG_NS, "polygon");
      node.setAttribute("points", pts.join(" "));
      node.setAttribute("stroke", stroke);
      node.setAttribute("stroke-width", "2.2");
      node.setAttribute("stroke-linejoin", "round");
      node.setAttribute("fill", fill);
      svg.appendChild(node);
    } else if (fig === "line" || fig === "arrow") {
      const pts = Array.isArray(card.points) && card.points.length >= 4
        ? card.points
        : [0, h / 2, w, h / 2];
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", String(pts[0]));
      line.setAttribute("y1", String(pts[1]));
      line.setAttribute("x2", String(pts[2]));
      line.setAttribute("y2", String(pts[3]));
      line.setAttribute("stroke", stroke);
      line.setAttribute("stroke-width", "2.4");
      line.setAttribute("stroke-linecap", "round");
      if (fig === "arrow") {
        line.style.color = stroke;
        line.setAttribute("marker-end", "url(#edge-arrow)");
      }
      svg.appendChild(line);
    } else {
      const node = document.createElementNS(SVG_NS, "rect");
      node.setAttribute("x", "1.5");
      node.setAttribute("y", "1.5");
      node.setAttribute("width", String(Math.max(w - 3, 1)));
      node.setAttribute("height", String(Math.max(h - 3, 1)));
      node.setAttribute("rx", "10");
      node.setAttribute("stroke", stroke);
      node.setAttribute("stroke-width", "2.2");
      node.setAttribute("fill", fill);
      svg.appendChild(node);
    }

    label.textContent = card.text || card.title || "";
  }

  function renderInkCard(el, card) {
    const sig = JSON.stringify([card.points || [], card.color || "ink", card.ink || "pen", state.theme]);
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;

    const svg = el.querySelector(".ink-svg");
    svg.textContent = "";
    const pts = Array.isArray(card.points) ? card.points : [];
    if (pts.length < 4) return;
    const pairs = [];
    for (let i = 0; i + 1 < pts.length; i += 2) {
      pairs.push(`${pts[i].toFixed(1)},${pts[i + 1].toFixed(1)}`);
    }
    const poly = document.createElementNS(SVG_NS, "polyline");
    poly.setAttribute("points", pairs.join(" "));
    poly.setAttribute("fill", "none");
    poly.setAttribute("stroke", inkColorValue(card.color));
    poly.setAttribute("stroke-linecap", "round");
    poly.setAttribute("stroke-linejoin", "round");
    if (card.ink === "marker") {
      poly.setAttribute("stroke-width", "12");
      poly.setAttribute("stroke-opacity", "0.42");
    } else {
      poly.setAttribute("stroke-width", "3");
      poly.setAttribute("stroke-opacity", "0.95");
    }
    svg.appendChild(poly);
  }

  function updateCardsSelectionAndModeClasses() {
    const editId = state.edit.cardId;
    for (const card of state.cards) {
      const el = state.cardDom.get(card.id);
      if (!el) continue;
      el.classList.toggle("is-selected", state.selectedIds.has(card.id) && !editId);
      el.classList.toggle("is-active-edit", editId === card.id);
      el.classList.toggle("is-dimmed", Boolean(editId && editId !== card.id));
    }
    news("selection");
  }

  function updateCardsPresenceChrome() {
    for (const card of state.cards) {
      const el = state.cardDom.get(card.id);
      if (!el) continue;

      const claim = getClaimForCard(card.id);
      el.classList.toggle("is-claimed", Boolean(claim));
      if (isNews(el, claim ? [agentColorOf(claim.agent)] : [])) {
        if (claim) {
          el.style.setProperty("--claim-color", agentColorOf(claim.agent));
        } else {
          el.style.removeProperty("--claim-color");
        }
      }

      if (card.kind === "artboard") {
        const dots = el.querySelector(".card-agent-dots");
        const claimBadge = el.querySelector(".claim-badge");

        if (dots) {
          const onCard = state.agents
            .filter((a) => a.cardId === card.id)
            .map((ag) => [ag.color || agentColorOf(ag.name), `${ag.name} (${STATUS_LABELS[ag.status] || ag.status || "active"})`]);
          showEach(dots, onCard, "span", "card-agent-dot", (dot, [color, title]) => {
            dot.style.backgroundColor = color;
            dot.title = title;
          });
        }

        if (claimBadge) {
          if (claim) {
            if (claimBadge.dataset.agent !== claim.agent) {
              claimBadge.textContent = "";
              const lockSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
              lockSvg.setAttribute("viewBox", "0 0 12 12");
              lockSvg.setAttribute("width", "10");
              lockSvg.setAttribute("height", "10");
              lockSvg.setAttribute("fill", "none");
              lockSvg.setAttribute("stroke", "currentColor");
              lockSvg.setAttribute("stroke-width", "1.4");
              lockSvg.setAttribute("aria-hidden", "true");
              lockSvg.style.marginRight = "4px";
              lockSvg.style.verticalAlign = "-1px";
              const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
              rect.setAttribute("x", "2.2");
              rect.setAttribute("y", "5.4");
              rect.setAttribute("width", "7.6");
              rect.setAttribute("height", "5.2");
              rect.setAttribute("rx", "1.4");
              const arc = document.createElementNS("http://www.w3.org/2000/svg", "path");
              arc.setAttribute("d", "M3.8 5.4V3.8a2.2 2.2 0 0 1 4.4 0v1.6");
              lockSvg.appendChild(rect);
              lockSvg.appendChild(arc);
              claimBadge.appendChild(lockSvg);
              claimBadge.appendChild(document.createTextNode(claim.agent));
              claimBadge.dataset.agent = claim.agent;
            }
            claimBadge.classList.remove("is-hidden");
          } else {
            delete claimBadge.dataset.agent;
            claimBadge.classList.add("is-hidden");
          }
        }
      }
    }
  }

  function cardLiveRect(card) {
    const g = state.gesture;
    if (g && g.held) {
      // Several at once, by their ids: where each was when the drag began, and how far that has come.
      const from = g.held.get(card.id);
      if (from) return { x: from.x + g.dx, y: from.y + g.dy, w: card.w, h: card.h };
    } else if (g && g.type === "cardDrag" && g.cardId === card.id) {
      return { x: g.curX, y: g.curY, w: card.w, h: card.h };
    }
    return { x: card.x, y: card.y, w: card.w, h: card.h };
  }

  function edgeEndpoints(a, b) {
    const acx = a.x + a.w * 0.5;
    const acy = a.y + a.h * 0.5;
    const bcx = b.x + b.w * 0.5;
    const bcy = b.y + b.h * 0.5;
    const dx = bcx - acx;
    const dy = bcy - acy;

    let x1, y1, x2, y2, c1x, c1y, c2x, c2y;
    if (Math.abs(dx) >= Math.abs(dy)) {
      const sign = dx >= 0 ? 1 : -1;
      x1 = sign > 0 ? a.x + a.w : a.x;
      y1 = acy;
      x2 = sign > 0 ? b.x : b.x + b.w;
      y2 = bcy;
      const bend = clamp(Math.abs(x2 - x1) * 0.45, 36, 180);
      c1x = x1 + sign * bend;
      c1y = y1;
      c2x = x2 - sign * bend;
      c2y = y2;
    } else {
      const sign = dy >= 0 ? 1 : -1;
      x1 = acx;
      y1 = sign > 0 ? a.y + a.h : a.y;
      x2 = bcx;
      y2 = sign > 0 ? b.y : b.y + b.h;
      const bend = clamp(Math.abs(y2 - y1) * 0.45, 36, 180);
      c1x = x1;
      c1y = y1 + sign * bend;
      c2x = x2;
      c2y = y2 - sign * bend;
    }
    return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  }

  function pinWorldPoint(pin) {
    const ab = getCard(pin.artboardId);
    if (!ab || !pin.rect) return null;
    const r = cardLiveRect(ab);
    const vp = ab.viewport || [1920, 1080];
    const sx = r.w / Math.max(vp[0] || 1920, 1);
    const sy = r.h / Math.max(vp[1] || 1080, 1);
    return {
      x: r.x + (pin.rect.x + pin.rect.w * 0.5) * sx,
      y: r.y + (pin.rect.y + pin.rect.h * 0.5) * sy,
    };
  }

  function renderEdges() {
    dom.edgesGroup.textContent = "";
    const byId = new Map();
    for (const c of state.cards) byId.set(c.id, cardLiveRect(c));

    for (const edge of state.edges) {
      const a = byId.get(edge.from);
      const b = byId.get(edge.to);
      if (!a || !b) continue;
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("class", "edge-path");
      path.setAttribute("d", edgeEndpoints(a, b));
      path.setAttribute("marker-end", "url(#edge-arrow)");
      dom.edgesGroup.appendChild(path);
    }

    // Pin leader line when a pinned note is selected
    dom.pinLeaderGroup.textContent = "";
    for (const selId of state.selectedIds) {
      const note = getCard(selId);
      if (!note || !note.pin) continue;
      const target = pinWorldPoint(note.pin);
      if (!target) continue;
      const nr = cardLiveRect(note);
      const ncx = nr.x + nr.w * 0.5;
      const ncy = nr.y + nr.h * 0.5;
      const startX = target.x < ncx ? nr.x : nr.x + nr.w;
      const startY = ncy;
      const midX = (startX + target.x) * 0.5;

      const leader = document.createElementNS(SVG_NS, "path");
      leader.setAttribute("class", "pin-leader-path");
      leader.setAttribute(
        "d",
        `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${midX.toFixed(1)} ${startY.toFixed(1)}, ${midX.toFixed(1)} ${target.y.toFixed(1)}, ${target.x.toFixed(1)} ${target.y.toFixed(1)}`
      );
      dom.pinLeaderGroup.appendChild(leader);

      const dot = document.createElementNS(SVG_NS, "circle");
      dot.setAttribute("class", "pin-leader-dot");
      dot.setAttribute("cx", target.x.toFixed(1));
      dot.setAttribute("cy", target.y.toFixed(1));
      dot.setAttribute("r", "6");
      dom.pinLeaderGroup.appendChild(dot);
    }
  }

  // Whether `what` is shown in this node for the first time. Agents say several times a second where they are, and hardly ever anything else.
  function isNews(node, what) {
    const now = JSON.stringify(what);
    if ((node.shows ?? "[]") === now) return false;
    node.shows = now;
    return true;
  }

  // One element for each of `what`, told only what is new to it. Made anew with all that agents say, Safari's memory would grow with it.
  function showEach(parent, what, tag, className, show) {
    while (parent.children.length > what.length) parent.lastElementChild.remove();
    what.forEach((one, i) => {
      const node = parent.children[i] || parent.appendChild(Object.assign(document.createElement(tag), { className }));
      if (isNews(node, one)) show(node, one);
    });
  }

  // The person's own clicks make them one of the board's agents. On their own page they need no cursor: it would lie over the agent's.
  function otherAgents() {
    const own = sanitizeAgentName(state.agentName).toLowerCase();
    return own ? state.agents.filter((ag) => ag.name.toLowerCase() !== own) : state.agents;
  }

  function renderPresence() {
    news("agents");
    // 1. Top-right overlapping avatar stack + N live pill
    const agents = otherAgents();
    const count = agents.length;

    dom.liveCountPill.classList.toggle("is-hidden", count === 0);
    dom.presenceSep.classList.toggle("is-hidden", count === 0);
    setText(dom.liveCountText, `${count} live`);

    const avatars = agents.map((ag) => [ag.name, ag.color || agentColorOf(ag.name), ag.status, ag.note]);
    showEach(dom.agentAvatars, avatars, "button", "agent-avatar", (btn, [name, col, status, note]) => {
      btn.dataset.agent = name;
      btn.type = "button";
      btn.classList.toggle("is-active", Boolean(status && status !== "idle"));
      btn.style.setProperty("--agent-color", col);
      setText(btn, (name || "?").trim().charAt(0).toUpperCase() || "?");
      btn.title = `${name} · ${STATUS_LABELS[status] || status || "idle"}${note ? ` — ${note}` : ""}`;
      btn.onclick = () => {
        if (following && following.name === name) stopFollowing();
        else follow(name, col);
      };
    });

    // 2. Live colored agent cursors on canvas (reconciled for smooth 120ms CSS transition)
    const seen = new Set();
    for (const ag of agents) {
      if (!ag.cursor || !Number.isFinite(ag.cursor.x) || !Number.isFinite(ag.cursor.y)) {
        continue;
      }
      const key = ag.name.toLowerCase();
      seen.add(key);

      let cursorEl = state.cursorDom.get(key);
      if (!cursorEl) {
        cursorEl = document.createElement("div");
        cursorEl.className = "agent-cursor";

        const inner = document.createElement("div");
        inner.className = "agent-cursor-inner";

        const svg = document.createElementNS(SVG_NS, "svg");
        svg.setAttribute("class", "agent-cursor-arrow");
        svg.setAttribute("viewBox", "0 0 18 18");
        svg.setAttribute("width", "18");
        svg.setAttribute("height", "18");
        const path = document.createElementNS(SVG_NS, "path");
        path.setAttribute("d", "M2 1.5 L15.5 8.8 L9.5 10.6 L7.3 16.5 Z");
        path.setAttribute("stroke", "#ffffff");
        path.setAttribute("stroke-width", "1.4");
        path.setAttribute("stroke-linejoin", "round");
        svg.appendChild(path);

        const pill = document.createElement("div");
        pill.className = "agent-cursor-pill";
        const nameSpan = document.createElement("span");
        nameSpan.className = "agent-cursor-name";
        const statusSpan = document.createElement("span");
        statusSpan.className = "agent-cursor-status";
        const dots = document.createElement("span");
        dots.className = "agent-cursor-dots";
        dots.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
        pill.append(nameSpan, statusSpan, dots);

        inner.append(svg, pill);
        cursorEl.appendChild(inner);
        dom.layerCursors.appendChild(cursorEl);
        state.cursorDom.set(key, cursorEl);
      }

      const col = ag.color || agentColorOf(ag.name);
      cursorEl.style.setProperty("--at-x", `${ag.cursor.x.toFixed(1)}px`);
      cursorEl.style.setProperty("--at-y", `${ag.cursor.y.toFixed(1)}px`);
      const arrowPath = cursorEl.querySelector("path");
      const pill = cursorEl.querySelector(".agent-cursor-pill");
      const nameSpan = cursorEl.querySelector(".agent-cursor-name");
      say(cursorEl, ag);
      if (!isNews(cursorEl, [col, ag.name])) continue;
      if (arrowPath) arrowPath.setAttribute("fill", col);
      if (pill) pill.style.backgroundColor = col;
      if (nameSpan) setText(nameSpan, ag.name);
    }

    for (const [key, node] of state.cursorDom.entries()) {
      if (!seen.has(key)) {
        node.remove();
        state.cursorDom.delete(key);
      }
    }
    showCursorNames();
    scaleLabels();
    keepSaying();
    keepFollowing();
  }

  // -------------------------------------------------------------------------
  // What an agent is at, in a word or two that changes while it works
  // -------------------------------------------------------------------------

  const SAYS_MS = 6500;
  // An agent thinks between two calls. When it is not heard of for longer, nobody knows that it still works.
  const HEARD_MS = 180000;
  const SAYS = {
    editing: ["vibing", "doodling", "tomfoolering", "nudging pixels", "picking colours", "cooking", "kerning", "fiddling"],
    inspecting: ["squinting", "peeking", "pondering", "measuring"],
    rendering: ["inking", "drawing", "polishing"],
  };
  const heard = new Map(); // an agent's name -> { of: what it last was, at: when that came }
  let sayTimer = 0;

  function saysOf(ag) {
    const key = ag.name.toLowerCase();
    const of = JSON.stringify([ag.lastSeenMs, ag.status, ag.note, ag.cardId, ag.cursor]);
    const last = heard.get(key);
    // What was there when the page came may be old.
    if (!last) heard.set(key, { of, at: Math.min(Date.now(), ag.lastSeenMs || Date.now()) });
    else if (last.of !== of) heard.set(key, { of, at: Date.now() });
    const words = SAYS[ag.status];
    if (!words) return ag.status && ag.status !== "idle" ? `· ${STATUS_LABELS[ag.status] || ag.status}` : "";
    if (Date.now() - heard.get(key).at > HEARD_MS) return "· quiet";
    const turn = Math.floor(Date.now() / SAYS_MS) + [...key].reduce((sum, ch) => sum + ch.codePointAt(0), 0); // not all agents say the same
    const own = ag.note && ag.note.length <= 24 ? ag.note : "";
    return `· ${own && turn % 2 ? own : words[(own ? turn >> 1 : turn) % words.length]}`;
  }

  // A new word rises into its place while the label grows or shrinks to it. The dots move as long as the agent works.
  function say(node, ag) {
    const span = node.querySelector(".agent-cursor-status");
    const pill = node.querySelector(".agent-cursor-pill");
    const words = saysOf(ag);
    node.classList.toggle("is-working", Boolean(SAYS[ag.status]) && words !== "· quiet");
    if (span.textContent === words) return;
    const from = span.textContent && !window.matchMedia("(prefers-reduced-motion: reduce)").matches ? pill.offsetWidth : 0;
    setText(span, words);
    if (!from || !words) return;
    const how = { duration: 260, easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
    // Not with transform or opacity: Safari would make a layer for each, and a phone has no memory for those.
    span.animate([{ top: "7px", color: "transparent" }, { top: "0" }], how);
    pill.animate([{ width: `${from}px` }, { width: `${pill.offsetWidth}px` }], how);
  }

  function keepSaying() {
    const works = otherAgents().some((ag) => SAYS[ag.status]);
    if (works && !sayTimer) sayTimer = setInterval(sayAgain, SAYS_MS);
    if (!works && sayTimer) sayTimer = clearInterval(sayTimer) || 0;
  }

  function sayAgain() {
    if (document.hidden) return;
    for (const ag of state.agents) {
      const node = state.cursorDom.get(ag.name.toLowerCase());
      if (node) say(node, ag);
    }
  }

  // -------------------------------------------------------------------------
  // Following an agent: the screen goes where it works, until the person moves or presses anything
  // -------------------------------------------------------------------------

  const FOLLOW_MS = 1200; // at most one move in this time, as an agent can touch many cards at once
  let following = null; // { name, place, at, timer }

  function follow(name, color) {
    stopFollowing();
    following = { name, place: "", at: 0, timer: 0 };
    keepFollowing();
    if (following) showToast(`Following ${name}. Move the board to stop`, { color });
  }

  function stopFollowing() {
    if (!following) return;
    clearTimeout(following.timer);
    following = null;
    showFollowed();
  }

  function showFollowed() {
    news("agents");
    for (const btn of dom.agentAvatars.children) {
      const is = Boolean(following && following.name === btn.dataset.agent);
      btn.classList.toggle("is-followed", is);
      btn.setAttribute("aria-pressed", String(is));
    }
  }

  function keepFollowing() {
    showFollowed();
    if (!following || following.timer) return;
    const ag = state.agents.find((one) => one.name === following.name);
    if (!ag) {
      stopFollowing();
      return;
    }
    const { cursor } = ag;
    const card = ag.cardId && getCard(ag.cardId);
    if (!card && !(cursor && Number.isFinite(cursor.x) && Number.isFinite(cursor.y))) return;
    const place = card ? `${card.id} ${card.x} ${card.y} ${card.w} ${card.h}` : `${Math.round(cursor.x)} ${Math.round(cursor.y)}`;
    if (place === following.place) return;
    const wait = following.at + FOLLOW_MS - Date.now();
    if (wait > 0) {
      following.timer = setTimeout(() => {
        if (!following) return;
        following.timer = 0;
        keepFollowing();
      }, wait);
      return;
    }
    Object.assign(following, { place, at: Date.now() });
    if (card) focusCard(card.id);
    else focusPoint(cursor.x, cursor.y);
  }

  // Seen from far, the names of many agents would cover the designs. Then there are only their arrows.
  function showCursorNames() {
    dom.layerCursors.classList.toggle("no-names", state.cursorDom.size > 3 && state.camera.z < 0.4);
  }

  // =========================================================================
  // Selection Sync to Server
  // =========================================================================

  function syncSelectionToServer() {
    const payload = {
      cardIds: Array.from(state.selectedIds),
    };
    if (state.edit.cardId) {
      payload.activeArtboardId = state.edit.cardId;
      if (!payload.cardIds.includes(state.edit.cardId)) {
        payload.cardIds = [state.edit.cardId];
      }
      if (state.edit.selectedEl && state.edit.inspect) {
        const card = getCard(state.edit.cardId);
        if (card) {
          payload.element = buildElementPin(card, state.edit.inspect, state.edit.selectedEl);
        }
      }
    }
    apiPost("selection.set", payload).catch(() => {});
  }

  function selectOnly(cardId, sync = true) {
    state.selectedIds.clear();
    if (cardId) state.selectedIds.add(cardId);
    updateCardsSelectionAndModeClasses();
    renderEdges();
    if (sync) syncSelectionToServer();
  }

  function toggleSelect(cardId) {
    if (state.selectedIds.has(cardId)) {
      state.selectedIds.delete(cardId);
    } else {
      state.selectedIds.add(cardId);
    }
    updateCardsSelectionAndModeClasses();
    renderEdges();
    syncSelectionToServer();
  }

  // =========================================================================
  // Artboard Edit Mode & Right Floating Inspector
  // =========================================================================

  async function enterArtboardEdit(cardId) {
    const card = getCard(cardId);
    if (!card || card.kind !== "artboard") return;

    state.edit = {
      cardId,
      inspect: null,
      hoverEl: null,
      selectedEl: null,
      overflowOpen: false,
      netFailOpen: false,
      busy: true,
      early: [], // clicks in it before the server said what is where
    };
    state.selectedIds.clear();
    state.selectedIds.add(cardId);

    dom.modePill.textContent = "Edit Artboard · Esc";
    dom.modePill.classList.add("is-edit");
    dom.inspector.classList.remove("is-hidden");

    updateCardsSelectionAndModeClasses();
    renderInspector();
    renderEditOverlay();
    syncSelectionToServer();

    // Frame artboard nicely if zoomed far out or partially offscreen
    const rect = dom.viewport.getBoundingClientRect();
    const screenW = card.w * state.camera.z;
    const screenX = card.x * state.camera.z + state.camera.x;
    const screenY = card.y * state.camera.z + state.camera.y;
    if (
      screenW < 260 ||
      screenX + screenW < 80 ||
      screenX > rect.width - 80 ||
      screenY > rect.height - 80
    ) {
      focusCard(cardId, { accountForInspector: true });
    }

    if (!READ_ONLY) {
      loadFonts();
      readSource(card); // for the first change
    }
    await refreshActiveInspect(null);
  }

  function exitArtboardEdit(opts = {}) {
    if (!state.edit.cardId) return;
    news("edit");
    closeInlineText(true);
    flushNudge();
    state.edit = {
      cardId: null,
      inspect: null,
      hoverEl: null,
      selectedEl: null,
      overflowOpen: false,
      netFailOpen: false,
      busy: false,
      early: [],
    };
    dom.modePill.textContent = "Board";
    dom.modePill.classList.remove("is-edit");
    dom.inspector.classList.add("is-hidden");
    dom.layerEdit.textContent = "";
    updateCardsSelectionAndModeClasses();
    renderEdges();
    if (!opts.silent) {
      syncSelectionToServer();
    }
  }

  let inspectsAsked = 0;
  let inspectShown = 0;
  async function refreshActiveInspect(keepSelector) {
    const cardId = state.edit.cardId;
    if (!cardId) return;
    state.edit.busy = true;
    const chosenSelector = () => (state.edit.selectedEl ? state.edit.selectedEl.selector : null);
    const chosenThen = chosenSelector();
    try {
      const asked = ++inspectsAsked;
      const data = await apiPost("artboard.inspect", { cardId, limit: 400, styles: true });
      if (state.edit.cardId !== cardId) return;
      if (asked < inspectShown) return; // a later look at the page came back first
      inspectShown = asked;
      state.edit.inspect = data;
      // What the person chose while this was on its way stays chosen, or the next change would go to the wrong element.
      if (keepSelector && chosenSelector() === chosenThen && Array.isArray(data.elements)) {
        state.edit.selectedEl =
          data.elements.find((el) => el.selector === keepSelector) || null;
      } else if (state.edit.selectedEl && Array.isArray(data.elements)) {
        const sel = state.edit.selectedEl.selector;
        state.edit.selectedEl = data.elements.find((el) => el.selector === sel) || null;
      }
      state.edit.hoverEl = null;
      renderInspector();
      renderEditOverlay();
      for (const { at, x, y, time } of state.edit.early.splice(0)) {
        const hit = hitTestActiveArtboard(at);
        if (hit) tapElement(hit, x, y, time);
      }
    } catch (err) {
      if (state.edit.cardId === cardId) {
        state.edit.early = [];
        showToast(err.message || "Failed to inspect artboard", { color: "var(--danger)" });
      }
    } finally {
      if (state.edit.cardId === cardId) {
        state.edit.busy = false;
      }
    }
  }

  function artboardRectToWorldBox(card, viewport, elRect) {
    const vw = Math.max((viewport && viewport[0]) || (card.viewport && card.viewport[0]) || 1920, 1);
    const vh = Math.max((viewport && viewport[1]) || (card.viewport && card.viewport[1]) || 1080, 1);
    const sx = card.w / vw;
    const sy = card.h / vh;
    return {
      x: card.x + elRect.x * sx,
      y: card.y + elRect.y * sy,
      w: elRect.w * sx,
      h: elRect.h * sy,
    };
  }

  function hitTestActiveArtboard(world) {
    const cardId = state.edit.cardId;
    const inspect = state.edit.inspect;
    if (!cardId || !inspect || !Array.isArray(inspect.elements)) return null;
    const card = getCard(cardId);
    if (!card) return null;

    if (
      world.x < card.x ||
      world.x > card.x + card.w ||
      world.y < card.y ||
      world.y > card.y + card.h
    ) {
      return null;
    }

    const vp = inspect.viewport || card.viewport || [1920, 1080];
    const ax = ((world.x - card.x) / Math.max(card.w, 1)) * (vp[0] || 1920);
    const ay = ((world.y - card.y) / Math.max(card.h, 1)) * (vp[1] || 1080);

    let best = null;
    let bestArea = Infinity;
    let bestIdx = -1;
    let fallback = null;

    for (let i = 0; i < inspect.elements.length; i += 1) {
      const el = inspect.elements[i];
      const r = el.rect;
      // The page is everywhere, although it has no height when all in it has a place of its own.
      if (isRootEl(el)) {
        fallback = el;
        continue;
      }
      if (!r || r.w <= 0 || r.h <= 0) continue;
      if (ax < r.x || ax > r.x + r.w || ay < r.y || ay > r.y + r.h) continue;
      const area = r.w * r.h;
      if (area < bestArea - 0.5 || (Math.abs(area - bestArea) <= 0.5 && i > bestIdx)) {
        best = el;
        bestArea = area;
        bestIdx = i;
      }
    }
    return best || fallback;
  }

  function renderEditOverlay() {
    dom.layerEdit.textContent = "";
    const cardId = state.edit.cardId;
    if (!cardId) return;
    const card = getCard(cardId);
    if (!card) return;
    const vp = (state.edit.inspect && state.edit.inspect.viewport) || card.viewport || [1920, 1080];

    // Hover outline + badge
    const hov = state.edit.hoverEl;
    if (hov && hov.rect && (!state.edit.selectedEl || hov.selector !== state.edit.selectedEl.selector)) {
      const box = artboardRectToWorldBox(card, vp, hov.rect);
      const div = document.createElement("div");
      div.className = "edit-box edit-box-hover";
      div.style.transform = `translate(${box.x}px, ${box.y}px)`;
      div.style.width = `${Math.max(box.w, 2)}px`;
      div.style.height = `${Math.max(box.h, 2)}px`;

      const badge = document.createElement("div");
      badge.className = "edit-badge edit-badge-hover";
      badge.textContent = `${formatElShort(hov)} · ${Math.round(hov.rect.w)}×${Math.round(hov.rect.h)}`;
      div.appendChild(badge);
      dom.layerEdit.appendChild(div);
    }

    // Selected element outline + badge
    const sel = state.edit.selectedEl;
    if (sel && sel.rect) {
      const box = artboardRectToWorldBox(card, vp, sel.rect);
      const div = document.createElement("div");
      div.className = "edit-box edit-box-selected";
      div.style.transform = `translate(${box.x}px, ${box.y}px)`;
      div.style.width = `${Math.max(box.w, 2)}px`;
      div.style.height = `${Math.max(box.h, 2)}px`;

      const badge = document.createElement("div");
      badge.className = "edit-badge edit-badge-selected";
      badge.textContent = `${formatElShort(sel)}${sel.line ? ` · L${sel.line}` : ""}`;
      div.appendChild(badge);
      if (!READ_ONLY && movableEl(sel) === sel) {
        for (const at of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) {
          const handle = document.createElement("div");
          handle.className = `edit-handle edit-handle-${at}`;
          handle.dataset.handle = at;
          div.appendChild(handle);
        }
      }
      dom.layerEdit.appendChild(div);
    }

    // ElementPin markers for notes pinned to this artboard
    for (const c of state.cards) {
      if (!c.pin || c.pin.artboardId !== cardId) continue;
      const pt = pinWorldPoint(c.pin);
      if (!pt) continue;
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "pin-dot";
      dot.style.left = `${pt.x}px`;
      dot.style.top = `${pt.y}px`;
      dot.title = c.text || `Pinned note (${c.pin.selector})`;
      dot.addEventListener("pointerdown", (e) => e.stopPropagation());
      dot.addEventListener("click", (e) => {
        e.stopPropagation();
        exitArtboardEdit({ silent: true });
        selectOnly(c.id, true);
        focusCard(c.id);
      });
      dom.layerEdit.appendChild(dot);
    }
    scaleLabels();
  }

  function renderInspector() {
    news("edit");
    const cardId = state.edit.cardId;
    if (!cardId) {
      dom.inspector.classList.add("is-hidden");
      return;
    }
    const card = getCard(cardId);
    if (!card) return;

    dom.inspector.classList.remove("is-hidden");
    dom.inspCardTitle.textContent = cardLabel(card);
    if (card.code) {
      dom.inspCardCode.textContent = card.code;
      dom.inspCardCode.classList.remove("is-hidden");
    } else {
      dom.inspCardCode.classList.add("is-hidden");
    }

    // Diagnostics (overflows & netFailures)
    const inspect = state.edit.inspect;
    const overflows = (inspect && Array.isArray(inspect.overflows) && inspect.overflows) || [];
    const netFailures = (inspect && Array.isArray(inspect.netFailures) && inspect.netFailures) || [];
    const hasDiag = overflows.length > 0 || netFailures.length > 0;
    dom.inspDiagnostics.classList.toggle("is-hidden", !hasDiag);

    if (overflows.length > 0) {
      dom.btnDiagOverflows.textContent =
        overflows.length === 1 ? "1 overflow" : `${overflows.length} overflows`;
      dom.btnDiagOverflows.classList.remove("is-hidden");
      dom.btnDiagOverflows.setAttribute("aria-expanded", String(state.edit.overflowOpen));
      dom.diagOverflowsList.classList.toggle("is-hidden", !state.edit.overflowOpen);
      dom.diagOverflowsList.textContent = "";
      if (state.edit.overflowOpen) {
        for (const ov of overflows) {
          const item = document.createElement("button");
          item.type = "button";
          item.className = "diag-item diag-item-btn";
          const title = document.createElement("div");
          title.className = "diag-item-title";
          title.textContent = `${ov.selector || ov.tag}${ov.line ? ` · L${ov.line}` : ""}`;
          const sub = document.createElement("div");
          sub.className = "diag-item-sub";
          const maxPx = Array.isArray(ov.overflowPx)
            ? Math.round(Math.max(...ov.overflowPx))
            : 0;
          const edges = Array.isArray(ov.edges) ? ov.edges.join(", ") : "";
          sub.textContent = `${ov.kind || "overflow"} (${edges}${maxPx ? ` +${maxPx}px` : ""})`;
          item.append(title, sub);
          item.addEventListener("click", () => {
            if (inspect && Array.isArray(inspect.elements)) {
              const found = inspect.elements.find((e) => e.selector === ov.selector);
              if (found) {
                endStyle();
                state.edit.selectedEl = found;
                renderEditOverlay();
                renderInspector();
                syncSelectionToServer();
              }
            }
          });
          dom.diagOverflowsList.appendChild(item);
        }
      }
    } else {
      dom.btnDiagOverflows.classList.add("is-hidden");
      dom.diagOverflowsList.classList.add("is-hidden");
    }

    if (netFailures.length > 0) {
      dom.btnDiagNet.textContent =
        netFailures.length === 1 ? "1 missing asset" : `${netFailures.length} missing assets`;
      dom.btnDiagNet.classList.remove("is-hidden");
      dom.btnDiagNet.setAttribute("aria-expanded", String(state.edit.netFailOpen));
      dom.diagNetList.classList.toggle("is-hidden", !state.edit.netFailOpen);
      dom.diagNetList.textContent = "";
      if (state.edit.netFailOpen) {
        for (const nf of netFailures) {
          const item = document.createElement("div");
          item.className = "diag-item";
          const title = document.createElement("div");
          title.className = "diag-item-title";
          title.textContent = nf.url || "(unknown asset)";
          const sub = document.createElement("div");
          sub.className = "diag-item-sub";
          sub.textContent = nf.reason || "Failed to load";
          item.append(title, sub);
          dom.diagNetList.appendChild(item);
        }
      }
    } else {
      dom.btnDiagNet.classList.add("is-hidden");
      dom.diagNetList.classList.add("is-hidden");
    }

    // Selected Element Body vs Empty Prompt
    const el = state.edit.selectedEl;
    if (!el) {
      dom.inspEmpty.classList.remove("is-hidden");
      dom.inspBody.classList.add("is-hidden");
      return;
    }

    dom.inspEmpty.classList.add("is-hidden");
    dom.inspBody.classList.remove("is-hidden");

    dom.inspTag.textContent = el.tag || "el";
    dom.inspLabel.textContent = el.idAttr
      ? `#${el.idAttr}`
      : el.classes && el.classes.length
        ? `.${el.classes.join(".")}`
        : el.text
          ? el.text.slice(0, 32)
          : "";
    dom.inspSelector.textContent = el.selector || "";
    const fileLabel = basename((inspect && inspect.file) || card.htmlPath || "");
    dom.inspSource.textContent = fileLabel
      ? `${fileLabel}${el.line ? `:${el.line}` : ""}`
      : el.line
        ? `Line ${el.line}`
        : "";

    const r = el.rect || { x: 0, y: 0, w: 0, h: 0 };
    dom.inspX.textContent = String(Math.round(r.x));
    dom.inspY.textContent = String(Math.round(r.y));
    dom.inspW.textContent = String(Math.round(r.w));
    dom.inspH.textContent = String(Math.round(r.h));

    const styles = el.styles || {};
    dom.inspPadding.textContent = styles.padding || "—";
    for (const row of dom.inspBody.querySelectorAll("[data-not-root]")) row.classList.toggle("is-hidden", isRootEl(el));
    dom.inspBold.setAttribute("aria-pressed", String(isBold(styles["font-weight"] || "")));
    dom.inspItalic.setAttribute("aria-pressed", String(isItalic(styles["font-style"] || "")));
    for (const field of styleFields) showStyle(field, styles[field.name] || "");
    showFont(styles["font-family"] || "");

    dom.btnInspEditText.disabled = !el.editableText && !el.text;
  }

  async function patchSelectedElement(patchFields, successToast) {
    const cardId = state.edit.cardId;
    const el = state.edit.selectedEl;
    if (!cardId || !el) return;
    await flushNudge();
    await queueEdit(() => {
      // Quick clicks build on each other: a function gets the element as the change before left it.
      const now = state.edit.cardId === cardId && state.edit.selectedEl;
      const latest = now && now.selector === el.selector ? now : el;
      const fields = typeof patchFields === "function" ? patchFields(latest) : patchFields;
      return patchElement(cardId, latest, fields, successToast);
    });
  }

  // While a change is on its way the person may go on to another element, or to none, and it stays so.
  const choseOther = (el) => !state.edit.selectedEl || state.edit.selectedEl.selector !== el.selector;

  // Of the last change, which may take several steps: the revisions they replaced, and the one there now.
  const stepsOf = { cardId: null, old: new Set(), revision: null };

  // Changes one element in its file and keeps the change for undo. `quiet` leaves looking at the
  // page again to the caller; changes of one `step` are
  // undone together, and `more` says that this is not its first. `source` is the file when the caller just read it, and `of` the
  // revision that `el` was found in when that is not what the panel shows.
  async function patchElement(cardId, el, patchFields, successToast, { quiet = false, step = null, more = false, source = null, of = null } = {}) {
    const card = getCard(cardId);
    if (!card) return null;
    const inspect = state.edit.cardId === cardId ? state.edit.inspect : null;
    const body = Object.assign({ cardId, selector: el.selector }, patchFields);
    try {
      // News of an earlier step of this change may come late, and says a revision that the later steps have replaced.
      const revisionNow = () => of || (more && (stepsOf.cardId === cardId && stepsOf.old.has(card.revision) ? stepsOf.revision : card.revision)) || (inspect && inspect.revision);
      const before = source || rememberedSource(card, revisionNow()) || (await readSource(card));
      const revision = revisionNow();
      if (revision) body.revision = revision;
      const out = await apiPost("artboard.patch", body, undefined, "", pictureWithChange(cardId));
      if (!more || stepsOf.cardId !== cardId) stepsOf.old.clear();
      stepsOf.cardId = cardId;
      if (out.revision && out.previousRevision !== out.revision) stepsOf.old.add(out.previousRevision);
      stepsOf.old.delete(out.revision);
      if (out.revision) stepsOf.revision = out.revision;
      showRevision(cardId, out.revision); // first, so that the picture does not wait for the file
      const after = before && out.changed !== false ? await readSource(card) : null;
      if (after && before.revision === out.previousRevision && after.revision === out.revision) {
        const last = state.editUndo[state.editUndo.length - 1];
        // Not when somebody else wrote in between: that is not to be undone.
        const joins = step && last && last.step === step && last.after === before.revision;
        const start = joins ? last.before : before.content;
        if (joins) state.editUndo.pop();
        if (start !== after.content) state.editUndo.push({ cardId, step, before: start, after: after.revision, change: changeBetween(start, after.content) });
        if (state.editUndo.length > 50) state.editUndo.shift();
      }
      if (out.changed !== false) state.editRedo = [];
      news("undo");
      if (out.warning) {
        showToast(out.warning, { color: "var(--warn)" });
      } else if (successToast) {
        showToast(successToast);
      }
      if (!quiet && state.edit.cardId === cardId) {
        await refreshActiveInspect(patchFields.visible === false || patchFields.delete || choseOther(el) ? null : el.selector);
      }
      return out;
    } catch (err) {
      lastRead = null;
      showToast(err.message || "Patch failed", { color: "var(--danger)" });
      if (state.edit.cardId === cardId) await refreshActiveInspect(choseOther(el) ? null : el.selector);
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Style fields of the inspector: each writes one property into the element's own `style`
  // -------------------------------------------------------------------------

  const STYLE_WAIT_MS = 400; // for the next key or the next colour under the mouse

  const pixel = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  // Any CSS colour as [red, green, blue, opacity 0-1], or null.
  function colourOf(css) {
    if (!css || !CSS.supports("color", css)) return null;
    const plain = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+)(%?))?\s*\)$/.exec(css);
    if (plain) return [...plain.slice(1, 4).map((n) => Math.min(255, Math.round(Number(n)))), plain[4] === undefined ? 1 : Math.min(1, Number(plain[4]) / (plain[5] ? 100 : 1))];
    pixel.canvas.width = pixel.canvas.height = 1; // empties it
    pixel.fillStyle = css;
    pixel.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data;
    return [r, g, b, Math.round((a / 255) * 100) / 100];
  }
  const hexOf = ([r, g, b]) => `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
  // Only the design knows which colour these are.
  const isRelative = (css) => /var\(|currentcolor|inherit|initial|unset|revert/i.test(css);
  // `near`: as the engine rounds it.
  const sameColour = (one, other, near = 0) => Boolean(one && other && (one.every((n, i) => Math.abs(n - other[i]) <= (i < 3 ? near : 0.004 + near / 100)) || (!one[3] && !other[3])));

  const pxOf = (value) => {
    const n = /^(-?[\d.]+)px$/.exec(value.trim());
    return n ? String(Math.round(Number(n[1]) * 100) / 100) : "";
  };
  const styleFields = [
    { name: "font-size", input: dom.inspFontSize, least: 1 },
    { name: "color", input: dom.inspColor, pick: dom.inspColorPick },
    { name: "background-color", input: dom.inspBg, pick: dom.inspBgPick },
    { name: "border-radius", input: dom.inspRadius, least: 0 },
  ];
  // What was entered and is not on its way yet: { field, cardId, el, value, timer }. It belongs to the element it was entered for, whatever is chosen next.
  let entered = null;
  // Until a field is left, all its changes are one undo.
  let styleStep = {};
  function endStyle() {
    flushStyle();
    styleStep = {};
  }

  function showStyle(field, value) {
    // Not over what somebody is typing or dragging right now.
    const el = state.edit.selectedEl;
    if (entered && entered.field === field && el && entered.el.selector === el.selector && entered.cardId === state.edit.cardId) return;
    field.input.disabled = READ_ONLY;
    if (!field.pick) {
      field.input.value = pxOf(value);
      field.input.placeholder = field.input.value ? "" : value; // such as 50% or 8px 0px
      field.input.title = value;
      return;
    }
    const colour = colourOf(value);
    field.input.value = !colour ? "" : colour[3] === 0 ? "none" : colour[3] === 1 ? hexOf(colour) : `rgba(${colour.join(", ")})`;
    field.input.title = value;
    field.pick.disabled = READ_ONLY;
    field.pick.value = hexOf(colour || [0, 0, 0]);
    field.pick.parentElement.style.setProperty("--pick", colour ? `rgba(${colour.join(", ")})` : "transparent");
  }

  function enterStyle(field, value, wait) {
    const cardId = state.edit.cardId;
    const el = currentEl();
    if (READ_ONLY || !cardId || !el) return;
    if (entered && (entered.field !== field || entered.cardId !== cardId || entered.el.selector !== el.selector)) flushStyle();
    if (entered) clearTimeout(entered.timer);
    entered = { field, cardId, el, value, timer: wait === null ? 0 : setTimeout(flushStyle, wait) };
  }

  function flushStyle() {
    const one = entered;
    if (!one) return;
    entered = null;
    clearTimeout(one.timer);
    const value = styleValue(one.field, one.value);
    if (value === null) {
      if (one.value.trim()) showToast(`"${one.value.trim().slice(0, 40)}" is not a ${one.field.pick ? "colour" : "size"}`, { color: "var(--warn)" });
      const now = state.edit.selectedEl;
      if (now && now.selector === one.el.selector) showStyle(one.field, (now.styles && now.styles[one.field.name]) || "");
      return;
    }
    setStyle(one.cardId, one.el, one.field.name, value);
  }

  // As it goes into the file, or null.
  function styleValue(field, entry) {
    const text = entry.trim();
    if (!field.pick) {
      const n = Number(text.replace(/\s*px$/i, "").replace(",", "."));
      return text && Number.isFinite(n) ? `${Math.min(2000, Math.max(field.least, n))}px` : null;
    }
    if (/^(none|transparent)$/i.test(text)) return "transparent";
    const colour = /^([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(text) ? `#${text}` : text;
    return colourOf(colour) ? colour : null;
  }

  // The same for one element at one time, so that each key and each colour that is tried is not an undo of its own.
  function stepFor(cardId, el, name) {
    const key = `${cardId} ${el.selector} ${name}`;
    if (styleStep.key !== key) styleStep = { key };
    return styleStep;
  }

  function setStyle(cardId, el, name, value) {
    const step = stepFor(cardId, el, name);
    flushNudge();
    return queueEdit(async () => {
      const card = getCard(cardId);
      if (!card) return;
      const now = state.edit.cardId === cardId && state.edit.selectedEl;
      const latest = now && now.selector === el.selector ? now : el;
      const was = (latest.styles && latest.styles[name]) || "";
      const isColour = name.endsWith("color");
      const same = isColour ? !isRelative(value) && sameColour(colourOf(was), colourOf(value)) : was === value;
      const style = { [name]: value };
      let notice = "";
      let source = null;
      if (isColour) {
        const { inspect } = state.edit;
        source = (state.edit.cardId === cardId && rememberedSource(card, inspect && inspect.revision)) || (await readSource(card));
        const own = await declaredFor(card, latest, source);
        if (name === "color") {
          // Text filled with a gradient shows its own colour only without this.
          if (own.fill) style["-webkit-text-fill-color"] = value;
        } else if (own.gradient) style["background-image"] = "none"; // it covers the colour
        else if (own.picture) notice = "A picture lies over this background colour";
      }
      if (same && Object.keys(style).length === 1) {
        if (state.edit.selectedEl === latest) renderInspector();
        if (notice) showToast(notice, { color: "var(--warn)" });
        return;
      }
      const out = await patchElement(cardId, latest, { style }, null, { step, source });
      if (!out || state.edit.cardId !== cardId) return;
      const after = ((state.edit.inspect && state.edit.inspect.elements) || []).find((e) => e.selector === latest.selector);
      const got = (after && after.styles && after.styles[name]) || "";
      const worked = !after || !got || (isColour ? isRelative(value) || sameColour(colourOf(got), colourOf(value), 3) : parseFloat(got) === parseFloat(value));
      if (!worked) notice = "The design's own rules (!important) win over this change";
      if (notice) showToast(notice, { color: "var(--warn)" });
    }).catch((err) => showToast(err.message || "Could not change the style", { color: "var(--danger)" }));
  }

  // What the design's own CSS says about an element's background and text fill, in <style>, in its files and in the element. A gradient or a
  // picture counts wherever a rule for this element names it: which rule wins is for the engine to say.
  async function declaredFor(card, el, source) {
    const found = { fill: false, gradient: false, picture: false };
    if (!source) return found;
    const page = new DOMParser().parseFromString(source.content, "text/html");
    let node = null;
    try {
      node = page.querySelector(el.selector);
    } catch (_) {}
    if (!node) return found;
    const image = (style) => {
      const value = style.getPropertyValue("background-image") || style.getPropertyValue("background");
      if (/url\(|image-set\(/i.test(value)) found.picture = true;
      else if (/gradient\(/i.test(value)) found.gradient = true;
    };
    // The fill is inherited.
    const fill = (style) => {
      if (style.getPropertyValue("-webkit-text-fill-color")) found.fill = true;
    };
    const walk = (rules) => {
      for (const rule of rules) {
        if (rule.media && /\bprint\b/.test(rule.media.mediaText)) continue;
        if (rule.selectorText) {
          try {
            if (node.matches(rule.selectorText)) image(rule.style);
            if (node.closest(rule.selectorText)) fill(rule.style);
          } catch (_) {}
        } else if (rule.cssRules) walk(rule.cssRules);
      }
    };
    const sheets = await Promise.all(Array.from(page.querySelectorAll('style, link[rel~="stylesheet" i][href]'), (css) => (css.localName === "style" ? css.textContent : styleFile(card, css.getAttribute("href")))));
    for (const text of sheets) {
      const sheet = new CSSStyleSheet();
      try {
        sheet.replaceSync(text.replace(/@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')[^;]*;/gi, "")); // such a sheet may not have any
        walk(sheet.cssRules);
      } catch (_) {}
    }
    image(node.style);
    for (let at = node; at; at = at.parentElement) if (at.style) fill(at.style);
    return found;
  }

  // The text of a stylesheet of the design, "" when it is none of the board's files.
  async function styleFile(card, href) {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return "";
    try {
      const { pathname } = new URL(href, `http://board/${card.htmlPath.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/")}`);
      const path = decodeURIComponent(pathname);
      return (await apiPost("file.read", { path: card.htmlPath.startsWith("/") ? path : path.slice(1) })).content || "";
    } catch (_) {
      return "";
    }
  }

  // -------------------------------------------------------------------------
  // The font of the chosen element
  // -------------------------------------------------------------------------

  // What is offered besides the fonts of the board. Any other of Google's can be asked for by name.
  const GOOGLE_FONTS = ["Bebas Neue", "Caveat", "Cormorant Garamond", "DM Sans", "DM Serif Display", "Fraunces", "IBM Plex Mono", "Instrument Serif", "Lora", "Manrope", "Montserrat", "Noto Sans KR", "Oswald", "Playfair Display", "Plus Jakarta Sans", "Poppins", "Space Grotesk", "Work Sans"];
  const OTHER_FONT = "\u0000other"; // no family has such a name
  const fonts = { of: null, list: [], asked: null, answered: false, wanted: new Map() };

  const firstFamily = (value) => {
    const [, quoted, plain] = /^\s*(?:["']([^"']*)["']|([^,]*))/.exec(value) || [];
    return (quoted || plain || "").trim();
  };
  const sameFamily = (one, other) => one.toLowerCase() === other.toLowerCase();

  // The board's own fonts: those that come with it, and those that were added from Google.
  function loadFonts(again = false) {
    const of = `${state.board || ""} ${state.project}`;
    if (fonts.of === of && !again) return fonts.asked;
    if (fonts.of !== of) Object.assign(fonts, { list: [], answered: false });
    fonts.of = of;
    const asked = apiPost("fonts.list", { limit: 2000 }).then(
      (out) => {
        if (fonts.asked === asked) Object.assign(fonts, { list: out.fonts || [], answered: true });
      },
      () => {
        if (fonts.asked === asked) Object.assign(fonts, { of: null, answered: true }); // the next look at an element asks again
      },
    );
    fonts.asked = asked;
    return asked;
  }

  function showFont(value) {
    const select = dom.inspFont;
    select.title = value;
    const fill = () => {
      // Not to be opened before all its lines are there: they would change under the finger.
      select.disabled = READ_ONLY || !fonts.answered;
      const now = firstFamily(value);
      const names = [...new Set(fonts.list.map((f) => f.family))];
      const known = names.find((n) => sameFamily(n, now));
      const group = (label, families) => {
        const el = document.createElement("optgroup");
        el.label = label;
        el.append(...families.map((n) => new Option(n, n)));
        return el;
      };
      const more = GOOGLE_FONTS.filter((n) => !sameFamily(n, now) && !names.some((had) => sameFamily(had, n)));
      const key = JSON.stringify([known || now, names, more]);
      if (select.dataset.key !== key) {
        // Not each time: that would close the list under somebody's finger.
        select.dataset.key = key;
        select.replaceChildren(...(known || !now ? [] : [new Option(now, now)]), group("On this board", names), group("Add from Google", more), new Option("Another Google font\u2026", OTHER_FONT));
      }
      select.value = known || now;
    };
    fill();
    if (READ_ONLY) return;
    const el = state.edit.selectedEl;
    const { list, answered } = fonts;
    loadFonts().then(() => {
      if ((fonts.list !== list || fonts.answered !== answered) && state.edit.selectedEl === el) fill();
    });
  }

  // Where a page finds the stylesheet of a font that was added, or "" for a font that needs none. The fonts are the board's, beside the
  // folders of its projects.
  function fontLink(card, font) {
    const css = (font && font.cssPath) || "";
    if (!css.startsWith("/") || !card.htmlPath.startsWith("/")) return "";
    const to = css.split("/");
    const from = card.htmlPath.split("/").slice(0, -1);
    let same = 0;
    while (same < from.length && from[same] === to[same]) same += 1;
    return "../".repeat(from.length - same) + to.slice(same).join("/");
  }

  // Where a link to `href` goes into a page and what goes there, or null when it is there already.
  function fontLinkFor(content, href) {
    const page = new DOMParser().parseFromString(content, "text/html");
    if (Array.from(page.querySelectorAll('link[rel~="stylesheet" i][href]')).some((link) => link.getAttribute("href") === href)) return null;
    const tag = `<link rel="stylesheet" href="${href}">\n`;
    // Comments, styles, titles and what is in quotes (such as an iframe's srcdoc) may speak of a head too.
    const blank = (text) => " ".repeat(text.length);
    const plain = content.replace(/<!--[\s\S]*?-->|<(style|script|title)\b(?:"[^"]*"|'[^']*'|[^'">])*>[\s\S]*?<\/\1\s*>|<[a-z!/](?:"[^"]*"|'[^']*'|[^'">])*>/gi, (all, raw) =>
      raw || all.startsWith("<!--") ? blank(all) : all.replace(/"[^"]*"|'[^']*'/g, blank),
    );
    const end = /<\/head\s*>/i.exec(plain);
    if (end) return { at: end.index, tag };
    const start = /<head\b[^>]*>/i.exec(plain) || /<html\b[^>]*>/i.exec(plain) || /<!doctype[^>]*>/i.exec(plain);
    return start ? { at: start.index + start[0].length, tag: `\n${tag}` } : { at: 0, tag };
  }

  const sameElement = (one, other) => Boolean(one && other && one.selector === other.selector && one.tag === other.tag && one.idAttr === other.idAttr && one.text === other.text);

  // Adds the font to the board when it is not there, then links it in the design, then gives it to the element. The link stays when the
  // font is undone: it changes nothing by itself, and other elements may use it by then.
  async function setFont(cardId, el, family) {
    const { project } = state;
    const element = `${cardId} ${el.selector}`;
    const wanted = {};
    fonts.wanted.set(element, wanted);
    const isLast = () => fonts.wanted.get(element) === wanted && state.project === project; // a font that is added takes seconds, and another may be chosen meanwhile
    try {
      await loadFonts();
      let font = fonts.list.find((f) => sameFamily(f.family, family));
      if (!font) {
        showToast(`Adding ${family}\u2026`);
        font = await apiPost("font.install", { family }, project);
        if (state.project === project) await loadFonts(true);
      }
      if (!isLast()) return;
      await flushNudge();
      await queueEdit(async () => {
        const card = getCard(cardId);
        if (!card || !isLast()) return;
        const source = await readSource(card);
        if (!source) throw new Error("The design could not be read, so its font is as it was");
        // The selector may be of another element by now: agents write to the same design.
        let page = state.edit.cardId === cardId ? state.edit.inspect : null;
        if (!page || page.revision !== source.revision) page = await apiPost("artboard.inspect", { cardId, limit: 400, styles: true }, project);
        const latest = (page.elements || []).find((e) => e.selector === el.selector);
        if (page.revision !== source.revision || !sameElement(el, latest)) {
          if (state.edit.cardId === cardId) await refreshActiveInspect(choseOther(el) ? null : el.selector);
          showToast("This design just changed. Choose the font again", { color: "var(--warn)" });
          return;
        }
        if (!isLast()) return;
        const href = fontLink(card, font);
        const link = href ? fontLinkFor(source.content, href) : null;
        let linked = source;
        if (link) {
          const content = source.content.slice(0, link.at) + link.tag + source.content.slice(link.at);
          const out = await apiPost("file.write", { path: card.htmlPath, content }, project);
          linked = { content, revision: out.revision };
          // What can be undone stands further down now.
          for (const { cardId: id, change } of [...state.editUndo, ...state.editRedo]) if (id === cardId && change.at >= link.at) change.at += link.tag.length;
        }
        const last = /\bmono\b/i.test(font.family) ? "monospace" : "sans-serif";
        const out = await patchElement(cardId, latest, { style: { "font-family": `'${font.family}', ${last}` } }, `Font: ${font.family}`, { source: linked, of: linked.revision });
        if (!out || state.edit.cardId !== cardId) return;
        const after = ((state.edit.inspect && state.edit.inspect.elements) || []).find((e) => e.selector === latest.selector);
        const got = after && after.styles && after.styles["font-family"];
        if (got && !sameFamily(firstFamily(got), font.family)) showToast("The design's own rules (!important) win over this change", { color: "var(--warn)" });
      });
    } catch (err) {
      showToast(err.message || "Could not change the font", { color: "var(--danger)" });
      renderInspector();
    } finally {
      if (fonts.wanted.get(element) === wanted) fonts.wanted.delete(element);
    }
  }

  function bindFontField() {
    const select = dom.inspFont;
    let keyAt = -Infinity;
    let waits = null; // { cardId, el }: with the arrow keys on the closed list each step is a change, and the one it ends at is meant
    const choose = (cardId, el) => {
      const family = select.value;
      if (family !== OTHER_FONT) {
        setFont(cardId, el, family);
        return;
      }
      showFont((el.styles && el.styles["font-family"]) || "");
      openModal("text", { mode: "font", cardId, el, title: "Add a Google font", label: "Name of the font", submitLabel: "Use this font", placeholder: "Such as Bricolage Grotesque", hint: "The name as Google Fonts writes it." });
    };
    const end = () => {
      const one = waits;
      waits = null;
      const now = state.edit.selectedEl;
      if (one && state.edit.cardId === one.cardId && now && now.selector === one.el.selector) choose(one.cardId, one.el);
    };
    select.addEventListener("keydown", (e) => {
      keyAt = performance.now();
      if (e.key !== "Enter" || !waits) return;
      e.preventDefault();
      end();
    });
    select.addEventListener("blur", end);
    select.addEventListener("change", () => {
      const cardId = state.edit.cardId;
      const el = currentEl();
      if (READ_ONLY || !cardId || !el) return;
      if (performance.now() - keyAt < 100) {
        waits = { cardId, el };
        return;
      }
      waits = null;
      choose(cardId, el);
      if (select.value !== OTHER_FONT && !state.modal) focusViewport(); // so that undo is a key away
    });
  }

  function bindStyleFields() {
    bindFontField();
    for (const field of styleFields) {
      const { input, pick } = field;
      input.addEventListener("input", () => enterStyle(field, input.value, null));
      input.addEventListener("change", flushStyle);
      // A finger cannot put the cursor well: what is typed replaces the number.
      if (!pick) input.addEventListener("focus", () => setTimeout(() => document.activeElement === input && input.setSelectionRange(0, input.value.length)));
      input.addEventListener("blur", endStyle);
      input.addEventListener("keydown", (e) => {
        if (e.isComposing) return;
        if (!pick && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
          e.preventDefault();
          const now = parseFloat(styleValue(field, input.value) || "");
          if (!Number.isFinite(now)) return;
          input.value = String(Math.max(field.least, now + (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 10 : 1)));
          enterStyle(field, input.value, STYLE_WAIT_MS); // they come many at a time
          return;
        }
        if (e.key !== "Enter" && e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation(); // Escape is for the field alone
        if (e.key === "Enter") endStyle();
        else if (entered && entered.field === field) {
          clearTimeout(entered.timer);
          entered = null;
          const el = state.edit.selectedEl;
          showStyle(field, (el && el.styles && el.styles[field.name]) || "");
        }
        focusViewport();
      });
      if (!pick) continue;
      const picked = () => {
        const was = colourOf(input.value);
        const [r, g, b] = colourOf(pick.value);
        // The browser's field knows no opacity: a see-through colour stays as see-through as it was.
        const colour = was && was[3] > 0 && was[3] < 1 ? `rgba(${r}, ${g}, ${b}, ${was[3]})` : pick.value;
        pick.parentElement.style.setProperty("--pick", colour);
        input.value = colour;
        enterStyle(field, colour, STYLE_WAIT_MS);
      };
      // Chrome says `change` when its window closes, Safari after each step inside it. So both wait for the next one, and
      // all that is tried until the window is opened again is one undo.
      pick.addEventListener("input", picked);
      pick.addEventListener("change", picked);
      pick.addEventListener("click", endStyle);
      pick.addEventListener("blur", flushStyle);
      pick.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          if (entered && entered.field === field) {
            clearTimeout(entered.timer);
            entered = null;
          }
          const el = state.edit.selectedEl;
          showStyle(field, (el && el.styles && el.styles[field.name]) || "");
          focusViewport();
        } else if ((e.metaKey || e.ctrlKey) && matchesShortcutKey(e, "z", "KeyZ")) {
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) (e.shiftKey ? redoEdit : undoEdit)();
        }
      });
    }
    dom.inspBgNone.disabled = dom.inspBold.disabled = dom.inspItalic.disabled = READ_ONLY;
    dom.inspBgNone.addEventListener("click", () => {
      enterStyle(styleFields[2], "transparent", null);
      endStyle();
    });
    // Enter and Space press the button, and do not edit the text or move the board.
    for (const button of [dom.inspBgNone, dom.inspBold, dom.inspItalic]) {
      button.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") e.stopPropagation();
      });
    }
    dom.inspBold.addEventListener("click", toggleBold);
    dom.inspItalic.addEventListener("click", toggleItalic);
  }

  async function adjustSelectedFontSize(deltaPx) {
    await patchSelectedElement((el) => {
      const parsed = parseFloat((el.styles && el.styles["font-size"]) || "16px");
      const current = Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
      return { style: { "font-size": `${Math.max(8, Math.round(current + deltaPx))}px` } };
    }, "Font size changed");
  }

  async function duplicateActiveArtboard() {
    const cardId = state.edit.cardId;
    if (!cardId) return;
    flushNudge();
    await state.editQueue;
    try {
      const res = await apiPost("artboard.duplicate", { cardId });
      showToast("Duplicated artboard");
      const newId = (res.card && res.card.id) || res.id || null;
      if (newId) {
        setTimeout(() => {
          if (getCard(newId)) focusCard(newId);
        }, 200);
      }
    } catch (err) {
      showToast(err.message || "Duplicate failed", { color: "var(--danger)" });
    }
  }

  // =========================================================================
  // Modals (New Project, New Slide, Text/Note/Pin Editor)
  // =========================================================================

  function openModal(type, config = {}) {
    state.modal = Object.assign({ type }, config);
    dom.modalBackdrop.classList.remove("is-hidden");
    dom.modalProject.classList.toggle("is-hidden", type !== "project");
    dom.modalSlide.classList.toggle("is-hidden", type !== "slide");
    dom.modalText.classList.toggle("is-hidden", type !== "text");
    if (dom.modalPdf) dom.modalPdf.classList.toggle("is-hidden", type !== "pdf");

    if (type === "project") {
      dom.inputProjectName.value = "";
      dom.errorProject.classList.add("is-hidden");
      focusInModal(dom.inputProjectName);
    } else if (type === "slide") {
      dom.inputSlideTitle.value = "";
      dom.inputSlidePath.value = "";
      dom.errorSlide.classList.add("is-hidden");
      focusInModal(dom.inputSlideTitle);
    } else if (type === "pdf") {
      dom.errorPdf.classList.add("is-hidden");
      dom.pdfExportStatus.classList.add("is-hidden");
      dom.btnPdfSubmit.disabled = false;
      dom.btnPdfSubmit.textContent = "Export PDF";
      const artboards = (state.cards || []).filter((c) => c.kind === "artboard");
      const selArtboards = state.edit.cardId
        ? [getCard(state.edit.cardId)].filter((c) => c && c.kind === "artboard")
        : Array.from(state.selectedIds)
            .map((id) => getCard(id))
            .filter((c) => c && c.kind === "artboard");
      if (artboards.length > 1 && selArtboards.length >= 1 && selArtboards.length < artboards.length) {
        dom.pdfScopeField.classList.remove("is-hidden");
        dom.inputPdfScope.options[0].textContent = `All artboards (${artboards.length})`;
        dom.inputPdfScope.options[1].textContent =
          selArtboards.length === 1
            ? `Selected artboard (${selArtboards[0].code || selArtboards[0].title || "1"})`
            : `Selected artboards (${selArtboards.length})`;
        dom.inputPdfScope.value = "all";
        state.modal.selectedArtboardIds = selArtboards.map((c) => c.id);
      } else {
        dom.pdfScopeField.classList.add("is-hidden");
        dom.inputPdfScope.value = "all";
        state.modal.selectedArtboardIds = [];
      }
      focusInModal(dom.btnPdfSubmit);
    } else if (type === "text") {
      dom.modalTextTitle.textContent = config.title || "Edit Text";
      dom.modalTextLabel.textContent = config.label || "Text";
      dom.btnTextSubmit.textContent = config.submitLabel || "Save";
      dom.modalTextHint.textContent =
        config.hint || "Press Enter to save, Shift+Enter for newline.";
      if (config.context) {
        dom.modalTextContext.textContent = config.context;
        dom.modalTextContext.classList.remove("is-hidden");
      } else {
        dom.modalTextContext.textContent = "";
        dom.modalTextContext.classList.add("is-hidden");
      }
      dom.inputTextValue.value = config.initialValue || "";
      dom.inputTextValue.placeholder = config.placeholder || "Write here...";
      dom.errorText.classList.add("is-hidden");
      const len = dom.inputTextValue.value.length;
      dom.inputTextValue.setSelectionRange(config.cursorAtEnd ? len : 0, len);
      focusInModal(dom.inputTextValue);
    }
  }

  // At once: on a slow computer a timer comes after the first keys. They were lost, or the cursor jumped to the end between them.
  // The timer is only for a click or tap that takes the focus away again when it ends.
  function focusInModal(field) {
    const opened = state.modal;
    field.focus();
    setTimeout(() => {
      if (state.modal === opened && !dom.modalBackdrop.contains(document.activeElement)) field.focus();
    }, 20);
  }

  function closeModal() {
    state.modal = null;
    dom.modalBackdrop.classList.add("is-hidden");
    dom.modalProject.classList.add("is-hidden");
    dom.modalSlide.classList.add("is-hidden");
    dom.modalText.classList.add("is-hidden");
    if (dom.modalPdf) dom.modalPdf.classList.add("is-hidden");
    focusViewport();
  }

  function formatPdfBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  const PDF_MODE_LABELS = {
    original: "Original",
    lossless: "Lossless",
    share: "Share",
  };

  /** The file's name for the person; the new look puts the board's name in it. */
  let nameOfPdf = (name) => name;

  async function onPdfFormSubmit(e) {
    e.preventDefault();
    const checked = dom.formPdf.querySelector('input[name="pdf-compression"]:checked');
    const compression = checked ? checked.value : "original";
    const scope = dom.inputPdfScope ? dom.inputPdfScope.value : "all";
    const selectedIds =
      scope === "selected" && state.modal && Array.isArray(state.modal.selectedArtboardIds)
        ? state.modal.selectedArtboardIds
        : [];
    const enc = encodeURIComponent(state.project);
    const suffix = compression === "original" ? "" : `-${compression}`;
    const filename =
      selectedIds.length === 1
        ? `${state.project}-slide${suffix}.pdf`
        : `${state.project}-deck${suffix}.pdf`;
    const params = new URLSearchParams({ compression });
    if (selectedIds.length > 0) params.set("cardIds", selectedIds.join(","));
    const url = onBoard(`/export/${enc}/${encodeURIComponent(filename)}?${params.toString()}`);

    dom.errorPdf.classList.add("is-hidden");
    dom.btnPdfSubmit.disabled = true;
    dom.btnPdfSubmit.textContent = "Exporting…";
    try {
      const res = await fetch(url, { credentials: "same-origin" });
      if (!res.ok) {
        let msg = `Export failed (HTTP ${res.status})`;
        try {
          const data = await res.json();
          if (data && data.error) msg = data.error;
        } catch (_) {}
        throw new Error(msg);
      }
      const blob = await res.blob();
      const pages = Number(res.headers.get("X-Canvas-Pdf-Pages") || "0");
      const sizeText = formatPdfBytes(blob.size);
      const label = PDF_MODE_LABELS[compression] || compression;
      const objUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objUrl;
      link.download = nameOfPdf(filename);
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 5000);

      const pageText = pages > 0 ? `${pages} ${pages === 1 ? "page" : "pages"} · ` : "";
      const summary = `Exported ${nameOfPdf(filename)} (${pageText}${label}, ${sizeText})`;
      dom.pdfExportStatus.textContent = summary;
      dom.pdfExportStatus.classList.remove("is-hidden");
      showToast(summary);
    } catch (err) {
      dom.errorPdf.textContent = err.message || "PDF export failed";
      dom.errorPdf.classList.remove("is-hidden");
      showToast(err.message || "PDF export failed", { color: "var(--danger)" });
    } finally {
      dom.btnPdfSubmit.disabled = false;
      dom.btnPdfSubmit.textContent = "Export PDF";
    }
  }

  function openEditElementTextModal() {
    const el = state.edit.selectedEl;
    if (!el) return;
    openModal("text", {
      mode: "elementText",
      title: "Edit Element Text",
      label: "Element text",
      context: `${el.selector}${el.line ? ` · L${el.line}` : ""}`,
      initialValue: el.text || "",
      submitLabel: "Update Text",
      hint: "Press Enter to patch HTML, Shift+Enter for newline.",
    });
  }

  function openPinAgentModal() {
    const card = getCard(state.edit.cardId);
    const el = state.edit.selectedEl;
    if (!card || !el) return;
    openModal("text", {
      mode: "pinAgent",
      title: "Pin @agent Note",
      label: "Instruction for agent",
      context: `Pinned to ${el.selector} on ${cardLabel(card)}`,
      initialValue: "@agent ",
      placeholder: "@agent make this headline bolder",
      submitLabel: "Pin Note",
      hint: "Press Enter to pin note and notify waiting agents.",
      cursorAtEnd: true,
    });
  }

  function openCreateNoteModal(wx, wy) {
    openModal("text", {
      mode: "createNote",
      title: "New Note",
      label: "Note text (supports @agent mentions)",
      initialValue: "",
      placeholder: "Write a note or @agent instruction...",
      submitLabel: "Add Note",
      x: Math.round(wx),
      y: Math.round(wy),
      cursorAtEnd: true,
    });
  }

  function openEditNoteModal(card) {
    openModal("text", {
      mode: "editNote",
      title: card.kind === "idea" ? "Edit Idea" : "Edit Note",
      label: "Text",
      initialValue: card.text || "",
      submitLabel: "Save",
      cardId: card.id,
      cursorAtEnd: true,
    });
  }

  async function onProjectFormSubmit(e) {
    e.preventDefault();
    const name = dom.inputProjectName.value.trim();
    if (!name || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
      dom.errorProject.textContent = "Use 1–64 letters, digits, underscores or hyphens.";
      dom.errorProject.classList.remove("is-hidden");
      return;
    }
    dom.errorProject.classList.add("is-hidden");
    try {
      await apiPost("projects.create", { name }, "");
      closeModal();
      await loadProjects();
      await switchProject(name, { fit: true });
      showToast(`Created project ${name}`);
    } catch (err) {
      dom.errorProject.textContent = err.message || "Could not create project.";
      dom.errorProject.classList.remove("is-hidden");
    }
  }

  async function onSlideFormSubmit(e) {
    e.preventDefault();
    const title = dom.inputSlideTitle.value.trim();
    const rawPath = dom.inputSlidePath.value.trim();
    const vpParts = dom.inputSlideViewport.value.split(",").map((n) => parseInt(n, 10));
    const viewport =
      vpParts.length === 2 && vpParts[0] > 0 && vpParts[1] > 0 ? vpParts : [1920, 1080];

    const body = { viewport };
    if (title) body.title = title;
    if (rawPath) {
      body.path = /\.html?$/i.test(rawPath) ? rawPath : `${rawPath}.html`;
    }

    dom.errorSlide.classList.add("is-hidden");
    try {
      const res = await apiPost("artboard.create", body);
      closeModal();
      showToast(`Created artboard${title ? ` “${title}”` : ""}`);
      const createdId = (res.card && res.card.id) || res.id || null;
      if (createdId) {
        setTimeout(() => {
          if (getCard(createdId)) focusCard(createdId);
        }, 220);
      }
    } catch (err) {
      dom.errorSlide.textContent = err.message || "Could not create artboard.";
      dom.errorSlide.classList.remove("is-hidden");
    }
  }

  async function onTextFormSubmit(e) {
    e.preventDefault();
    if (!state.modal || state.modal.type !== "text") return;
    const mode = state.modal.mode;
    const val = dom.inputTextValue.value;
    const trimmed = val.trim();

    if (mode !== "elementText" && !trimmed) {
      dom.errorText.textContent = "Please enter some text.";
      dom.errorText.classList.remove("is-hidden");
      return;
    }

    dom.errorText.classList.add("is-hidden");
    try {
      if (mode === "font") {
        const { cardId, el } = state.modal;
        closeModal();
        await setFont(cardId, el, trimmed.replace(/\s+/g, " ").replace(/["'\\]/g, ""));
      } else if (mode === "elementText") {
        closeModal();
        await patchSelectedElement({ text: val }, "Updated text");
      } else if (mode === "pinAgent") {
        const card = getCard(state.edit.cardId);
        const el = state.edit.selectedEl;
        if (!card || !el) {
          closeModal();
          return;
        }
        const pin = buildElementPin(card, state.edit.inspect, el);
        await apiPost("card.add", {
          kind: "note",
          text: trimmed,
          after: card.id,
          pin,
        });
        closeModal();
        showToast("Pinned @agent note");
      } else if (mode === "createNote") {
        const { x, y } = state.modal;
        await apiPost("card.add", {
          kind: "note",
          text: trimmed,
          x,
          y,
        });
        closeModal();
        setTool("select");
        showToast("Added note");
      } else if (mode === "askAgent") {
        await apiPost("card.add", { kind: "note", text: trimmed, after: state.modal.cardId });
        closeModal();
        showToast("Sent to the agents");
      } else if (mode === "rename") {
        const { id, title = "" } = getCard(state.modal.cardId) || { id: state.modal.cardId };
        await apiPost("card.update", { id, title: trimmed });
        if (marks) pushBoardUndo({ changed: [{ id, from: { title }, to: { title: trimmed } }] });
        closeModal();
        showToast("Renamed");
      } else if (mode === "editNote") {
        const cardId = state.modal.cardId;
        await apiPost("card.update", {
          id: cardId,
          text: trimmed,
        });
        closeModal();
        showToast("Saved note");
      }
    } catch (err) {
      dom.errorText.textContent = err.message || "Operation failed.";
      dom.errorText.classList.remove("is-hidden");
    }
  }

  // =========================================================================
  // Tools & Actions
  // =========================================================================

  function setTool(tool) {
    state.tool = tool;
    for (const btn of dom.toolButtons) {
      btn.classList.toggle("is-active", btn.dataset.tool === tool);
    }
    updateViewportCursor();
    news("tool");
  }

  function updateViewportCursor() {
    dom.viewport.classList.remove("cursor-grab", "cursor-grabbing", "cursor-crosshair");
    if (state.gesture && state.gesture.type === "pan") {
      dom.viewport.classList.add("cursor-grabbing");
    } else if (state.spaceDown || state.tool === "hand") {
      dom.viewport.classList.add("cursor-grab");
    } else if (state.tool === "note") {
      dom.viewport.classList.add("cursor-crosshair");
    }
  }

  async function deleteSelectedCards() {
    if (state.edit.cardId || state.selectedIds.size === 0) return;
    const selectedCards = [];
    for (const id of state.selectedIds) {
      if (state.deletingIds.has(id)) continue;
      const card = getCard(id);
      if (card) {
        selectedCards.push(card);
      }
    }
    if (!selectedCards.length) return;

    const project = state.project;
    const ids = selectedCards.map((c) => c.id);
    for (const id of ids) state.deletingIds.add(id);

    try {
      const res = await apiPost("card.delete", { ids });
      if (state.project !== project) return;
      const goneList = Array.isArray(res.ids) && res.ids.length ? res.ids : ids;
      const goneIds = new Set(goneList);
      const deletedCards =
        Array.isArray(res.cards) && res.cards.length ? res.cards : selectedCards;
      const deletedEdges = Array.isArray(res.edges) ? res.edges : [];

      state.cards = state.cards.filter((c) => !goneIds.has(c.id));
      state.edges = state.edges.filter(
        (edge) => !goneIds.has(edge.from) && !goneIds.has(edge.to)
      );
      for (const id of goneIds) {
        state.selectedIds.delete(id);
      }
      if (state.toastCardId && goneIds.has(state.toastCardId)) {
        state.toastCardId = null;
      }
      if (state.lastTap.cardId && goneIds.has(state.lastTap.cardId)) {
        state.lastTap.cardId = null;
      }

      if (deletedCards.length > 0) {
        news("undo");
        state.deleteUndoStack.push({ cards: deletedCards, edges: deletedEdges });
        if (state.deleteUndoStack.length > 20) {
          state.deleteUndoStack.shift();
        }
      }

      renderBoard();
      syncSelectionToServer();

      const artboards = deletedCards.filter((c) => c.kind === "artboard");
      const nonArtboards = deletedCards.filter((c) => c.kind !== "artboard");
      let toastMsg;
      if (artboards.length > 0 && nonArtboards.length === 0) {
        toastMsg =
          artboards.length === 1
            ? `Removed ${cardLabel(artboards[0])} from board (HTML kept)`
            : `Removed ${artboards.length} artboards from board (files kept)`;
      } else if (artboards.length > 0 && nonArtboards.length > 0) {
        toastMsg = `Removed ${deletedCards.length} cards from board (HTML kept)`;
      } else {
        toastMsg =
          deletedCards.length === 1 ? "Deleted card" : `Deleted ${deletedCards.length} cards`;
      }
      showToast(toastMsg);
    } catch (err) {
      showToast(err.message || "Delete failed", { color: "var(--danger)" });
    } finally {
      for (const id of ids) state.deletingIds.delete(id);
    }
  }

  async function undoLastDelete() {
    if (state.edit.cardId || state.deleteUndoStack.length === 0) return;
    const project = state.project;
    const entry = state.deleteUndoStack.pop();
    if (!entry || !Array.isArray(entry.cards) || entry.cards.length === 0) return;

    try {
      const res = await apiPost("board.restore", {
        cards: entry.cards,
        edges: entry.edges || [],
      });
      if (state.project !== project) return;
      const restoredCards =
        Array.isArray(res.cards) && res.cards.length ? res.cards : entry.cards;
      const restoredEdges = Array.isArray(res.edges) ? res.edges : [];

      const existingCardIds = new Set(state.cards.map((c) => c.id));
      for (const card of restoredCards) {
        if (!existingCardIds.has(card.id)) {
          state.cards.push(card);
          existingCardIds.add(card.id);
        }
      }
      const existingEdgeIds = new Set(state.edges.map((edge) => edge.id));
      for (const edge of restoredEdges) {
        if (!existingEdgeIds.has(edge.id)) {
          state.edges.push(edge);
          existingEdgeIds.add(edge.id);
        }
      }

      state.selectedIds.clear();
      for (const card of restoredCards) {
        state.selectedIds.add(card.id);
      }
      renderBoard();
      syncSelectionToServer();

      showToast(
        restoredCards.length === 1
          ? `Restored ${cardLabel(restoredCards[0])}`
          : `Restored ${restoredCards.length} cards`
      );
    } catch (err) {
      if (state.project === project) {
        state.deleteUndoStack.push(entry);
        news("undo");
      }
      showToast(err.message || "Undo failed", { color: "var(--danger)" });
    }
  }

  // =========================================================================
  // Unified Pointer, Wheel, Pinch & Keyboard Handlers
  // =========================================================================

  function pinchMetrics() {
    const pts = Array.from(state.activePointers.values());
    if (pts.length < 2) return null;
    const [a, b] = pts;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    return {
      dist: Math.hypot(dx, dy) || 1,
      midX: (a.x + b.x) * 0.5,
      midY: (a.y + b.y) * 0.5,
    };
  }

  function onViewportPointerDown(e) {
    if (e.button === 2) return; // Ignore right-click
    cancelCameraAnim();

    state.activePointers.set(e.pointerId, {
      x: e.clientX,
      y: e.clientY,
      pointerType: e.pointerType,
    });
    try {
      dom.viewport.setPointerCapture(e.pointerId);
    } catch (_) {
      // ignore if capture unavailable
    }

    // Two-finger pinch zoom & pan (iPad / iPhone / touch)
    if (state.activePointers.size === 2) {
      const m = pinchMetrics();
      if (m) {
        // Revert any in-progress single-finger card drag visually
        if (state.gesture && state.gesture.type === "cardDrag") {
          state.gesture = null;
          renderBoard();
        }
        if (state.gesture && state.gesture.type === "elementDrag") renderEditOverlay();
        state.gesture = {
          type: "pinch",
          lastDist: m.dist,
          lastMidX: m.midX,
          lastMidY: m.midY,
        };
      }
      return;
    }

    if (state.activePointers.size > 2) return;

    // Focus viewport and clear stale HUD focus so keyboard shortcuts work cleanly
    focusViewport();

    const cardEl = e.target && e.target.closest ? e.target.closest(".card") : null;
    const cardId = cardEl ? cardEl.dataset.cardId : null;
    const card = cardId ? getCard(cardId) : null;
    const isTouch = e.pointerType === "touch";

    // Middle-mouse drag, Space+drag, or Hand tool -> Pan
    if (e.button === 1 || state.spaceDown || state.tool === "hand") {
      state.gesture = {
        type: "pan",
        startX: e.clientX,
        startY: e.clientY,
        camStartX: state.camera.x,
        camStartY: state.camera.y,
        moved: false,
      };
      updateViewportCursor();
      return;
    }

    // Note placement tool
    if (state.tool === "note" && !state.edit.cardId) {
      state.gesture = {
        type: "noteTap",
        startX: e.clientX,
        startY: e.clientY,
        camStartX: state.camera.x,
        camStartY: state.camera.y,
        moved: false,
      };
      return;
    }

    // Artboard Edit Mode
    if (state.edit.cardId) {
      const grip = e.target && e.target.closest ? e.target.closest(".edit-handle") : null;
      const hit = grip ? state.edit.selectedEl : movableEl(hitTestActiveArtboard(screenToWorld(e.clientX, e.clientY)));
      const chosen = state.edit.selectedEl;
      // A finger moves only what is chosen already; anywhere else it moves the board.
      const drags = hit && (!isTouch || (chosen && chosen.selector === hit.selector));
      if (!READ_ONLY && drags) {
        flushNudge();
        state.gesture = {
          type: "elementDrag",
          el: hit,
          handle: grip ? grip.dataset.handle : null,
          startX: e.clientX,
          startY: e.clientY,
          onActiveArtboard: true,
          isTouch,
          dx: 0,
          dy: 0,
          moved: false,
        };
        return;
      }
      state.gesture = {
        type: "editTap",
        startX: e.clientX,
        startY: e.clientY,
        camStartX: state.camera.x,
        camStartY: state.camera.y,
        onActiveArtboard: cardId === state.edit.cardId,
        isTouch,
        moved: false,
      };
      return;
    }

    // Select Tool
    if (marks && marks.down(e, card)) return;
    if (card) {
      // Touch: 1-finger drag moves card ONLY if it is already selected; otherwise pans canvas (tap selects)
      if (isTouch && !state.selectedIds.has(card.id)) {
        state.gesture = {
          type: "panOrSelect",
          cardId: card.id,
          startX: e.clientX,
          startY: e.clientY,
          camStartX: state.camera.x,
          camStartY: state.camera.y,
          moved: false,
        };
        return;
      }

      if (!isTouch) {
        if (e.shiftKey) {
          toggleSelect(card.id);
        } else if (!state.selectedIds.has(card.id)) {
          selectOnly(card.id, true);
        }
      }

      state.gesture = {
        type: "cardDrag",
        cardId: card.id,
        startX: e.clientX,
        startY: e.clientY,
        origX: card.x,
        origY: card.y,
        curX: card.x,
        curY: card.y,
        isTouch,
        moved: false,
        raf: 0,
      };
      return;
    }

    // Empty canvas drag pans; short click clears selection
    state.gesture = {
      type: "panOrClear",
      startX: e.clientX,
      startY: e.clientY,
      camStartX: state.camera.x,
      camStartY: state.camera.y,
      moved: false,
    };
  }

  function onViewportPointerMove(e) {
    state.lastPointer = { x: e.clientX, y: e.clientY };
    const tracked = state.activePointers.get(e.pointerId);
    if (tracked) {
      tracked.x = e.clientX;
      tracked.y = e.clientY;
    }

    // Pinch gesture
    if (state.gesture && state.gesture.type === "pinch" && state.activePointers.size >= 2) {
      const m = pinchMetrics();
      if (!m) return;
      const rect = dom.viewport.getBoundingClientRect();
      const prevMidX = state.gesture.lastMidX - rect.left;
      const prevMidY = state.gesture.lastMidY - rect.top;
      const curMidX = m.midX - rect.left;
      const curMidY = m.midY - rect.top;

      const scaleFactor = m.dist / state.gesture.lastDist;
      const oldZ = state.camera.z;
      const newZ = clamp(oldZ * scaleFactor, MIN_ZOOM, MAX_ZOOM);
      const ratio = newZ / oldZ;

      const worldAtPrevX = (prevMidX - state.camera.x) / oldZ;
      const worldAtPrevY = (prevMidY - state.camera.y) / oldZ;

      state.camera.z = newZ;
      state.camera.x = curMidX - worldAtPrevX * newZ;
      state.camera.y = curMidY - worldAtPrevY * newZ;

      state.gesture.lastDist = m.dist;
      state.gesture.lastMidX = m.midX;
      state.gesture.lastMidY = m.midY;
      if (ratio !== 1 || curMidX !== prevMidX || curMidY !== prevMidY) {
        applyCamera();
      }
      return;
    }

    if (state.gesture) {
      const g = state.gesture;
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      const dist = Math.hypot(dx, dy);
      const threshold = g.isTouch ? 6 : 4;

      if (g.marks) {
        marks.move(g, e, dist > threshold);
        return;
      }

      if (
        g.type === "pan" ||
        g.type === "panOrClear" ||
        g.type === "panOrSelect" ||
        g.type === "noteTap" ||
        g.type === "editTap"
      ) {
        if (dist > threshold) {
          g.moved = true;
          state.camera.x = g.camStartX + dx;
          state.camera.y = g.camStartY + dy;
          applyCamera();
        }
        return;
      }

      if (g.type === "elementDrag") {
        if (!g.moved && dist <= threshold) return;
        if (!g.moved && !g.handle) selectEl(g.el);
        g.moved = true;
        onElementDragMove(g, dx, dy);
        return;
      }

      if (g.type === "cardDrag") {
        if (!g.moved && dist <= threshold) return;
        g.moved = true;
        g.curX = g.origX + dx / state.camera.z;
        g.curY = g.origY + dy / state.camera.z;
        if (!g.raf) {
          g.raf = requestAnimationFrame(() => {
            g.raf = 0;
            const node = state.cardDom.get(g.cardId);
            if (node) {
              node.style.transform = `translate(${g.curX}px, ${g.curY}px)`;
            }
            renderEdges();
          });
        }
        return;
      }
    }

    // Hover hit-testing in Artboard Edit Mode (desktop mouse/pen)
    if (state.edit.cardId && e.pointerType !== "touch") {
      state.pendingHoverPoint = { x: e.clientX, y: e.clientY };
      if (!state.hoverRaf) {
        state.hoverRaf = requestAnimationFrame(() => {
          state.hoverRaf = 0;
          const pt = state.pendingHoverPoint;
          if (!pt || !state.edit.cardId) return;
          const hit = hitTestActiveArtboard(screenToWorld(pt.x, pt.y));
          const prevSel = state.edit.hoverEl && state.edit.hoverEl.selector;
          const nextSel = hit && hit.selector;
          if (prevSel !== nextSel) {
            state.edit.hoverEl = hit;
            renderEditOverlay();
          }
        });
      }
    }
  }

  // `now` is when the finger or the button went up, not when a busy page got to it.
  function handleCardTapOrDoubleTap(cardId, clientX, clientY, now) {
    const prev = state.lastTap;
    const isDouble =
      prev.cardId === cardId &&
      now - prev.time < 340 &&
      Math.hypot(clientX - prev.x, clientY - prev.y) < 28;

    if (isDouble) {
      state.lastTap = { time: 0, x: 0, y: 0, cardId: null };
      const card = getCard(cardId);
      if (!card) return;
      if (card.kind === "artboard") {
        enterArtboardEdit(card.id);
      } else if (card.kind === "note" || card.kind === "idea") {
        openEditNoteModal(card);
      }
      return;
    }

    state.lastTap = { time: now, x: clientX, y: clientY, cardId };
  }

  function onViewportPointerUp(e) {
    state.activePointers.delete(e.pointerId);
    try {
      dom.viewport.releasePointerCapture(e.pointerId);
    } catch (_) {
      // ignore
    }

    const g = state.gesture;
    if (!g) return;

    if (g.type === "pinch") {
      if (state.activePointers.size < 2) {
        state.gesture = null;
      }
      return;
    }

    state.gesture = null;
    updateViewportCursor();
    if (g.marks) {
      marks.up(g, e);
      return;
    }
    if (e.type === "pointercancel" && !g.moved) return; // taken over by the system: not a tap

    if (g.type === "cardDrag") {
      if (g.raf) cancelAnimationFrame(g.raf);
      if (g.moved) {
        const card = getCard(g.cardId);
        const nx = Math.round(g.curX);
        const ny = Math.round(g.curY);
        if (card) {
          pushBoardUndo({ moved: { id: card.id, x: g.origX, y: g.origY } });
          card.x = nx;
          card.y = ny;
          renderBoard();
        }
        saveCardLayout(g.cardId, { x: nx, y: ny });
      } else {
        handleCardTapOrDoubleTap(g.cardId, e.clientX, e.clientY, e.timeStamp);
      }
      return;
    }

    if (g.type === "panOrSelect") {
      if (!g.moved) {
        selectOnly(g.cardId, true);
        handleCardTapOrDoubleTap(g.cardId, e.clientX, e.clientY, e.timeStamp);
      }
      return;
    }

    if (g.type === "panOrClear") {
      if (!g.moved && state.selectedIds.size > 0) {
        selectOnly(null, true);
      }
      return;
    }

    if (g.type === "noteTap") {
      if (!g.moved) {
        const world = screenToWorld(e.clientX, e.clientY);
        openCreateNoteModal(world.x, world.y);
      }
      return;
    }

    if (g.type === "elementDrag" && g.moved) {
      if (e.type === "pointercancel") renderEditOverlay();
      else onElementDragEnd(g);
      return;
    }

    if (g.type === "editTap" || g.type === "elementDrag") {
      if (!g.moved) {
        const hit = hitTestActiveArtboard(screenToWorld(e.clientX, e.clientY));
        if (hit) {
          tapElement(hit, e.clientX, e.clientY, e.timeStamp);
        } else if (g.onActiveArtboard && !state.edit.inspect) {
          state.edit.early.push({ at: screenToWorld(e.clientX, e.clientY), x: e.clientX, y: e.clientY, time: e.timeStamp });
        } else if (!g.onActiveArtboard) {
          // Clicking outside active artboard clears element selection (or exits if already none)
          if (state.edit.selectedEl) {
            endStyle();
            state.edit.selectedEl = null;
            renderEditOverlay();
            renderInspector();
            syncSelectionToServer();
          } else {
            exitArtboardEdit();
          }
        }
      }
    }
  }

  // Chooses an element. The second time within 340 ms its text is edited.
  function tapElement(hit, x, y, now) {
    const prev = state.lastTap;
    const again =
      now - prev.time < 340 && prev.cardId === hit.selector && Math.hypot(x - prev.x, y - prev.y) < 28 && !READ_ONLY;
    state.lastTap = { time: again ? 0 : now, x, y, cardId: hit.selector };
    selectEl(hit);
    if (again && hit.editableText) editTextInPlace();
  }

  function onViewportWheel(e) {
    e.preventDefault();
    cancelCameraAnim();

    // Ctrl+wheel (and macOS trackpad pinch which emits ctrlKey: true) -> Zoom around cursor
    if (e.ctrlKey || e.metaKey) {
      const intensity = e.deltaMode === 1 ? 0.06 : 0.008;
      const factor = Math.exp(-e.deltaY * intensity);
      zoomAroundScreenPoint(factor, e.clientX, e.clientY);
      return;
    }

    // Standard wheel / trackpad two-finger scroll -> Pan
    const scale = e.deltaMode === 1 ? 24 : 1;
    state.camera.x -= e.deltaX * scale;
    state.camera.y -= e.deltaY * scale;
    applyCamera();
  }

  function onKeyDown(e) {
    if (e.isComposing) return;

    if (e.key === "Escape" || e.code === "Escape") {
      if (state.modal) {
        e.preventDefault();
        closeModal();
        return;
      }
      if (state.edit.cardId) {
        e.preventDefault();
        // One step out: from the element to the artboard, from there to the board.
        if (state.edit.selectedEl) {
          flushNudge();
          selectEl(null);
        } else exitArtboardEdit();
        return;
      }
      if (state.selectedIds.size > 0) {
        e.preventDefault();
        selectOnly(null, true);
        return;
      }
      if (state.tool !== "select") {
        e.preventDefault();
        setTool("select");
      }
      return;
    }

    if (
      state.modal ||
      isEditableTarget(e.target) ||
      isEditableTarget(document.activeElement) ||
      !dom.authScreen.classList.contains("is-hidden")
    ) {
      return;
    }

    const mod = e.metaKey || e.ctrlKey;

    if (onEditingKey(e, mod)) {
      e.preventDefault();
      return;
    }

    if (mod && e.shiftKey && matchesShortcutKey(e, "l", "KeyL")) {
      e.preventDefault();
      applyTheme(state.theme === "dark" ? "light" : "dark");
      return;
    }

    if (mod && !e.shiftKey && !e.altKey && matchesShortcutKey(e, "z", "KeyZ")) {
      if (!state.edit.cardId && state.deleteUndoStack.length > 0) {
        e.preventDefault();
        if (!e.repeat) undoOnBoard();
      }
      return;
    }

    if (mod && (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0")) {
      e.preventDefault();
      resetZoomTo100();
      return;
    }

    if (mod && (e.key === "=" || e.key === "+" || e.code === "Equal" || e.code === "NumpadAdd")) {
      e.preventDefault();
      const rect = dom.viewport.getBoundingClientRect();
      zoomAroundScreenPoint(1.22, rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
      return;
    }

    if (mod && (e.key === "-" || e.code === "Minus" || e.code === "NumpadSubtract")) {
      e.preventDefault();
      const rect = dom.viewport.getBoundingClientRect();
      zoomAroundScreenPoint(1 / 1.22, rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
      return;
    }

    if (e.shiftKey && !mod && !e.altKey && (e.key === "!" || e.code === "Digit1")) {
      e.preventDefault();
      fitAll(true);
      return;
    }

    if (!mod && !e.altKey) {
      if (matchesShortcutKey(e, "v", "KeyV")) {
        e.preventDefault();
        setTool("select");
        return;
      }
      if (matchesShortcutKey(e, "h", "KeyH")) {
        e.preventDefault();
        setTool("hand");
        return;
      }
      if (!READ_ONLY && matchesShortcutKey(e, "n", "KeyN")) {
        e.preventDefault();
        setTool("note");
        return;
      }
      // Space on a button reached with Tab presses that button.
      if (e.code === "Space" && !state.spaceDown && !(e.target.matches && e.target.matches("button:focus-visible"))) {
        e.preventDefault();
        state.spaceDown = true;
        updateViewportCursor();
        return;
      }
      if (
        e.key === "Delete" ||
        e.key === "Backspace" ||
        e.code === "Delete" ||
        e.code === "Backspace"
      ) {
        if (state.edit.cardId || READ_ONLY) {
          return;
        }
        e.preventDefault();
        if (!e.repeat) {
          deleteSelectedCards();
        }
      }
    }
  }

  function onKeyUp(e) {
    if (e.code === "Space" && state.spaceDown) {
      state.spaceDown = false;
      updateViewportCursor();
    }
  }

  // =========================================================================
  // Edits inside an artboard: one after the other, with undo
  // =========================================================================

  function currentEl() {
    return state.edit.cardId ? state.edit.selectedEl : null;
  }

  // Runs edits in order, so that each one sees the file as the one before left it.
  function queueEdit(run) {
    const next = state.editQueue.then(run, run);
    state.editQueue = next.catch(() => {});
    return next;
  }

  // The page's source, or null when it cannot be read (a file outside the project's folder):
  // it can still be edited then, but not undone.
  async function readSource(card) {
    const { project } = state;
    const path = card.htmlPath;
    try {
      const source = await apiPost("file.read", { path });
      if (state.project === project) lastRead = { project, path, source };
      return source;
    } catch (_) {
      return null;
    }
  }

  // The file as it was last read, so that a change need not wait for reading it again. A revision is the hash of the file, and the server
  // refuses a change that names another one than the file has: so whoever sends `revision` with the change may take this for what is there.
  // Nothing else may. `file.write` checks no revision, so who writes the whole file has to read it first.
  let lastRead = null; // { project, path, source }
  function rememberedSource(card, revision) {
    const known = lastRead && lastRead.project === state.project && lastRead.path === card.htmlPath ? lastRead.source : null;
    return known && revision && known.revision === revision ? known : null;
  }
  // After news of the board: gone when the design has another file by now, or is gone itself.
  function forgetOldSource() {
    if (lastRead && !state.cards.some((card) => card.htmlPath === lastRead.path && card.revision === lastRead.source.revision)) lastRead = null;
  }

  // Shows the picture of `revision` for a card whose file this page just changed.
  function showRevision(cardId, revision) {
    const card = getCard(cardId);
    if (!card || !revision) return;
    card.revision = revision;
    const node = state.cardDom.get(cardId);
    const img = node && node.querySelector(".artboard-img");
    const frame = node && node.querySelector(".artboard-frame");
    if (img && frame) updateArtboardImage(img, frame, card, true);
  }

  // The text that one edit replaced, with enough around it to find the place again.
  function changeBetween(before, after) {
    let start = 0;
    const shortest = Math.min(before.length, after.length);
    while (start < shortest && before[start] === after[start]) start += 1;
    let end = 0;
    while (
      end < shortest - start &&
      before[before.length - 1 - end] === after[after.length - 1 - end]
    ) {
      end += 1;
    }
    return {
      at: start,
      lead: before.slice(Math.max(0, start - 80), start),
      old: before.slice(start, before.length - end),
      now: after.slice(start, after.length - end),
      tail: before.slice(before.length - end, before.length - end + 80),
    };
  }

  // Undoes (or redoes) one edit and only that: what others wrote to the file since stays.
  async function stepEdit(from, to, verb) {
    const cardId = state.edit.cardId;
    await flushNudge();
    return queueEdit(async () => {
      let at = from.length - 1;
      while (at >= 0 && from[at].cardId !== cardId) at -= 1;
      const card = getCard(cardId);
      if (at < 0 || !card) return;
      const entry = from[at];
      const project = state.project;
      const source = await apiPost("file.read", { path: card.htmlPath });
      const { old, now } = entry.change;
      // With less around it when somebody changed what stood next to it, as long as there is one such place.
      let place = -1;
      let exact = false;
      let lead = "";
      let tail = "";
      for (const around of [80, 40, 16, 6]) {
        lead = entry.change.lead.slice(-around);
        tail = entry.change.tail.slice(0, around);
        // Where it was, when it is there: things that look the same can stand in a row.
        const there = entry.change.at - lead.length;
        if (there >= 0 && source.content.startsWith(lead + now + tail, there)) {
          place = there;
          exact = true;
          break;
        }
        place = source.content.indexOf(lead + now + tail);
        if (place >= 0) break;
      }
      const found = lead + now + tail;
      if (place < 0 || (!exact && source.content.indexOf(found, place + 1) >= 0)) {
        from.splice(at, 1);
        showToast(`Cannot ${verb}: this part was changed since`, { color: "var(--warn)" });
        return;
      }
      const content =
        source.content.slice(0, place) + lead + old + tail + source.content.slice(place + found.length);
      const out = await apiPost("file.write", { path: card.htmlPath, content }, project, "", pictureWithChange(cardId));
      from.splice(at, 1);
      news("undo");
      to.push({ cardId, change: { at: place + lead.length, lead: entry.change.lead, old: now, now: old, tail: entry.change.tail } });
      if (state.project !== project) return;
      showRevision(cardId, out.revision);
      showToast(verb === "undo" ? "Undone" : "Redone");
      if (state.edit.cardId === cardId) {
        await refreshActiveInspect(state.edit.selectedEl && state.edit.selectedEl.selector);
      }
    }).catch((err) => showToast(err.message || `Could not ${verb}`, { color: "var(--danger)" }));
  }

  const undoEdit = () => stepEdit(state.editUndo, state.editRedo, "undo");
  const redoEdit = () => stepEdit(state.editRedo, state.editUndo, "redo");

  // Undo on the board: the last removal, move or added files, whichever came last.
  async function undoOnBoard() {
    news("undo");
    const entry = state.deleteUndoStack[state.deleteUndoStack.length - 1];
    if (!entry) return;
    if (entry.moved) {
      state.deleteUndoStack.pop();
      const card = getCard(entry.moved.id);
      if (!card) return;
      card.x = entry.moved.x;
      card.y = entry.moved.y;
      renderBoard();
      saveCardLayout(card.id, { x: card.x, y: card.y });
      return;
    }
    if (entry.added) {
      state.deleteUndoStack.pop();
      const ids = entry.added.filter((id) => getCard(id));
      if (!ids.length) return;
      try {
        await apiPost("card.delete", { ids });
        showToast(ids.length === 1 ? "Removed it again (file kept)" : `Removed ${ids.length} cards again (files kept)`);
      } catch (err) {
        state.deleteUndoStack.push(entry);
        news("undo");
        showToast(err.message || "Undo failed", { color: "var(--danger)" });
      }
      return;
    }
    undoLastDelete();
  }

  function pushBoardUndo(entry) {
    news("undo");
    state.deleteUndoStack.push(entry);
    if (state.deleteUndoStack.length > 20) state.deleteUndoStack.shift();
  }

  function isRootEl(el) {
    return !el || el.tag === "html" || el.tag === "body";
  }

  // What moves or grows when `el` is dragged: a word inside a line cannot, the block around it can.
  function movableEl(el) {
    if (isRootEl(el)) return null;
    const inline = (e) => ((e.styles && e.styles.display) || "") === "inline" && !/^(img|svg|video|canvas|iframe)$/.test(e.tag);
    if (!inline(el)) return el;
    let best = null;
    for (const e of (state.edit.inspect && state.edit.inspect.elements) || []) {
      if (isRootEl(e) || inline(e) || !e.byteSpan || !el.byteSpan) continue;
      if (e.byteSpan.start > el.byteSpan.start || e.byteSpan.end < el.byteSpan.end) continue;
      if (!best || e.byteSpan.start >= best.byteSpan.start) best = e;
    }
    return best;
  }

  function selectEl(el) {
    endStyle();
    state.edit.selectedEl = el;
    state.edit.hoverEl = null;
    renderEditOverlay();
    renderInspector();
    syncSelectionToServer();
    clearTimeout(sheetTimer);
    // After the time of a second tap, which has to find the element where it was.
    if (el && window.innerWidth <= 720) sheetTimer = setTimeout(keepAboveSheet, 400);
  }

  // On a phone the panel comes from below: the chosen element moves up when it is under it.
  let sheetTimer = 0;
  function keepAboveSheet() {
    const el = state.edit.selectedEl;
    const card = getCard(state.edit.cardId);
    if (!el || !el.rect || !card || isRootEl(el) || state.gesture || state.modal || document.querySelector(".inline-text")) return;
    const vp = (state.edit.inspect && state.edit.inspect.viewport) || card.viewport;
    const box = artboardRectToWorldBox(card, vp, el.rect);
    const { x, y, z } = state.camera;
    const free = dom.inspector.getBoundingClientRect().top - dom.viewport.getBoundingClientRect().top - 16;
    const up = Math.min((box.y + box.h) * z + y - free, box.y * z + y - 90);
    if (up > 0) animateCameraTo({ x, y: y - up, z });
  }

  // World px per CSS px of the artboard being edited.
  function editScale() {
    const card = getCard(state.edit.cardId);
    const vp = (state.edit.inspect && state.edit.inspect.viewport) || (card && card.viewport) || [1920, 1080];
    return card ? { x: card.w / Math.max(vp[0], 1), y: card.h / Math.max(vp[1], 1) } : { x: 1, y: 1 };
  }

  // Shows where the selected element will be, before the server has drawn it there.
  function previewRect(rect) {
    const card = getCard(state.edit.cardId);
    const box = dom.layerEdit.querySelector(".edit-box-selected");
    if (!card || !box) return;
    const vp = (state.edit.inspect && state.edit.inspect.viewport) || card.viewport;
    const w = artboardRectToWorldBox(card, vp, rect);
    box.style.transform = `translate(${w.x}px, ${w.y}px)`;
    box.style.width = `${Math.max(w.w, 2)}px`;
    box.style.height = `${Math.max(w.h, 2)}px`;
  }

  // Arrow keys: the box moves at once, the file is written when the keys rest.
  function nudgeSelected(dx, dy) {
    const el = movableEl(currentEl());
    if (!el || !el.rect) return;
    if (el !== state.edit.selectedEl) selectEl(el);
    if (state.nudge && (state.nudge.cardId !== state.edit.cardId || state.nudge.el.selector !== el.selector)) flushNudge();
    const n = state.nudge || { el, cardId: state.edit.cardId, dx: 0, dy: 0, timer: 0 };
    n.dx += dx;
    n.dy += dy;
    clearTimeout(n.timer);
    n.timer = setTimeout(flushNudge, 300);
    state.nudge = n;
    previewRect(Object.assign({}, n.el.rect, { x: n.el.rect.x + n.dx, y: n.el.rect.y + n.dy }));
  }

  function flushNudge() {
    flushStyle();
    const n = state.nudge;
    if (!n) return Promise.resolve();
    clearTimeout(n.timer);
    state.nudge = null;
    if (!n.dx && !n.dy) return Promise.resolve();
    return queueEdit(() => patchElement(n.cardId, n.el, { nudge: [n.dx, n.dy] }));
  }

  // The new box of an element whose `handle` ("nw", "e", ...) was dragged by (dx, dy) CSS px.
  function resizedRect(r, handle, dx, dy) {
    const out = { x: r.x, y: r.y, w: r.w, h: r.h };
    if (handle.includes("e")) out.w = Math.max(1, r.w + dx);
    if (handle.includes("s")) out.h = Math.max(1, r.h + dy);
    if (handle.includes("w")) {
      out.w = Math.max(1, r.w - dx);
      out.x = r.x + r.w - out.w;
    }
    if (handle.includes("n")) {
      out.h = Math.max(1, r.h - dy);
      out.y = r.y + r.h - out.h;
    }
    return out;
  }

  function onElementDragMove(g, dx, dy) {
    const s = editScale();
    g.dx = Math.round(dx / state.camera.z / s.x);
    g.dy = Math.round(dy / state.camera.z / s.y);
    previewRect(
      g.handle
        ? resizedRect(g.el.rect, g.handle, g.dx, g.dy)
        : Object.assign({}, g.el.rect, { x: g.el.rect.x + g.dx, y: g.el.rect.y + g.dy })
    );
  }

  function onElementDragEnd(g) {
    if (!g.dx && !g.dy) return renderEditOverlay();
    const cardId = state.edit.cardId;
    if (!g.handle) return queueEdit(() => patchElement(cardId, g.el, { nudge: [g.dx, g.dy] }));
    const want = resizedRect(g.el.rect, g.handle, g.dx, g.dy);
    return queueEdit(() => resizeElement(cardId, g.el, g.handle, want));
  }

  // `width` does not count padding and border unless the page says so, and moving the left edge of
  // a centred element moves it too. So the box is looked at after the first write, and put right.
  async function resizeElement(cardId, el, handle, want) {
    const wide = /[ew]/.test(handle);
    const tall = /[ns]/.test(handle);
    const step = {}; // up to three writes, one undo
    const first = await patchElement(
      cardId,
      el,
      { resize: [wide ? Math.round(want.w) : null, tall ? Math.round(want.h) : null] },
      null,
      { quiet: true, step }
    );
    const got = first && first.element && first.element.rect;
    if (!got || state.edit.cardId !== cardId) return;
    const fix = {};
    const overW = wide ? got.w - want.w : 0;
    const overH = tall ? got.h - want.h : 0;
    const smaller = (size, over) => (Math.abs(over) >= 1 ? Math.max(0, Math.round(size - over)) : null);
    const size = [wide ? smaller(want.w, overW) : null, tall ? smaller(want.h, overH) : null];
    if (size[0] !== null || size[1] !== null) fix.resize = size;
    let out = first;
    if (fix.resize) out = (await patchElement(cardId, el, fix, null, { quiet: true, step, more: true })) || first;
    const now = (out.element && out.element.rect) || got;
    const move = [Math.round(want.x - now.x), Math.round(want.y - now.y)];
    if (move[0] || move[1]) await patchElement(cardId, el, { nudge: move }, null, { quiet: true, step, more: true });
    await refreshActiveInspect(el.selector);
  }

  function toggleStyle(name, on, off, isOn) {
    const el = currentEl();
    if (!el) return;
    patchSelectedElement((now) => ({ style: { [name]: isOn((now.styles && now.styles[name]) || "") ? off : on } }));
  }
  const isBold = (v) => parseInt(v, 10) >= 600 || v === "bold";
  const isItalic = (v) => v === "italic" || v.startsWith("oblique");
  const toggleBold = () => toggleStyle("font-weight", "700", "400", isBold);
  const toggleItalic = () => toggleStyle("font-style", "italic", "normal", isItalic);

  function deleteSelectedElement() {
    const el = currentEl();
    if (!el) return;
    if (isRootEl(el)) {
      showToast("The page itself cannot be deleted here", { color: "var(--warn)" });
      return;
    }
    patchSelectedElement({ delete: true }, "Deleted element");
  }

  function copyText(text, said) {
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      showToast("This browser does not let the page copy", { color: "var(--warn)" });
      return;
    }
    navigator.clipboard
      .writeText(text)
      .then(() => showToast(said))
      .catch(() => showToast("The browser did not allow copying", { color: "var(--warn)" }));
  }

  // The colour behind an element, so that the text being typed covers the text in the picture.
  function colorBehind(el) {
    let best = null;
    for (const e of (state.edit.inspect && state.edit.inspect.elements) || []) {
      const bg = safeCssColor(e.styles && e.styles["background-color"]);
      if (!bg || !e.byteSpan || !el.byteSpan) continue;
      if (e.byteSpan.start > el.byteSpan.start || e.byteSpan.end < el.byteSpan.end) continue;
      if (!best || e.byteSpan.start >= best.start) best = { start: e.byteSpan.start, bg };
    }
    return best ? best.bg : "#ffffff";
  }

  // Edits the text where it stands, in its own size and colour.
  async function editTextInPlace() {
    await flushNudge();
    await state.editQueue;
    const el = currentEl();
    const card = getCard(state.edit.cardId);
    if (!el || !card || !el.rect) return;
    if (!el.editableText) {
      showToast("This element has no text of its own. Click the text inside it.", { color: "var(--warn)" });
      return;
    }
    closeInlineText(true);
    const s = editScale();
    const box = artboardRectToWorldBox(card, state.edit.inspect && state.edit.inspect.viewport, el.rect);
    const styles = el.styles || {};
    const size = (parseFloat(styles["font-size"]) || 16) * s.y;
    const pads = String(styles.padding || "0").split(/\s+/).map((p) => (parseFloat(p) || 0) * s.y);
    const [top, right = top, bottom = top, left = right] = pads;

    const area = document.createElement("textarea");
    area.className = "inline-text";
    area.setAttribute("aria-label", "Element text");
    area.spellcheck = false;
    area.value = el.text || "";
    Object.assign(area.style, {
      left: `${box.x}px`,
      top: `${box.y}px`,
      width: `${Math.max(box.w, size * 2)}px`,
      minHeight: `${box.h}px`,
      padding: `${top}px ${right}px ${bottom}px ${left}px`,
      fontSize: `${size}px`,
      lineHeight: parseFloat(styles["line-height"]) ? `${parseFloat(styles["line-height"]) * s.y}px` : "normal",
      fontFamily: styles["font-family"] || "sans-serif",
      fontWeight: styles["font-weight"] || "400",
      fontStyle: styles["font-style"] || "normal",
      letterSpacing: parseFloat(styles["letter-spacing"]) ? `${parseFloat(styles["letter-spacing"]) * s.x}px` : "normal",
      textAlign: styles["text-align"] || "start",
      color: safeCssColor(styles.color) || "#000000",
      backgroundColor: colorBehind(el),
    });
    const grow = () => {
      area.style.height = "0";
      area.style.height = `${area.scrollHeight}px`;
    };
    area.addEventListener("input", grow);
    area.addEventListener("pointerdown", (e) => e.stopPropagation());
    area.addEventListener("blur", () => closeInlineText(true));
    area.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        closeInlineText(!e.shiftKey);
      } else if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        closeInlineText(true);
      }
    });
    state.inlineText = { area, cardId: card.id, el, was: area.value };
    dom.layerEdit.parentElement.appendChild(area);
    scaleLabels();
    grow();
    area.focus({ preventScroll: true });
    area.select();
  }

  function closeInlineText(keep) {
    const open = state.inlineText;
    if (!open) return;
    state.inlineText = null;
    const value = open.area.value;
    open.area.remove();
    focusViewport();
    if (keep && value !== open.was) {
      queueEdit(() => patchElement(open.cardId, open.el, { text: value }));
    }
  }

  // =========================================================================
  // Files dropped on the board, pasted, or picked
  // =========================================================================

  const PICTURE_FILE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
  const PAGE_FILE = /\.html?$/i;
  const USED_FILE = /\.(css|js|json|woff2?|ttf|otf|pdf)$/i;
  const MOST_FILES = 100;
  const MOST_FILE_BYTES = 20 * 1024 * 1024;

  function carriesFiles(e) {
    return Boolean(e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files"));
  }

  function canAddFiles() {
    return !READ_ONLY && state.boardReady && !state.modal && dom.authScreen.classList.contains("is-hidden");
  }

  function readEntries(reader) {
    return new Promise((done, failed) => reader.readEntries(done, failed));
  }

  // Everything in a dropped folder, with the paths inside it. Hidden files stay out.
  async function filesOfEntry(entry, prefix, out) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__MACOSX") return;
    if (out.length > MOST_FILES) return;
    if (entry.isFile) {
      // One file that cannot be read (a broken link, no permission) does not hold up the others.
      const file = await new Promise((done) => entry.file(done, () => done(null)));
      out.push({ file: file || new File([], entry.name), path: prefix + entry.name, unreadable: !file });
      return;
    }
    const reader = entry.createReader();
    for (;;) {
      const some = await readEntries(reader).catch(() => []);
      if (!some.length) return;
      for (const child of some) await filesOfEntry(child, `${prefix}${entry.name}/`, out);
    }
  }

  // The entries have to be taken before the first `await`: the browser empties the list after it.
  function filesOfTransfer(transfer) {
    const entries = Array.from(transfer.items || [])
      .filter((item) => item.kind === "file")
      .map((item) => (item.webkitGetAsEntry ? item.webkitGetAsEntry() : null));
    const files = Array.from(transfer.files || []);
    if (!entries.some((entry) => entry && entry.isDirectory)) {
      return Promise.resolve(files.map((file) => ({ file, path: file.name })));
    }
    return (async () => {
      const out = [];
      for (const entry of entries) if (entry) await filesOfEntry(entry, "", out);
      return out;
    })();
  }

  function shortId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function uploadFile(project, path, file) {
    const url = onBoard(`/files/${encodeURIComponent(project)}/${path.split("/").map(encodeURIComponent).join("/")}`);
    const res = await fetch(url, { method: "PUT", credentials: "same-origin", headers: buildHeaders(), body: file });
    return (await parseResponse(res)).path;
  }

  async function inTurns(list, atOnce, run) {
    let next = 0;
    const lane = async () => {
      while (next < list.length) {
        const item = list[next];
        next += 1;
        await run(item);
      }
    };
    await Promise.all(Array.from({ length: Math.min(atOnce, list.length) }, lane));
  }

  // Puts pictures and pages on the board, the first at `at`. Pages keep their folder, so that the
  // styles and pictures dropped with them are found; pictures go into `images`, as in the app.
  async function importFiles(found, at) {
    if (!found.length || !canAddFiles()) return;
    if (found.length > MOST_FILES) {
      showToast(`Nothing added: at most ${MOST_FILES} files at once`, { color: "var(--danger)" });
      return;
    }
    const project = state.project;
    const refused = [];
    const taken = [];
    const pages = found.some((f) => PAGE_FILE.test(f.path));
    for (const f of found) {
      const known = PICTURE_FILE.test(f.path) || PAGE_FILE.test(f.path) || (pages && USED_FILE.test(f.path));
      if (f.unreadable) refused.push(`${f.file.name} cannot be read`);
      else if (basename(f.path).startsWith(".")) refused.push(`${f.file.name} is a hidden file`);
      else if (!known) refused.push(`${f.file.name} is not a picture or an HTML page`);
      else if (f.file.size > MOST_FILE_BYTES) refused.push(`${f.file.name} is larger than 20 MB`);
      else taken.push(f);
    }
    if (taken.length) showToast(taken.length === 1 ? `Adding ${taken[0].file.name}…` : `Adding ${taken.length} files…`, { duration: 60000 });

    // A picture that a page or style sheet names belongs to it and gets no card of its own.
    const sources = pages
      ? (await Promise.all(taken.filter((f) => /\.(html?|css)$/i.test(f.path)).map((f) => f.file.text().catch(() => "")))).join("\n")
      : "";
    const folder = `drops/${shortId()}`;
    let signedOut = false;
    await inTurns(taken, 3, async (f) => {
      if (signedOut) return;
      const name = basename(f.path);
      const used = pages && (f.path.includes("/") || sources.includes(name) || sources.includes(encodeURI(name)) || sources.includes(encodeURIComponent(name)));
      const dot = name.lastIndexOf(".");
      const alone = PICTURE_FILE.test(name) && !used;
      try {
        f.saved = await uploadFile(
          project,
          alone ? `images/${Array.from(name.slice(0, dot)).slice(0, 60).join("")}-${shortId()}${name.slice(dot)}` : `${folder}/${f.path}`,
          f.file
        );
        f.card = alone || PAGE_FILE.test(name);
      } catch (err) {
        if (err.status === 401) signedOut = true;
        refused.push(`${name}: ${err.message || "could not be saved"}`);
      }
    });

    if (signedOut) return hideToast(); // the sign-in screen is up

    const added = [];
    let x = Math.round(at.x);
    let y = Math.round(at.y);
    let tallest = 0;
    for (const f of taken.filter((t) => t.saved && t.card)) {
      try {
        const page = PAGE_FILE.test(f.path);
        const title = fileStem(f.path);
        const card = await apiPost(
          "card.add",
          page
            ? { kind: "artboard", htmlPath: f.saved, x, y, exact: true }
            : { kind: "image", image: f.saved, title, x, y, exact: true },
          project
        );
        added.push(card);
        tallest = Math.max(tallest, card.h);
        x += card.w + 24;
        if (added.length % 4 === 0) {
          x = Math.round(at.x);
          y += tallest + 64;
          tallest = 0;
        }
      } catch (err) {
        refused.push(`${f.file.name}: ${err.message || "could not be added"}`);
      }
    }
    if (state.project === project && added.length) {
      for (const card of added) if (!getCard(card.id)) state.cards.push(card);
      pushBoardUndo({ added: added.map((card) => card.id) });
      state.selectedIds = new Set(added.map((card) => card.id));
      renderBoard();
      syncSelectionToServer();
    }
    const said = added.length === 1 ? `Added ${cardLabel(added[0])}` : added.length ? `Added ${added.length} cards` : "Nothing added";
    if (refused.length) {
      const more = refused.length > 1 ? ` (and ${refused.length - 1} more)` : "";
      showToast(`${said}. Left out: ${refused[0]}${more}`, { color: added.length ? "var(--warn)" : "var(--danger)", duration: 9000 });
      return;
    }
    showToast(said);
    if (state.project === project) tellMissingFiles(added.filter((card) => card.kind === "artboard"), project);
  }

  // A page dropped without its folder has lost its pictures: say so while the person still knows where they are.
  async function tellMissingFiles(cards, project) {
    for (const card of cards.slice(0, 5)) {
      try {
        const page = await apiPost("artboard.inspect", { cardId: card.id, limit: 1 }, project);
        const missing = (page.netFailures || []).filter((f) => !/^(https?:)?\/\//i.test(f.url || ""));
        if (!missing.length) continue;
        showToast(
          `${cardLabel(card)} uses ${missing.length === 1 ? "a file that is" : `${missing.length} files that are`} not here. Drop its whole folder instead.`,
          { color: "var(--warn)", duration: 9000 }
        );
        return;
      } catch (_) {
        return;
      }
    }
  }

  // Around the mouse, or in the middle of the view while it is elsewhere.
  function placeForFiles(point) {
    const rect = dom.viewport.getBoundingClientRect();
    const p = point || state.lastPointer || { x: rect.left + rect.width / 2 - 100, y: rect.top + rect.height / 2 - 80 };
    return screenToWorld(p.x, p.y);
  }

  function showDropHint(on) {
    dom.viewport.classList.toggle("is-dropping", on);
  }

  function onDragOver(e) {
    if (!carriesFiles(e)) return;
    // Also where nothing can be added: a missed drop must not replace the board with the file.
    e.preventDefault();
    const fine = canAddFiles();
    e.dataTransfer.dropEffect = fine ? "copy" : "none";
    showDropHint(fine);
  }

  function onDrop(e) {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    showDropHint(false);
    if (!canAddFiles()) return;
    const at = placeForFiles({ x: e.clientX, y: e.clientY });
    filesOfTransfer(e.dataTransfer)
      .then((found) => importFiles(found, at))
      .catch((err) => showToast(err.message || "The files could not be read", { color: "var(--danger)" }));
  }

  function onPaste(e) {
    if (!canAddFiles() || isEditableTarget(e.target) || !e.clipboardData) return;
    const files = Array.from(e.clipboardData.files || []);
    if (!files.length) return;
    e.preventDefault();
    importFiles(files.map((file) => ({ file, path: file.name || "pasted.png" })), placeForFiles(null));
  }

  function pickFiles(at) {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = "image/*,.html,.htm,.css";
    input.addEventListener("change", () => {
      importFiles(Array.from(input.files || []).map((file) => ({ file, path: file.name })), at);
    });
    input.click();
  }

  // A menu cannot cause a real paste, so it asks the browser for the clipboard's picture.
  async function pasteFromMenu(at) {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith("image/"));
        if (!type) continue;
        const blob = await item.getType(type);
        const name = `pasted.${type === "image/svg+xml" ? "svg" : type.slice(6).replace("jpeg", "jpg")}`;
        importFiles([{ file: new File([blob], name, { type }), path: name }], at);
        return;
      }
      showToast("There is no picture to paste. For files, press Cmd+V or Ctrl+V.", { color: "var(--warn)" });
    } catch (_) {
      showToast("Press Cmd+V or Ctrl+V to paste", { color: "var(--warn)" });
    }
  }

  // =========================================================================
  // Right-click menu
  // =========================================================================

  async function pictureOf(card) {
    const res = await fetch(card.kind === "artboard" ? artboardRenderUrl(card, 2) : resolveImageUrl(card, state.project), {
      credentials: "same-origin",
    });
    if (!res.ok) throw new Error(`The picture could not be loaded (${res.status})`);
    // Said when there was no room to draw it as large as asked: nobody sees that from the file.
    const scale = Number(res.headers.get("x-canvas-scale"));
    return { blob: await res.blob(), less: scale > 0 && scale < 2 ? `at ${scale}x instead of 2x, as this design is large or heavy to draw` : "" };
  }

  async function downloadPicture(card) {
    try {
      const { blob, less } = await pictureOf(card);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const own = card.kind === "image" ? (basename(card.image).match(PICTURE_FILE) || [])[1] : null;
      link.href = url;
      link.download = `${cardLabel(card).replace(/[^\p{L}\p{N} ._-]+/gu, "-").slice(0, 80) || "design"}.${own || "png"}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      if (less) showToast(`Downloaded ${less}`, { color: "var(--warn)", duration: 9000 });
    } catch (err) {
      showToast(err.message || "Download failed", { color: "var(--danger)" });
    }
  }

  function copyPicture(card) {
    if (!window.ClipboardItem || !navigator.clipboard || !navigator.clipboard.write) {
      showToast("This browser cannot copy pictures", { color: "var(--warn)" });
      return;
    }
    let less = "";
    let why = "The browser did not allow copying";
    const picture = pictureOf(card).then(
      (got) => {
        ({ less } = got);
        return got.blob;
      },
      (err) => {
        why = err.message || "Copying failed";
        throw err;
      }
    );
    navigator.clipboard
      .write([new ClipboardItem({ "image/png": picture })])
      .then(() => (less ? showToast(`Copied ${less}`, { color: "var(--warn)", duration: 9000 }) : showToast("Copied as PNG")))
      .catch(() => showToast(why, { color: "var(--warn)" }));
  }

  async function duplicateCard(card) {
    try {
      const copy =
        card.kind === "artboard"
          ? await apiPost("artboard.duplicate", { cardId: card.id })
          : await apiPost("card.add", {
              kind: card.kind,
              title: card.title,
              text: card.text,
              image: card.image,
              x: card.x + 24,
              y: card.y + 24,
              w: card.w,
              h: card.h,
              exact: true,
            });
      const made = copy.card || copy;
      if (!getCard(made.id)) state.cards.push(made);
      pushBoardUndo({ added: [made.id] });
      selectOnly(made.id, true);
      renderBoard();
      showToast(`Duplicated ${cardLabel(card)}`);
    } catch (err) {
      showToast(err.message || "Duplicate failed", { color: "var(--danger)" });
    }
  }

  function openAskAgentModal(card) {
    openModal("text", {
      mode: "askAgent",
      title: "Ask an Agent",
      label: "What should change?",
      context: `About ${cardLabel(card)}`,
      initialValue: "@agent ",
      submitLabel: "Send",
      hint: "Agents that wait for notes get it at once.",
      cardId: card.id,
      cursorAtEnd: true,
    });
  }

  // About the element that is chosen, else about the design or picture. False when there is none, or more than one.
  function askAboutSelected() {
    if (currentEl()) return openPinAgentModal(), true;
    const card = getCard(state.edit.cardId || (state.selectedIds.size === 1 ? Array.from(state.selectedIds)[0] : ""));
    if (!card || (card.kind !== "artboard" && card.kind !== "image")) return false;
    return openAskAgentModal(card), true;
  }

  function openRenameModal(card) {
    openModal("text", {
      mode: "rename",
      title: "Rename",
      label: "Name",
      initialValue: card.title || cardLabel(card),
      submitLabel: "Rename",
      cardId: card.id,
    });
  }

  function selectAllCards() {
    state.selectedIds = new Set(state.cards.map((card) => card.id));
    updateCardsSelectionAndModeClasses();
    renderEdges();
    syncSelectionToServer();
  }

  // Rows of [label, action, shortcut, "danger"]; null is a line between groups.
  function elementMenu(el) {
    const root = isRootEl(el);
    const line = `${basename((state.edit.inspect && state.edit.inspect.file) || "")}:${el.line || 0}`;
    return [
      el.editableText && ["Edit text", editTextInPlace, "Enter"],
      ["Ask an agent about this…", openPinAgentModal, "A"],
      null,
      !root && ["Bold", toggleBold, "⌘B"],
      !root && ["Italic", toggleItalic, "⌘I"],
      !root && ["Larger text", () => adjustSelectedFontSize(2)],
      !root && ["Smaller text", () => adjustSelectedFontSize(-2)],
      null,
      ["Copy file and line", () => copyText(line, `Copied ${line}`)],
      !root && ["Hide", () => patchSelectedElement({ visible: false }, "Hidden element")],
      !root && ["Delete element", deleteSelectedElement, "⌫", "danger"],
    ];
  }

  function cardMenu(card) {
    const design = card.kind === "artboard";
    const note = card.kind === "note" || card.kind === "idea";
    const picture = card.kind === "image";
    return [
      design && ["Edit design", () => enterArtboardEdit(card.id), "Enter"],
      note && ["Edit text", () => openEditNoteModal(card), "Enter"],
      (design || picture) && ["Ask an agent…", () => openAskAgentModal(card), "A"],
      null,
      !note && ["Rename…", () => openRenameModal(card)],
      (design || note || picture) && ["Duplicate", () => duplicateCard(card)],
      ["Zoom to it", () => focusCard(card.id), "⇧2"],
      null,
      design && ["Copy as PNG", () => copyPicture(card)],
      (design || picture) && ["Download picture", () => downloadPicture(card)],
      null,
      [design || picture ? "Remove from board" : "Delete", deleteSelectedCards, "⌫", "danger"],
    ];
  }

  function severalMenu(n) {
    const designs = Array.from(state.selectedIds).some((id) => (getCard(id) || {}).kind === "artboard");
    return [
      designs && ["Export as PDF…", () => openModal("pdf")],
      null,
      [`Remove ${n} cards`, deleteSelectedCards, "⌫", "danger"],
    ];
  }

  function boardMenu(at) {
    return [
      ["Add files…", () => pickFiles(at)],
      ["Paste picture", () => pasteFromMenu(at), "⌘V"],
      ["New note", () => openCreateNoteModal(at.x, at.y), "N"],
      ["New slide…", () => openModal("slide")],
      null,
      state.cards.length > 0 && ["Select all", selectAllCards, "⌘A"],
      ["Show everything", () => fitAll(true), "⇧1"],
      state.deleteUndoStack.length > 0 && ["Undo", undoOnBoard, "⌘Z"],
    ];
  }

  function onContextMenu(e) {
    if (READ_ONLY || e.shiftKey || isEditableTarget(e.target) || state.modal) return; // the browser's own menu
    e.preventDefault();
    // Ctrl+click on a Mac began a drag that will not be let go here.
    const dragged = state.gesture && state.gesture.type === "cardDrag" && state.gesture;
    if (dragged && dragged.raf) cancelAnimationFrame(dragged.raf);
    if (dragged && dragged.moved) renderBoard();
    state.gesture = null;
    state.activePointers.clear();
    if (state.edit.cardId) {
      const hit = hitTestActiveArtboard(screenToWorld(e.clientX, e.clientY));
      if (hit) {
        // A box that is already chosen stays chosen, or its menu could never be reached.
        const sel = state.edit.selectedEl;
        if (!sel || sel.selector !== hit.selector) selectEl(hit);
        openMenu(elementMenu(state.edit.selectedEl), e.clientX, e.clientY);
        return;
      }
      exitArtboardEdit();
    }
    const node = e.target.closest ? e.target.closest(".card") : null;
    const card = node ? getCard(node.dataset.cardId) : null;
    if (!card) {
      openMenu(boardMenu(screenToWorld(e.clientX, e.clientY)), e.clientX, e.clientY);
      return;
    }
    if (!state.selectedIds.has(card.id)) selectOnly(card.id, true);
    openMenu(state.selectedIds.size > 1 ? severalMenu(state.selectedIds.size) : cardMenu(card), e.clientX, e.clientY);
  }

  function openMenu(rows, x, y) {
    closeMenu();
    const menu = document.createElement("div");
    menu.className = "context-menu";
    menu.setAttribute("role", "menu");
    let line = false;
    for (const row of rows) {
      if (row === null) line = menu.childElementCount > 0;
      if (!row) continue;
      if (line) {
        const sep = document.createElement("div");
        sep.className = "context-menu-line";
        sep.setAttribute("role", "separator");
        menu.appendChild(sep);
        line = false;
      }
      const [label, run, key, kind] = row;
      const item = document.createElement("button");
      item.type = "button";
      item.className = `context-menu-item${kind ? ` is-${kind}` : ""}`;
      item.setAttribute("role", "menuitem");
      item.tabIndex = -1;
      const text = document.createElement("span");
      text.textContent = label;
      item.appendChild(text);
      if (key) {
        const hint = document.createElement("span");
        hint.className = "context-menu-key";
        hint.setAttribute("aria-hidden", "true");
        hint.textContent = key;
        item.appendChild(hint);
      }
      item.addEventListener("click", () => {
        closeMenu();
        run();
      });
      menu.appendChild(item);
    }
    menu.addEventListener("contextmenu", (e) => e.preventDefault());
    menu.addEventListener("keydown", (e) => {
      const items = Array.from(menu.querySelectorAll(".context-menu-item"));
      const at = items.indexOf(document.activeElement);
      const go = { ArrowDown: at + 1, ArrowUp: at < 0 ? items.length - 1 : at - 1 + items.length, Home: 0, End: items.length - 1 }[e.key];
      e.stopPropagation();
      if (go !== undefined) {
        e.preventDefault();
        items[go % items.length].focus();
      } else if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        closeMenu();
      }
    });
    document.body.appendChild(menu);
    const box = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - box.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - box.height - 8))}px`;
    menu.tabIndex = -1;
    menu.focus({ preventScroll: true });
    state.menu = menu;
  }

  function closeMenu() {
    if (!state.menu) return;
    state.menu.remove();
    state.menu = null;
    focusViewport();
  }

  // The keys of the Mac app that the page did not have. True when the key was one of them.
  function onEditingKey(e, mod) {
    if (READ_ONLY) return false;
    const plain = !mod && !e.altKey;
    const el = currentEl();
    const is = (letter, code) => matchesShortcutKey(e, letter, code);
    if (plain && !e.shiftKey && !e.repeat && is("a", "KeyA")) return askAboutSelected();
    if (state.edit.cardId) {
      if (mod && is("z", "KeyZ")) return e.repeat || (e.shiftKey ? redoEdit() : undoEdit()), true;
      if (!el) return false;
      if (mod && !e.shiftKey && is("b", "KeyB")) return toggleBold(), true;
      if (mod && !e.shiftKey && is("i", "KeyI")) return toggleItalic(), true;
      if (mod && e.shiftKey && is("h", "KeyH")) return patchSelectedElement({ visible: false }, "Hidden element"), true;
      if (!plain) return false;
      const step = e.shiftKey ? 10 : 1;
      const way = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (way) return nudgeSelected(way[0], way[1]), true;
      if (e.repeat) return false;
      if (e.key === "Enter") return editTextInPlace(), true;
      if (e.key === "Delete" || e.key === "Backspace") return deleteSelectedElement(), true;
      if (is("m", "KeyM")) return openPinAgentModal(), true;
      return false;
    }
    if (mod && !e.shiftKey && is("a", "KeyA")) return selectAllCards(), true;
    if (state.selectedIds.size !== 1 || !plain || e.repeat) return false;
    const card = getCard(Array.from(state.selectedIds)[0]);
    if (!card) return false;
    if (e.shiftKey && e.code === "Digit2") return focusCard(card.id), true;
    if (e.key !== "Enter") return false;
    if (card.kind === "artboard") return enterArtboardEdit(card.id), true;
    if (card.kind === "note" || card.kind === "idea") return openEditNoteModal(card), true;
    return false;
  }

  // =========================================================================
  // Event Wiring & Bootstrap
  // =========================================================================

  function bindEvents() {
    // Auth
    dom.authForm.addEventListener("submit", onAuthSubmit);
    dom.btnSignout.addEventListener("click", onSignOut);

    // Top-left HUD
    dom.projectSelect.addEventListener("change", () => {
      const next = dom.projectSelect.value;
      focusViewport();
      if (next && next !== state.project) {
        switchProject(next, { fit: true });
      }
    });
    dom.btnNewProject.addEventListener("click", () => openModal("project"));
    dom.modePill.addEventListener("click", () => {
      if (state.edit.cardId) exitArtboardEdit();
      focusViewport();
    });

    // Top-right HUD
    dom.btnNewSlide.addEventListener("click", () => openModal("slide"));
    dom.btnPdf.addEventListener("click", () => {
      openModal("pdf");
    });
    dom.btnTheme.addEventListener("click", () => {
      applyTheme(state.theme === "dark" ? "light" : "dark");
      focusViewport();
    });

    // Bottom-left Toast
    dom.toast.addEventListener("click", () => {
      if (state.toastCardId && getCard(state.toastCardId)) {
        focusCard(state.toastCardId);
      }
      hideToast();
      focusViewport();
    });

    // Bottom-center Toolbar
    for (const btn of dom.toolButtons) {
      btn.addEventListener("click", () => {
        setTool(btn.dataset.tool);
        focusViewport();
      });
    }

    // Bottom-right Zoom Pill
    dom.btnZoomOut.addEventListener("click", () => {
      const rect = dom.viewport.getBoundingClientRect();
      zoomAroundScreenPoint(1 / 1.25, rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
      focusViewport();
    });
    dom.btnZoomIn.addEventListener("click", () => {
      const rect = dom.viewport.getBoundingClientRect();
      zoomAroundScreenPoint(1.25, rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
      focusViewport();
    });
    dom.btnZoomReset.addEventListener("click", () => {
      resetZoomTo100();
      focusViewport();
    });
    dom.btnZoomFit.addEventListener("click", () => {
      fitAll(true);
      focusViewport();
    });

    // Inspector
    dom.btnInspClose.addEventListener("click", () => exitArtboardEdit());
    dom.btnInspDuplicateEmpty.addEventListener("click", duplicateActiveArtboard);
    dom.btnInspDuplicate.addEventListener("click", duplicateActiveArtboard);
    dom.btnInspEditText.addEventListener("click", openEditElementTextModal);
    dom.btnInspFontDec.addEventListener("click", () => adjustSelectedFontSize(-2));
    dom.btnInspFontInc.addEventListener("click", () => adjustSelectedFontSize(2));
    dom.btnInspHide.addEventListener("click", () =>
      patchSelectedElement({ visible: false }, "Hidden element")
    );
    dom.btnInspPin.addEventListener("click", openPinAgentModal);
    bindStyleFields();

    dom.inspSelector.addEventListener("click", () => {
      const text = dom.inspSelector.textContent;
      if (!text) return;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard
          .writeText(text)
          .then(() => showToast("Copied selector"))
          .catch(() => showToast("Copied"));
      }
    });

    dom.btnDiagOverflows.addEventListener("click", () => {
      state.edit.overflowOpen = !state.edit.overflowOpen;
      renderInspector();
    });
    dom.btnDiagNet.addEventListener("click", () => {
      state.edit.netFailOpen = !state.edit.netFailOpen;
      renderInspector();
    });

    // Modals
    dom.modalBackdrop.addEventListener("click", (e) => {
      if (e.target === dom.modalBackdrop) closeModal();
    });
    for (const btn of document.querySelectorAll(".modal-close")) {
      btn.addEventListener("click", closeModal);
    }
    dom.formProject.addEventListener("submit", onProjectFormSubmit);
    dom.formSlide.addEventListener("submit", onSlideFormSubmit);
    dom.formText.addEventListener("submit", onTextFormSubmit);
    if (dom.formPdf) dom.formPdf.addEventListener("submit", onPdfFormSubmit);
    dom.inputTextValue.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        dom.formText.requestSubmit();
      }
    });

    // Canvas Viewport Input
    dom.viewport.addEventListener("pointerdown", onViewportPointerDown);
    dom.viewport.addEventListener("pointermove", onViewportPointerMove);
    dom.viewport.addEventListener("pointerup", onViewportPointerUp);
    dom.viewport.addEventListener("pointercancel", onViewportPointerUp);
    dom.viewport.addEventListener("wheel", onViewportWheel, { passive: false });
    window.addEventListener("wheel", stopFollowing, { passive: true, capture: true });
    window.addEventListener("pointerdown", (e) => e.target.closest?.(".agent-avatar") || stopFollowing(), true);
    window.addEventListener("keydown", (e) => ["Shift", "Meta", "Control", "Alt", "Tab"].includes(e.key) || e.target.closest?.(".agent-avatar") || stopFollowing(), true);

    // Files, paste and the menu
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", (e) => {
      if (!e.relatedTarget) showDropHint(false);
    });
    window.addEventListener("drop", onDrop);
    window.addEventListener("paste", onPaste);
    dom.viewport.addEventListener("contextmenu", onContextMenu);
    dom.viewport.addEventListener("pointerleave", () => {
      state.lastPointer = null;
    });
    window.addEventListener("pointerdown", (e) => {
      if (state.menu && !state.menu.contains(e.target)) closeMenu();
    }, true);
    window.addEventListener("wheel", closeMenu, { passive: true });

    // Keyboard & Window
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("pagehide", keepView);
    window.addEventListener("blur", () => {
      closeMenu();
      state.spaceDown = false;
      state.activePointers.clear();
      updateViewportCursor();
    });
    // A visitor's page brings its board along, so Safari on a phone fits it before the page has its height (155 of 678 px). Until somebody
    // moves the board, it goes on fitting, though not under a finger that holds something.
    new ResizeObserver(([{ contentRect }]) => {
      state.screen = { width: contentRect.width, height: contentRect.height };
      const { camera, fitted, cameraAnim, gesture } = state;
      if (fitted && (cameraAnim || (fitted.x === camera.x && fitted.y === camera.y && fitted.z === camera.z)) && !gesture) fitAll(false);
      else if (!(placed && isCamera(placed.camera) && !gesture && placeView(placed.view))) applyCamera();
    }).observe(dom.viewport);

    // Save health
    dom.saveBannerRetry.addEventListener("click", () => {
      if (state.loadError) {
        loadBoard({ fit: !state.hasFittedProject });
      } else {
        retryUnsaved();
      }
    });
    dom.saveBannerCopy.addEventListener("click", copyUnsavedLayout);
    dom.saveBannerDiscard.addEventListener("click", dismissSaveHealth);
    window.addEventListener("beforeunload", (e) => {
      if (state.unsaved.size === 0 && !entered) return;
      // Positions are kept in localStorage too, but leaving should still be a choice.
      e.preventDefault();
      e.returnValue = "";
    });
  }

  /* worker/look */

  function init() {
    try {
      const savedTheme = localStorage.getItem(STORAGE_THEME);
      if (savedTheme === "light" || savedTheme === "dark") {
        state.theme = savedTheme;
      }
      const savedName = localStorage.getItem(STORAGE_AGENT);
      if (savedName) {
        state.agentName = sanitizeAgentName(savedName);
      }
    } catch (_) {
      // ignore storage errors
    }

    applyTheme(state.theme);
    applyCamera();
    bindEvents();
    if (NEW_LOOK) for (const run of LOOKS) guarded(run);
    checkAuthAndBoot();
  }

  init();
})();

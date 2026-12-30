// The PDF window of the new look: the pages as pictures, two short choices and one button. The form, its fields and
// what they send are the page's own.
const el = kit.el;
const QUALITY = {
  original: ["Standard", "Good for most things.", 1, "<rect x='9' y='5' width='22' height='30' rx='3'/><path d='M12 27l6-7 4.500 4.500L25 22l3 3.500'/><circle cx='24.500' cy='13.500' r='2.500'/>"],
  lossless: ["Exact", "Every pixel kept. The file can be much larger.", 1.12, "<rect x='6' y='1.500' width='28' height='37' rx='3.500'/><path d='M13 1.500v37M20 1.500v37M27 1.500v37M6 10.800h28M6 20h28M6 29.200h28' stroke-width='1'/><path d='M13 20h7v9.200h-7zM20 10.800h7V20h-7z' fill='currentColor' stroke='none'/>"],
  share: ["Small file", "Photos are shrunk. Good for sending.", 0.74, "<rect x='13' y='11' width='14' height='19' rx='2.500'/><path d='M15.500 25.500l3.500-4 2.500 2.500 1.500-1.500 2 2'/><path d='M4 4l5 5M9 5v4H5M36 4l-5 5M31 5v4h4M4 37l5-5M9 36v-4H5M36 37l-5-5M31 36v-4h4' stroke-width='1.500'/>"],
};
const card = dom.modalPdf, form = dom.formPdf, scope = dom.inputPdfScope, go = dom.btnPdfSubmit;
card.classList.add("lk-pdf");
card.querySelector(".modal-title").textContent = "Download PDF";
for (const [value, [name]] of Object.entries(QUALITY)) PDF_MODE_LABELS[value] = name;

// The pages: a few pictures on top of each other, as a small pile of paper.
const pile = el("div", { class: "lk-pile", "aria-hidden": "true" }), count = el("p", { class: "lk-pile-count" });
const pages = el("div", { class: "lk-seg", role: "radiogroup", "aria-label": "Pages" });
const quality = form.querySelector(".pdf-mode-list"), about = el("p", { class: "lk-pdf-about", "aria-live": "polite" });
quality.classList.add("lk-seg");
quality.setAttribute("aria-label", "Quality");
quality.classList.add("lk-kinds");
for (const input of quality.querySelectorAll("input")) {
  const [name, , , drawing] = QUALITY[input.value], picture = el("span", { class: "lk-kind", "aria-hidden": "true" });
  picture.innerHTML = `<svg viewBox="0 0 40 40" width="40" height="40" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${drawing}</svg>`;
  input.closest("label").querySelector(".pdf-mode-name").textContent = name;
  input.after(picture);
}
quality.after(about);
form.prepend(pile, count, pages);

const chosen = () => state.cards.filter((c) => c.kind === "artboard" && (scope.value !== "selected" || state.modal?.selectedArtboardIds?.includes(c.id)));
function showPile(moves) {
  const all = chosen(), some = all.slice(0, 5);
  pile.replaceChildren(...some.map((c, i) => {
    const sheet = el("span", { class: "lk-leaf" }, el("img", { src: kit.thumbSrc(c), alt: "", draggable: "false" })), off = i - (some.length - 1) / 2, turn = off * 4;
    sheet.style.left = `calc(50% + ${off * 44}px)`;
    sheet.style.rotate = `${turn}deg`;
    sheet.style.zIndex = String(some.length - i);
    if (moves) kit.move(sheet, [{ opacity: 0, translate: "-50% calc(-50% + 10px)", rotate: "0deg" }, { opacity: 1, translate: "-50% -50%", rotate: `${turn}deg` }], 280, kit.EASE, { delay: i * 25 });
    return sheet;
  }));
  count.textContent = all.length ? `${all.length} ${all.length === 1 ? "page" : "pages"}` : "There are no designs on this board yet";
  pile.hidden = go.disabled = !all.length;
}
function showAbout() {
  const value = form.querySelector('input[name="pdf-compression"]:checked')?.value || "original";
  pile.style.scale = QUALITY[value][2]; // a heavier or a lighter pile of paper
  if (about.textContent === QUALITY[value][1]) return;
  about.textContent = QUALITY[value][1];
  kit.move(about, [{ opacity: 0 }, { opacity: 1 }], 160, "ease-out");
}
function showPages() {
  const choice = !dom.pdfScopeField.classList.contains("is-hidden"), picked = state.modal?.selectedArtboardIds?.length || 0;
  pages.hidden = !choice;
  pages.replaceChildren(...(choice ? [["selected", `${picked} selected`], ["all", "All"]] : []).map(([value, words]) => {
    const input = el("input", { type: "radio", name: "lk-pdf-pages", value });
    input.checked = scope.value === value;
    input.addEventListener("change", () => {
      scope.value = value;
      showPile(true);
    });
    return el("label", { class: "pdf-mode-option" }, input, el("span", { class: "pdf-mode-name" }, words));
  }));
}
quality.addEventListener("change", showAbout);

// The page opens and closes the window and writes on its button; these follow, after the click that did it has chosen the pages.
let shown = false;
new MutationObserver(() => {
  const now = !card.classList.contains("is-hidden");
  if (now === shown) return;
  shown = now;
  if (now) showPages(), showPile(true), showAbout();
  else pile.replaceChildren();
}).observe(card, { attributes: true, attributeFilter: ["class"] });
const WORDS = { "Export PDF": "Download", "Exporting…": "Making the PDF…" };
const sayIt = () => WORDS[go.textContent] && (go.textContent = WORDS[go.textContent]);
new MutationObserver(sayIt).observe(go, { childList: true, characterData: true, subtree: true });
sayIt();
// Done: the message says so, and the window has nothing more to offer.
let asked = null; // the window that asked: it may have been closed, and opened for other pages
form.addEventListener("submit", () => (asked = state.modal), true);
new MutationObserver(() => {
  if (shown && state.modal === asked && !dom.pdfExportStatus.classList.contains("is-hidden")) closeModal();
}).observe(dom.pdfExportStatus, { attributes: true, attributeFilter: ["class"] });

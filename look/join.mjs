// Puts the files of the new look into Napkin's page: the scripts inside app.js, where they can use its functions, the styles after app.css.
import fs from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)), PLACE = "  /* worker/look */\n";
/** In this order; a file that is not there yet is left out. */
export const FILES = ["kit", "marks", "frame", "notes", "edit", "pdf", "boards"];

/** `files`: the texts of the page by name. Throws when a script has a mistake that stops it from being read. */
export function join(files, from = here) {
  const read = (name) => (fs.existsSync(path.join(from, name)) ? fs.readFileSync(path.join(from, name), "utf8") : "");
  const scripts = FILES.map((name) => {
    const text = read(`${name}.js`);
    if (!text) return "";
    try {
      new Script(`(() => {"use strict";\n${text}\n})`, { filename: `look/${name}.js`, lineOffset: -1 });
    } catch (err) {
      throw new Error(`look/${name}.js cannot be read: ${err.stack.split("\n").slice(0, 4).join("\n")}`);
    }
    // `kit` is for all; the names in the others are their own.
    return name === "kit" ? `  // ----- look/kit.js -----\n${text}` : `  // ----- look/${name}.js -----\n  LOOKS.push(() => {\n${text}\n  });\n`;
  }).join("\n");
  if (files["app.js"].split(PLACE).length !== 2) throw new Error("app.js has no place for the new look: is patch 46 there?");
  const js = files["app.js"].split(PLACE).join(scripts);
  new Script(js, { filename: "app.js" });
  return { ...files, "app.js": js, "app.css": `${files["app.css"]}\n${FILES.map((name) => read(`${name}.css`)).join("\n")}` };
}

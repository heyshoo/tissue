// Makes page/ (what build.mjs puts into the Worker) from Napkin's own page and our patches to it. Only needed after a change to a patch
// or to the version of Napkin: page/ is in the repository. Needs engine/upstream, which engine/build.sh gets.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)), web = "pkg/server/web", upstream = process.env.UPSTREAM ?? path.join(here, "upstream");
const copy = path.join(here, "target/page"), patches = path.join(here, "patches"), out = process.env.OUT ?? path.join(here, "../page");
fs.rmSync(copy, { recursive: true, force: true });
// In a folder that looks like Napkin's to `git apply`, which leaves the other files of a patch alone.
fs.cpSync(path.join(upstream, web), path.join(copy, web), { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: copy });
for (const name of fs.readdirSync(patches).filter((n) => n.endsWith(".patch")).sort()) {
  const patch = path.join(patches, name);
  if (fs.readFileSync(patch, "utf8").includes(`+++ b/${web}/`)) execFileSync("git", ["apply", `--include=${web}/*`, patch], { cwd: copy, stdio: "inherit" });
}
fs.mkdirSync(out, { recursive: true });
for (const name of ["index.html", "app.css", "app.js"]) fs.copyFileSync(path.join(copy, web, name), path.join(out, name));
fs.rmSync(copy, { recursive: true });

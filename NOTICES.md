# Notices

This file lists the notices that must travel with the `.wasm` module and with Napkin's web
page. It covers:

- Napkin Canvas, under the MIT License.
- Third-party works in Napkin Canvas, including the web page assets.
- The Blood runtime and standard library compiled into the `.wasm`, version `0.0.19`.
- The four Blood packages that the build fetches: `brotli`, `image`, `walk` and `watch`.
- The eleven fonts in `fonts/`.

## Files to ship with the .wasm and the web page

Keep these files together with the distributed `.wasm` and web page. This follows the
pattern in Napkin's `scripts/build-app.sh`.

- `NOTICES.md` (this file)
- `licences/napkin/LICENSE`
- `licences/napkin/THIRD-PARTY-NOTICES.md`
- `licences/napkin/pkg/breaks/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/css/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/doc/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/dom/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/gfx/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/layout/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/ot/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/pdfw/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/pix/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/ras/LICENSE-THIRD-PARTY`
- `licences/napkin/pkg/render/LICENSE-THIRD-PARTY`
- `licences/blood/LICENSE`
- `licences/blood/THIRD-PARTY-NOTICES.md`
- `licences/blood/UNICODE-LICENSE.txt`
- `licences/npm/mcp-server-LICENSE.txt` (`@modelcontextprotocol/server` and `core`, for `/mcp`)
- `licences/npm/zod-LICENSE.txt`
- `licences/npm/opentelemetry-api-LICENSE.txt`
- `fonts/licences/Arimo-OFL.txt`
- `fonts/licences/Cousine-OFL.txt`
- `fonts/licences/GeistMono-OFL.txt`
- `fonts/licences/Inter-OFL.txt`
- `fonts/licences/Onest-OFL.txt` (the typeface of the page, `look/onest.woff2`)
- `fonts/licences/Tinos-OFL.txt`
- `fonts/README.md` (provenance and hashes for the fonts)

Tissue's own code is under the MIT License in `LICENSE`.

## 1. Napkin Canvas

- **Name:** Napkin Canvas (https://github.com/rassul-red/napkin-canvas, pinned at commit `b873e9d12be2ce3c3767f4c3abbb351099c6d990`)
- **Licence:** MIT License
- **Copyright line:** `Copyright (c) 2026 The napkin-canvas contributors`
- **Where the text is:** `licences/napkin/LICENSE`

```text
MIT License

Copyright (c) 2026 The napkin-canvas contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 2. Third-party works in upstream Napkin Canvas (in the .wasm)

`licences/napkin/THIRD-PARTY-NOTICES.md` summarizes these works. Their full licence texts are in
the named `LICENSE-THIRD-PARTY` files.

| Name | What is in the wasm | Licence | Copyright line(s) | Where the full text is |
|---|---|---|---|---|
| Skia, milestone 157 | Paths, strokes, CPU drawing, profiles, paints, line metrics | BSD 3-Clause | `Copyright (c) 2011 Google Inc. All rights reserved.`; `Copyright 2006 The Android Open Source Project` in `ot` | `licences/napkin/pkg/gfx/LICENSE-THIRD-PARTY`, `licences/napkin/pkg/ras/LICENSE-THIRD-PARTY`, `licences/napkin/pkg/pix/LICENSE-THIRD-PARTY`, `licences/napkin/pkg/pdfw/LICENSE-THIRD-PARTY`, `licences/napkin/pkg/ot/LICENSE-THIRD-PARTY` |
| HarfBuzz 14.5.1 | Shaping, OpenType and AAT tables, colour glyphs | Old MIT | Multiple lines: Google, Ebrahim Byagowi, Facebook, Mozilla Foundation, Codethink, Nokia, Keith Stribley, Martin Hosken and SIL International, Chris Wilson, Behdad Esfahbod, Red Hat, David Turner and Werner Lemberg, Igalia, Matthias Clasen, Khaled Hosny, Adobe, Alexei Podtelezhnikov (full list in the file) | `licences/napkin/pkg/ot/LICENSE-THIRD-PARTY` |
| FreeType 2.13.2 | Light automatic hinter and its tables; PostScript font hints | FreeType License; Adobe notice for PostScript hints | `Portions of this software are copyright (C) 1996-2023 The FreeType Project (www.freetype.org). All rights reserved.`; `Copyright 1996-2002, 2006 by David Turner, Robert Wilhelm, and Werner Lemberg`; `Copyright 2007-2014 Adobe Systems Incorporated.` for the PostScript hints | `licences/napkin/pkg/ras/LICENSE-THIRD-PARTY` |
| ICU 78, with the rules and word lists Chromium builds it with; BudouX model for Japanese phrase weights | Line and word breaking, rules, word lists for Thai, Khmer, Lao and Burmese, Japanese phrase weights | Unicode License v3; ICU License; Lao and Burmese lists have their own BSD-style licences | Unicode v3: `Copyright © 2016-2025 Unicode, Inc.`; ICU: `Copyright (c) 1995-2016 International Business Machines Corporation and others. All rights reserved.`; Lao: `Copyright (C) 2016 and later: Unicode, Inc. and others`, `Copyright (c) 2015 International Business Machines Corporation and others. All Rights Reserved.`, `Copyright (C) 2013 Brian Eugene Wilson, Robert Martin Campbell. All rights reserved.`; Burmese: `Copyright (c) 2014 International Business Machines Corporation and others. All Rights Reserved.`, `Copyright (c) 2013, LeRoy Benjamin Sharon` | `licences/napkin/pkg/breaks/LICENSE-THIRD-PARTY` |
| Unicode Character Database | Character properties in `breaks`, `css`, `fonts`, `model`, `ot` and `txt` | Unicode License v3 | `Copyright © 2016-2025 Unicode, Inc.` in `breaks`; `Copyright (c) 1991-2025 Unicode, Inc.` in `ot` | `licences/napkin/pkg/breaks/LICENSE-THIRD-PARTY`, `licences/napkin/pkg/ot/LICENSE-THIRD-PARTY` |
| libjpeg-turbo | Handling of damaged JPEG files, arithmetic decoding, JPEG writer | BSD 3-Clause; IJG notice | `Copyright (C)2009-2023 D. R. Commander. All Rights Reserved.`; `Copyright (C)2015 Viktor Szathmáry. All Rights Reserved.`; `This software is based in part on the work of the Independent JPEG Group.` | `licences/napkin/pkg/pix/LICENSE-THIRD-PARTY` |
| skcms (part of Skia) | Profile reading and curve application | BSD 3-Clause | `Copyright (c) 2018 Google Inc. All rights reserved.` | `licences/napkin/pkg/pix/LICENSE-THIRD-PARTY` |
| fdeflate 0.3.7 | Fixed code lengths of the PNG writer | MIT (upstream also offers Apache 2.0; used here under MIT) | No copyright line is stated in the supplied text | `licences/napkin/pkg/render/LICENSE-THIRD-PARTY` |
| WHATWG HTML and Encoding standards | Named characters and tables of old character sets | BSD 3-Clause | `Copyright © WHATWG (Apple, Google, Mozilla, Microsoft).` | `licences/napkin/pkg/dom/LICENSE-THIRD-PARTY`, `licences/napkin/pkg/doc/LICENSE-THIRD-PARTY` |
| MathML Core (W3C) | Dictionary of operators | W3C Software and Document License | `Copyright © 2026 World Wide Web Consortium.` | `licences/napkin/pkg/layout/LICENSE-THIRD-PARTY` |

For MathML Core, the W3C licence requires a notice of derivation. Use this statement:

> This software or document includes material copied from or derived from MathML Core,
> https://w3c.github.io/mathml-core/. Copyright © 2026 World Wide Web Consortium.
> https://www.w3.org/copyright/software-license-2023/

## 3. Web page assets

The web page in `page/` is Napkin's own (`pkg/server/web/index.html`, `app.css` and `app.js`) with the web patches in
`engine/patches/`. `build.mjs` adds our own look from `look/` to it, and a comment in all three files that points to `/licenses`,
where the Worker serves all texts listed above. The `.wasm` is Napkin with the changes in `engine/patches/` and `engine/wasm/`.

- **Scripts:** Napkin's `app.js` and our `look/*.js`. No external script, framework or CDN link was found.
- **Styles:** Napkin's `app.css` and our `look/*.css`.
- **Icons:** 18 inline `<svg>` elements in `index.html`, plus one inline `data:image/svg+xml` favicon. No icon file or icon library link was found.
- **Fonts:** the web page uses Onest (`look/onest.woff2`), under the SIL Open Font License 1.1: `fonts/licences/Onest-OFL.txt`. The eleven fonts in `fonts/` are built-in board files under `/fonts/`, for the drawing engine.

No copyright or third-party licence notice is present in these web page files. We could
not establish that any icon is copied from a third-party library. Treat the page, its
scripts and its inline icons as Napkin Canvas MIT work. If a third-party source is later
identified, add its notice here.

## 4. Blood runtime and standard library (version 0.0.19)

- **Name:** Blood runtime and standard library, version `0.0.19`
- **Source:** `https://github.com/anomalyco/blood`, tag `v0.0.19`, commit `2d107f137191b2c89b36998034017627a48fbf34`
- **Licence:** MIT License
- **Copyright line:** `Copyright (c) 2026 Anomaly`
- **Where the text is:** `licences/blood/LICENSE` (verified identical to `LICENSE` at the pinned Blood commit)
- **Blood's own third-party notices:** `licences/blood/THIRD-PARTY-NOTICES.md` (verified identical to the file at the pinned Blood commit) and `licences/blood/UNICODE-LICENSE.txt`

```text
MIT License

Copyright (c) 2026 Anomaly

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Blood's notices name these components in its runtime, standard library or fetched
packages:

| Name | Licence | Copyright line | Where the text is |
|---|---|---|---|
| Unicode character data and property tables (`std/unicode.blood`, `pkg/regex/`) | Unicode License v3 | `Copyright © 1991-2026 Unicode, Inc.` | `licences/blood/UNICODE-LICENSE.txt`, `licences/blood/THIRD-PARTY-NOTICES.md` |
| musl (wasm `fma` and remainder algorithms) | MIT | `Copyright © 2005-2020 Rich Felker, et al.` | `licences/blood/THIRD-PARTY-NOTICES.md` |
| FDLIBM (`erf`, `erfc`, `expm1`, `log2`, `log10` coefficients) | `LicenseRef-FDLIBM` (Sun permissive notice) | `Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.` | `licences/blood/THIRD-PARTY-NOTICES.md` |
| Brotli RFC 7932 static dictionary (in the `brotli` package) | MIT | `Copyright (c) 2009, 2010, 2013-2016 by the Brotli Authors` (also shown as `Copyright (c) the Brotli Authors`) | `licences/blood/THIRD-PARTY-NOTICES.md`, `licences/napkin/pkg/ot/LICENSE-THIRD-PARTY` |
| image-rs 0.24.8 portions (in the `image` package) | MIT or Apache License 2.0 | `Copyright (c) PistonDevelopers and image-rs contributors` | `licences/blood/THIRD-PARTY-NOTICES.md` |
| Żmij (`std/text/f32.blood`, `std/text/f64.blood`) | MIT | `Copyright (c) 2025 Victor Zverovich` | `licences/blood/THIRD-PARTY-NOTICES.md` |
| Dragonbox (`std/text/f32.blood`, `std/text/f64.blood`) | Apache License 2.0 with LLVM Exceptions or Boost Software License 1.0; Blood uses Apache 2.0 with LLVM Exceptions | `Copyright 2020-2025 Junekey Jeon` | `licences/blood/THIRD-PARTY-NOTICES.md` |
| Zstandard (`std/compress/deflate/encode/dp.blood`, `dispatch.blood`) | BSD License (Zstandard) | `Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.` | `licences/blood/THIRD-PARTY-NOTICES.md` |
| libdeflate (`std/compress/deflate/encode/mid.blood`) | MIT | `Copyright 2016 Eric Biggers`; `Copyright 2024 Google LLC` | `licences/blood/THIRD-PARTY-NOTICES.md` |

`licences/blood/THIRD-PARTY-NOTICES.md` also lists notcurses, Project Wycheproof, Ghostty,
tree-sitter-javascript, jsdiff, OpenCode, OpenTUI, 1BRC, Zoekt and wayland-protocols.
These name compiler, terminal, UI, test-vector or benchmark files outside the packages
this build fetches. We did not establish which of those files, or which standard-library
modules, survive into the final optimized `.wasm`. Ship Blood's complete
`licences/blood/THIRD-PARTY-NOTICES.md` and `licences/blood/UNICODE-LICENSE.txt` to cover the whole
runtime and standard library.

## 5. The four fetched Blood packages

Napkin's `package.lock` locks these four packages from `https://github.com/anomalyco/blood.git`
at commit `2d107f137191b2c89b36998034017627a48fbf34` (tag `v0.0.19`). Each package lists
version `0.1.0` in the lock file. None has a separate licence file in that repository; each
is covered by Blood's MIT License above.

| Package | Locked path | Licence | Copyright line | Where the text is |
|---|---|---|---|---|
| `brotli` | `pkg/brotli` | MIT (Blood); Brotli static dictionary also MIT | `Copyright (c) 2026 Anomaly`; Brotli dictionary: `Copyright (c) the Brotli Authors` (`Copyright (c) 2009, 2010, 2013-2016 by the Brotli Authors` in `licences/napkin/pkg/ot/LICENSE-THIRD-PARTY`) | `licences/blood/LICENSE`, `licences/blood/THIRD-PARTY-NOTICES.md`, `licences/napkin/pkg/ot/LICENSE-THIRD-PARTY` |
| `image` | `pkg/image` | MIT (Blood); image-rs portions MIT or Apache License 2.0 | `Copyright (c) 2026 Anomaly`; image-rs: `Copyright (c) PistonDevelopers and image-rs contributors` | `licences/blood/LICENSE`, `licences/blood/THIRD-PARTY-NOTICES.md` |
| `walk` | `pkg/walk` | MIT (Blood) | `Copyright (c) 2026 Anomaly` | `licences/blood/LICENSE` |
| `watch` | `pkg/watch` | MIT (Blood) | `Copyright (c) 2026 Anomaly` | `licences/blood/LICENSE` |

No extra third-party notice was found for `walk` or `watch`.

## 6. Fonts

All eleven fonts are under the SIL Open Font License 1.1. No licence file declares a
Reserved Font Name. No font file was changed or renamed internally; five variable font
files have new local file names with the axis brackets removed. See `fonts/README.md` for
hashes, versions, source URLs and verification.

| Family | Files | Licence | Copyright line in the licence file | Where the text is |
|---|---|---|---|---|
| Arimo | `Arimo-Variable.ttf`, `Arimo-Italic-Variable.ttf` | SIL OFL 1.1 | `Copyright 2026 The Arimo Project Authors (https://github.com/googlefonts/arimo)` | `fonts/licences/Arimo-OFL.txt` |
| Cousine | `Cousine-Regular.ttf`, `Cousine-Bold.ttf` | SIL OFL 1.1 | `Copyright 2026 The Cousine Project Authors (https://github.com/googlefonts/cousine)` | `fonts/licences/Cousine-OFL.txt` |
| Geist Mono | `GeistMono-Variable.ttf` | SIL OFL 1.1 | `Copyright 2024 The Geist Project Authors (https://github.com/vercel/geist-font.git)` | `fonts/licences/GeistMono-OFL.txt` |
| Inter | `Inter-Variable.ttf`, `Inter-Italic-Variable.ttf` | SIL OFL 1.1 | `Copyright 2020 The Inter Project Authors (https://github.com/rsms/inter)` | `fonts/licences/Inter-OFL.txt` |
| Tinos | `Tinos-Regular.ttf`, `Tinos-Italic.ttf`, `Tinos-Bold.ttf`, `Tinos-BoldItalic.ttf` | SIL OFL 1.1 | `Copyright 2026 The Tinos Project Authors (https://github.com/googlefonts/tinos)` | `fonts/licences/Tinos-OFL.txt` |

The Arimo and Inter font `name` tables show older copyright years (`2020` and `2016`)
than their OFL files. The OFL files carry the copyright lines shown above.

## 7. Items that could not be established

- The exact subset of Blood compiler-runtime helpers and standard-library modules in the
  final optimized `.wasm` was not established. Ship Blood's complete
  `licences/blood/THIRD-PARTY-NOTICES.md` and `licences/blood/UNICODE-LICENSE.txt`.
- The origin of the inline SVG icons and inline favicon in `index.html` is not documented.
  No third-party notice names them; treat them as Napkin Canvas MIT work.
- `licences/napkin/pkg/render/LICENSE-THIRD-PARTY` states no copyright line for fdeflate.
- `google/fonts` at commit `d50d12f162efc7bde4ce60f64b03949c56c9f317` has no
  `ofl/tinos/OFL.txt`. The Tinos licence was verified from
  `googlefonts/tinos` commit `3b4482a99b80ea5fc75f187b1be3120a3f5905b3`.

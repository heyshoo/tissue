import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// REAL=1 runs test/real.spec.ts, test/pictures.spec.ts, test/images.spec.ts, test/tiles.spec.ts, test/heavy.spec.ts, test/rows.spec.ts and test/edit-picture.spec.ts on the real wasm in gen/; without it
// everything else runs on test/stand-in.ts. IMAGES=yes sets the switch for all of them, and lets every image leave SQLite as soon as it can (test/setup.ts).
const real = process.env.REAL === "1";
const standIn = path.resolve("test/stand-in.ts");

export default defineConfig({
  plugins: [
    {
      name: "stand-in",
      enforce: "pre",
      resolveId: (id, from) => (!real && id === "./module" && from?.includes("/src/") ? standIn : undefined),
    },
    cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings: { TISSUE_TOKEN: "test-token-that-is-a-secret", IMAGES_LEAVE_SQLITE: process.env.IMAGES ?? "no", ROWS: process.env.ROWS ?? "" } } }),
  ],
  test: {
    // Vitest keeps which file an import led to, so the two may not share it.
    fsModuleCachePath: real ? "node_modules/.vitest-cache-real" : undefined,
    include: [real ? "test/{real,pictures,tiles,images,rows,heavy,edit-picture}.spec.ts" : "test/!(real|pictures|tiles|images|rows|heavy|edit-picture).spec.ts"],
    setupFiles: ["test/setup.ts"],
    // Only for what hangs: on a machine with other work a test may take ten times as long.
    testTimeout: real ? 900_000 : 180_000,
    hookTimeout: 180_000,
    expect: { poll: { timeout: 30_000 } },
  },
});

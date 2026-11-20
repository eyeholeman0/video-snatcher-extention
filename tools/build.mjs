/**
 * Build script: bundles each entry point with esbuild into dist/,
 * then copies static assets (manifest, HTML, icons, WASM engine files).
 */
import { build, context } from "esbuild";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");
const watch = process.argv.includes("--watch");

/** @type {import("esbuild").BuildOptions} */
const common = {
  bundle: true,
  format: "esm",
  target: "chrome120",
  sourcemap: true,
  logLevel: "info",
  outdir: dist,
  entryPoints: {
    background: "src/background/index.ts",
    "offscreen/offscreen": "src/offscreen/index.ts",
    "popup/popup": "src/ui/popup/popup.ts",
    "engine/worker": "src/engine/worker.ts",
    "content/page-fetch": "src/content/page-fetch.ts",
  },
};

async function copyStatic() {
  await mkdir(dist, { recursive: true });
  await cp(join(root, "manifest.json"), join(dist, "manifest.json"));
  await cp(join(root, "src/offscreen/index.html"), join(dist, "offscreen/offscreen.html"));
  await cp(join(root, "src/ui/popup/popup.html"), join(dist, "popup/popup.html"));
  await cp(join(root, "src/ui/popup/popup.css"), join(dist, "popup/popup.css"));
  await cp(join(root, "icons"), join(dist, "icons"), { recursive: true });
  // Optional vendored engine: versioned libav.js build files are copied to
  // stable names (remux.ts loads vendor/libav-remux.wasm.{mjs,wasm}).
  try {
    const vendorSrc = join(root, "vendor");
    const vendorOut = join(dist, "vendor");
    await mkdir(vendorOut, { recursive: true });
    for (const file of await readdir(vendorSrc)) {
      if (file.includes("-remux.wasm.mjs")) {
        await cp(join(vendorSrc, file), join(vendorOut, "libav-remux.wasm.mjs"));
      } else if (file.includes("-remux.wasm.wasm")) {
        await cp(join(vendorSrc, file), join(vendorOut, "libav-remux.wasm.wasm"));
      }
    }
  } catch {
    /* vendor dir is optional — passthrough mode */
  }
}

if (watch) {
  await copyStatic();
  const ctx = await context(common);
  await ctx.watch();
  console.log("watching…");
} else {
  await rm(dist, { recursive: true, force: true });
  await build(common);
  await copyStatic();
}

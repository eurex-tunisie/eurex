// esbuild bundler for the Excel add-in.
// Emits a flat dist/ that serve.mjs exposes over HTTPS on localhost:
//   dist/taskpane.html + taskpane.js + taskpane.css + assets/*
import { build, context } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");
const watch = process.argv.includes("--watch");

/** @type {import("esbuild").BuildOptions} */
const options = {
  entryPoints: { taskpane: join(root, "src/taskpane/taskpane.ts") },
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  outdir: dist,
  entryNames: "[name]",
  sourcemap: true,
  logLevel: "info",
};

function copyStatic() {
  mkdirSync(dist, { recursive: true });
  for (const file of ["taskpane.html", "taskpane.css"]) {
    cpSync(join(root, "src/taskpane", file), join(dist, file));
  }
  cpSync(join(root, "assets"), join(dist, "assets"), { recursive: true });
}

if (watch) {
  rmSync(dist, { recursive: true, force: true });
  copyStatic();
  const ctx = await context(options);
  await ctx.watch();
  console.log("[build] watching for changes...");
} else {
  rmSync(dist, { recursive: true, force: true });
  await build(options);
  copyStatic();
  console.log(`[build] OK -> ${dist}`);
}

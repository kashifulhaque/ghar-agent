// Builds the heavy, lazily loaded libraries (Shiki, KaTeX, Mermaid, xterm, noVNC) into web/public/vendor/.
//
//   bun web/vendor/build.ts
//
// Why: Bun.serve's HTML-import bundler puts dynamic imports into the main bundle, which would
// make the first load megabytes. These files are loaded at runtime by URL (see lib/vendor.ts),
// so the bundler never sees them. Output is served as static files from /vendor/.
import { rm } from "node:fs/promises";
import { join } from "node:path";

const out = join(import.meta.dir, "..", "public", "vendor");
await rm(out, { recursive: true, force: true });
const res = await Bun.build({
  entrypoints: ["shiki.ts", "katex.ts", "mermaid.ts", "xterm.ts", "novnc.ts"].map((f) => join(import.meta.dir, f)),
  outdir: out,
  target: "browser",
  splitting: true,
  minify: true,
  naming: { entry: "[name].js", chunk: "[name]-[hash].js", asset: "[name]-[hash].[ext]" },
});
if (!res.success) {
  for (const l of res.logs) console.error(l);
  process.exit(1);
}
// xterm needs its stylesheet. The page loads it by URL, next to the script.
await Bun.write(join(out, "xterm.css"), Bun.file(join(import.meta.dir, "..", "..", "node_modules", "@xterm", "xterm", "css", "xterm.css")));
let bytes = 0;
for (const o of res.outputs) bytes += o.size;
console.log(`Built ${res.outputs.length} files, ${(bytes / 1024 / 1024).toFixed(1)} MB, into ${out}`);

/**
 * Copy pdf.js's runtime files from the installed `pdfjs-dist` into
 * `public/pdfjs-<version>/` and list them in `src/lib/pdfjs-assets.json`.
 * Run after every `pdfjs-dist` upgrade: `npm run vendor:pdfjs`.
 *
 *  - pdf.worker.min.mjs  the legacy worker
 *  - wasm/   image decoders (JBIG2 + fax scans, JPEG 2000, ICC colors)
 *  - cmaps/  character maps for PDFs using predefined CJK encodings
 *
 * The version is part of the path because pdf.js rejects a worker of any
 * other version: an offline-mode cache holding an older deploy must never
 * pair its pdf.js with a newer worker.
 *
 * The folder of the version before is kept for one more upgrade: a tab opened
 * before the deploy still loads character maps and decoders from it, and pdf.js
 * would leave out text and scans without them.
 */
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE = join(ROOT, "node_modules", "pdfjs-dist");
const PUBLIC = join(ROOT, "public");

const { version } = JSON.parse(
  await readFile(join(PACKAGE, "package.json"), "utf8")
);
const dir = `pdfjs-${version}`;

const LIST = join(ROOT, "src", "lib", "pdfjs-assets.json");
const listed = JSON.parse(await readFile(LIST, "utf8"));
// Running it twice for one version must not lose the one before.
const previous = listed.version === version ? listed.previous : listed.version;

for (const name of await readdir(PUBLIC)) {
  if (name.startsWith("pdfjs-") && name !== `pdfjs-${previous}`) {
    await rm(join(PUBLIC, name), { recursive: true });
  }
}
await mkdir(join(PUBLIC, dir, "wasm"), { recursive: true });

await cp(
  join(PACKAGE, "legacy", "build", "pdf.worker.min.mjs"),
  join(PUBLIC, dir, "pdf.worker.min.mjs")
);
await cp(join(PACKAGE, "cmaps"), join(PUBLIC, dir, "cmaps"), { recursive: true });
// The other wasm module (quickjs) runs scripts embedded in PDFs. This app
// never does that, so it isn't shipped.
for (const name of await readdir(join(PACKAGE, "wasm"))) {
  if (/^(jbig2|openjpeg|qcms_bg)\.wasm$/.test(name) || /^LICENSE_(?!.*QUICKJS)/.test(name)) {
    await cp(join(PACKAGE, "wasm", name), join(PUBLIC, dir, "wasm", name));
  }
}

const files = [];
for (const sub of ["", "wasm", "cmaps"]) {
  for (const entry of await readdir(join(PUBLIC, dir, sub), { withFileTypes: true })) {
    if (entry.isFile() && !entry.name.startsWith("LICENSE")) {
      files.push(["", dir, sub, entry.name].filter((s, i) => i === 0 || s).join("/"));
    }
  }
}
await writeFile(
  LIST,
  JSON.stringify({ version, previous, files: files.sort() }, null, 2) + "\n"
);
console.log(`vendored pdf.js ${version}: ${files.length} files`);

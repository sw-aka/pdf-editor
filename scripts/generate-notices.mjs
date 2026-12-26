/**
 * Write the licence files the site serves (`npm run notices`; rerun after
 * dependency changes):
 *
 *  - public/license.txt              copy of LICENSE
 *  - public/third-party-notices.txt  licence text of every runtime package,
 *    the bundled fonts, code included inside other packages, and pdf.js's
 *    vendored decoders and character maps
 *
 * Walks `package-lock.json` from `dependencies`. Optional packages are
 * skipped: they are platform binaries for the build machine, never served.
 */
import { copyFile, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { packages } = JSON.parse(
  await readFile(join(ROOT, "package-lock.json"), "utf8")
);

/** Build-time only (CSS and browser-support tooling pulled in by Next.js). */
const NOT_SERVED = new Set([
  "baseline-browser-mapping", "caniuse-lite", "nanoid", "picocolors",
  "postcss", "source-map-js",
]);

/** Licence texts for packages that are published without one. */
const MISSING_TEXT = {
  "client-only": "licenses/client-only-MIT.txt",
  // Same author and licence as mammoth.
  "dingbat-to-unicode": "licenses/dingbat-to-unicode-BSD-2-Clause.txt",
  isarray: "licenses/isarray-MIT.txt",
};

/** Node's lookup: nearest `node_modules` first, then each parent. */
function resolve(from, name) {
  for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf("/node_modules/")))) {
    const key = `${base ? `${base}/` : ""}node_modules/${name}`;
    if (packages[key]) return key;
    if (!base) return null;
    if (!base.includes("/node_modules/")) base = "";
  }
}

const found = new Set();
const queue = [["", packages[""].dependencies]];
while (queue.length) {
  const [from, deps] = queue.pop();
  for (const name of Object.keys(deps ?? {})) {
    if (NOT_SERVED.has(name)) continue;
    const key = resolve(from, name);
    if (!key || found.has(key) || packages[key].optional) continue;
    found.add(key);
    queue.push([key, packages[key].dependencies]);
  }
}

const clean = (text) => text.replace(/\r\n?/g, "\n").trim();
const sections = [];
for (const key of [...found].sort()) {
  const dir = join(ROOT, key);
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const file = (await readdir(dir)).find((f) => /^(licen[sc]e|copying)/i.test(f));
  const path = file ? join(key, file) : MISSING_TEXT[pkg.name];
  if (!path) throw new Error(`${pkg.name} has no licence text; add it to MISSING_TEXT`);
  const text = clean(await readFile(join(ROOT, path), "utf8"));
  sections.push([`${pkg.name} ${pkg.version} (${packages[key].license})`, text]);
}

const vendored = `pdfjs-${JSON.parse(await readFile(join(ROOT, "src/lib/pdfjs-assets.json"), "utf8")).version}`;
for (const [title, path] of [
  ["Geist and Geist Mono fonts (OFL-1.1)", "licenses/geist-font-OFL.txt"],
  ["Arimo font (OFL-1.1)", "licenses/arimo-font-OFL.txt"],
  ["core-js, included in pdf.js and Next.js (MIT)", "licenses/core-js-MIT.txt"],
  ["Tailwind CSS base styles (MIT)", "node_modules/tailwindcss/LICENSE"],
  ["pdf.js character maps", `public/${vendored}/cmaps/LICENSE`],
  ...(await readdir(join(ROOT, "public", vendored, "wasm")))
    .filter((f) => f.startsWith("LICENSE"))
    .map((f) => [`pdf.js image decoders: ${f.slice(8)}`, `public/${vendored}/wasm/${f}`]),
]) {
  sections.push([title, clean(await readFile(join(ROOT, path), "utf8"))]);
}

const rule = "=".repeat(78);
await writeFile(
  join(ROOT, "public", "third-party-notices.txt"),
  `PDF Page Editor includes the following third-party software.\n\n` +
    sections.map(([title, text]) => `${rule}\n${title}\n${rule}\n\n${text}\n`).join("\n")
);
await copyFile(join(ROOT, "LICENSE"), join(ROOT, "public", "license.txt"));
console.log(`wrote notices for ${sections.length} components`);

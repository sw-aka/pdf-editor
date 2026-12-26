/**
 * What the user changed, for the case that a phone closes the tab in the
 * background: page order, rotations, margins, edits, options, and which files
 * the pages came from. Never the files themselves, previews or a password.
 *
 * It lies in the `sessionStorage` of the tab, so closing the tab forgets it,
 * and the editor deletes it much earlier (see "Remembering the changes" in
 * `PdfEditor.tsx`). After a drop the user picks the same files again and the
 * changes are applied to them.
 */

import type { PageItem } from "@/components/SortablePage";
import type { PageAnnotation, Rotation90 } from "./annotations";
import type { PdfMetadata } from "./build-pdf";
import { PAGE_SIZE_IDS, type FileOrigin, type PageSizeId, type Source } from "./document";

const PREFIX = "pdf-editor.changes.";
/** A change that old lists don't fit gets a new key. */
const KEY = `${PREFIX}v1`;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type ListedPage = {
  /** Index in `files` and page in that file. Both missing: a blank page. */
  file?: number;
  n?: number;
  /** Size of the content, also used to recognise files. */
  w: number;
  h: number;
  rotation: Rotation90;
  orientation: "portrait" | "landscape";
  margin: number;
  edits: PageAnnotation[];
};

export type ListedOptions = {
  pageSizeId: PageSizeId;
  metadata: PdfMetadata;
  fileName: string;
  addPageNumbers: boolean;
  removeHidden: boolean;
};

export type ChangeList = {
  v: 1;
  savedAt: number;
  files: FileOrigin[];
  pages: ListedPage[];
  /** `hadPassword` only says that there was one. */
  options: ListedOptions & { hadPassword: boolean };
};

const isHex = (c: unknown): c is string => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c);

/** 0.002 mm on A4, and less than half of the digits. */
const round = (n: number) => Math.round(n * 1e5) / 1e5;

function rounded(edit: PageAnnotation): PageAnnotation {
  if (edit.kind === "ink") {
    return { ...edit, points: edit.points.map((p) => ({ x: round(p.x), y: round(p.y) })) };
  }
  const place = { x: round(edit.x), y: round(edit.y) };
  if (edit.kind === "text") return { ...edit, ...place };
  return { ...edit, ...place, w: round(edit.w), h: round(edit.h) };
}

/** A page's number in its file; the pages of a Word file are sources of their own. */
export const pageInFile = (page: PageItem, source: Source): number =>
  source.kind === "image" ? (source.origin?.part ?? 0) : page.sourcePageIndex;

export function buildChangeList(
  pages: PageItem[],
  sources: Source[],
  settings: ListedOptions & { password: string },
  now = Date.now()
): ChangeList {
  const files: FileOrigin[] = [];
  const byId = new Map(sources.map((s) => [s.id, s]));
  const listed = pages.flatMap((page): ListedPage[] => {
    const source = byId.get(page.sourceId);
    if (!source) return [];
    const shared = {
      w: page.width,
      h: page.height,
      rotation: page.rotation,
      orientation: page.orientation,
      margin: page.margin,
      edits: page.annotations.map(rounded),
    };
    const file = source.kind === "blank" ? undefined : source.origin?.file;
    if (!file) return [shared];
    let index = files.indexOf(file);
    if (index === -1) index = files.push(file) - 1;
    return [{ file: index, n: pageInFile(page, source), ...shared }];
  });
  // Field by field, so that nothing gets in unnoticed.
  const { pageSizeId, metadata, fileName, addPageNumbers, removeHidden, password } = settings;
  return {
    v: 1,
    savedAt: now,
    files,
    pages: listed,
    options: { pageSizeId, metadata, fileName, addPageNumbers, removeHidden, hadPassword: !!password },
  };
}

// ---------------------------------------------------------------------------
// Reading. The text is untrusted, like every stored value.
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isNumber = (v: unknown, min = -1e6, max = 1e6): v is number =>
  typeof v === "number" && v >= min && v <= max; // false for NaN
const isIndex = (v: unknown, length: number): v is number =>
  Number.isInteger(v) && isNumber(v, 0, length - 1);
const isText = (v: unknown): v is string => typeof v === "string";
const isRotation = (v: unknown): v is Rotation90 => [0, 90, 180, 270].includes(v as number);

function isEdit(v: unknown): v is PageAnnotation {
  if (!isObject(v) || !isText(v.id)) return false;
  if (v.kind === "whiteout") {
    const isPlaced = [v.x, v.y, v.w, v.h].every((n) => isNumber(n));
    return isPlaced && (v.color === undefined || isHex(v.color));
  }
  if (!isHex(v.color)) return false;
  if (v.kind === "text") {
    const isPlaced = isNumber(v.x) && isNumber(v.y) && isNumber(v.size, 0, 10);
    return isPlaced && isText(v.text) && isRotation(v.angle);
  }
  if (v.kind !== "ink" || !Array.isArray(v.points) || !isNumber(v.width, 0, 10)) return false;
  const { points, starts } = v;
  if (!points.every((p) => isObject(p) && isNumber(p.x) && isNumber(p.y))) return false;
  if (starts === undefined) return true;
  return Array.isArray(starts) && starts.every((i) => isIndex(i, points.length));
}

function isFile(v: unknown): v is FileOrigin {
  return (
    isObject(v) && isText(v.name) && isText(v.print) &&
    ["pdf", "image", "docx", "text"].includes(v.kind as string) &&
    isNumber(v.size, 0, Number.MAX_SAFE_INTEGER) && isNumber(v.pageCount, 1)
  );
}

function isPage(v: unknown, files: unknown[]): v is ListedPage {
  if (!isObject(v) || !isRotation(v.rotation) || !Array.isArray(v.edits)) return false;
  const isBlank = v.file === undefined && v.n === undefined;
  return (
    (isBlank || (isIndex(v.file, files.length) && isIndex(v.n, 1e6))) &&
    isNumber(v.w, 1) && isNumber(v.h, 1) && isNumber(v.margin, 0, 1000) &&
    (v.orientation === "portrait" || v.orientation === "landscape") &&
    v.edits.every(isEdit)
  );
}

function isOptions(v: unknown): v is ChangeList["options"] {
  if (!isObject(v) || !isObject(v.metadata) || !isText(v.fileName)) return false;
  const { title, author, subject } = v.metadata;
  return (
    PAGE_SIZE_IDS.includes(v.pageSizeId as PageSizeId) &&
    [title, author, subject].every(isText) &&
    [v.addPageNumbers, v.removeHidden, v.hadPassword].every((b) => typeof b === "boolean")
  );
}

export const isTooOld = (list: ChangeList, now = Date.now()) =>
  now - list.savedAt > MAX_AGE_MS || list.savedAt > now + MAX_AGE_MS;

/** Null if it is damaged, foreign or too old. */
export function parseChangeList(text: string, now: number): ChangeList | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(v) || v.v !== 1 || !isNumber(v.savedAt, 0, Number.MAX_SAFE_INTEGER)) return null;
  const { files, pages } = v;
  if (!Array.isArray(files) || !files.every(isFile) || !Array.isArray(pages)) return null;
  if (pages.length === 0 || !pages.every((p) => isPage(p, files)) || !isOptions(v.options)) return null;
  const list = v as ChangeList;
  return isTooOld(list, now) ? null : list;
}

// ---------------------------------------------------------------------------
// Storage. Browsers can refuse it, and then nothing is offered.
// ---------------------------------------------------------------------------

export function forgetChanges() {
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(PREFIX)) sessionStorage.removeItem(key);
    }
  } catch {}
}

export function storeChanges(list: ChangeList) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    forgetChanges(); // too large: better none than an outdated one
  }
}

/** The list of this tab. Deletes everything that can't be used. */
export function storedChanges(now = Date.now()): ChangeList | null {
  try {
    const text = sessionStorage.getItem(KEY);
    const list = text === null ? null : parseChangeList(text, now);
    if (!list) forgetChanges();
    return list;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Recognising the files
// ---------------------------------------------------------------------------

const PART = 64 * 1024;
const PARTS = 129;
/** Larger files are not read again as a whole, phones have little memory. */
const MAX_WHOLE = 32 * 1024 * 1024;

/**
 * SHA-256 of the size and the content, shortened. Of large files only parts are
 * read, spread evenly from the start to the end. "" where that isn't possible.
 */
export async function fingerprint(file: Blob): Promise<string> {
  try {
    const step = (file.size - PART) / (PARTS - 1);
    const parts =
      file.size <= MAX_WHOLE
        ? [file]
        : Array.from({ length: PARTS }, (_, i) => {
            const start = Math.floor(i * step);
            return file.slice(start, start + PART);
          });
    const bytes = await new Blob([`${file.size} `, ...parts]).arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(hash.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return "";
  }
}

export type PickedFile = { origin: FileOrigin; sizes: { n: number; w: number; h: number }[] };

export const isSameContent = (a: FileOrigin, b: FileOrigin): boolean =>
  !!a.print && a.print === b.print && a.size === b.size;

/**
 * For each file of `list` the index in `picked`, or -1 if it is missing. Names
 * and content can both have changed: Safari converts a photo every time it is
 * picked, so the last photo left is recognised by its size. Only photos: many
 * other documents are one page of A4.
 */
export function matchFiles(list: Pick<ChangeList, "files" | "pages">, picked: PickedFile[]): number[] {
  const { files, pages } = list;
  // The same file may have been added twice.
  const matches = files.map((f) => picked.findIndex(({ origin }) => isSameContent(f, origin)));

  files.forEach((f, i) => {
    if (matches[i] !== -1) return;
    const isAlike = ({ origin }: PickedFile) =>
      origin.name === f.name && origin.pageCount === f.pageCount && origin.kind === f.kind;
    matches[i] = picked.findIndex((p, k) => isAlike(p) && !matches.includes(k));
  });

  const missing = matches.flatMap((k, i) => (k === -1 ? [i] : []));
  const left = picked.flatMap((_, k) => (matches.includes(k) ? [] : [k]));
  if (missing.length !== 1 || left.length !== 1) return matches;
  const [i] = missing;
  const { origin, sizes } = picked[left[0]];
  const hasSameSize = pages
    .filter((p) => p.file === i)
    .every((p) => sizes.some((s) => s.n === p.n && Math.abs(s.w - p.w) < 1 && Math.abs(s.h - p.h) < 1));
  const arePhotos = files[i].kind === "image" && origin.kind === "image";
  if (arePhotos && hasSameSize) matches[i] = left[0];
  return matches;
}

/**
 * Splitting the document into several files: which pages go into which file,
 * and what the files are called. Pure, no DOM. The files themselves are made in
 * `build-split.ts`.
 *
 * Page numbers are places in the grid, counted from 1. No page is ever in two
 * files, so file names made of page numbers can't clash.
 */

import { safeFileName } from "./file-name";

/** Consecutive pages that become one file. Both ends are included. */
export type PageRange = { first: number; last: number };

/** What to do, or why the input can't be used. */
export type SplitPlan =
  | { parts: PageRange[]; error?: undefined }
  | { parts?: undefined; error: string };

/**
 * Windows can't unpack paths longer than 260 characters. The name appears twice
 * in them, as the folder and as the file.
 */
const MAX_NAME_BYTES = 100;

/** Hyphens that phones, word processors and keyboards put between numbers. */
const DASHES = /[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g;

/** "4" or "4-6". */
export function formatRange({ first, last }: PageRange): string {
  return first === last ? `${first}` : `${first}-${last}`;
}

/** Files of `size` pages each. The last one may be shorter. */
export function splitEvery(size: number, pageCount: number): PageRange[] {
  const parts: PageRange[] = [];
  for (let first = 1; first <= pageCount; first += size) {
    parts.push({ first, last: Math.min(first + size - 1, pageCount) });
  }
  return parts;
}

/** Read the number of pages per file as typed by the user. */
export function parseSplitSize(text: string, pageCount: number): SplitPlan {
  const size = /^\d+$/.test(text.trim()) ? Number(text) : 0;
  if (size < 1 || size >= pageCount) {
    return {
      error:
        pageCount === 2
          ? "Enter 1. The document has 2 pages."
          : `Enter a whole number from 1 to ${pageCount - 1}.`,
    };
  }
  return { parts: splitEvery(size, pageCount) };
}

/**
 * Read page ranges as typed by the user, for example "1-3, 8, 4-6". Each one
 * becomes a file, in the order given. Pages may be left out (`missingPages`
 * finds them) but not be listed twice: more often a typing mistake than a wish.
 */
export function parsePageRanges(text: string, pageCount: number): SplitPlan {
  const items = text
    .replace(DASHES, "-")
    .split(/[,;\n]/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
  if (items.length === 0) {
    return { error: "Enter the pages of each file, for example 1-3, 4-6." };
  }

  const pages = pageCount === 1 ? "page" : "pages";
  const parts: PageRange[] = [];
  for (const item of items) {
    const quoted = `"${item.length > 30 ? `${item.slice(0, 30)}...` : item}"`;
    const [, from, dash, to] = /^(\d*)\s*(-?)\s*(\d*)$/.exec(item) ?? [];
    if (!from && !to) {
      return {
        error: `${quoted} is not a page or a range. Write it like 3 or 4-6, with commas in between.`,
      };
    }
    const first = Number(from || to);
    const last = Number(to || from);
    if (first === 0 || last === 0) {
      return { error: `There is no page 0 (in ${quoted}). The first page is 1.` };
    }
    if (first > pageCount || last > pageCount) {
      return {
        error: `${quoted} goes past the end. The document has ${pageCount} ${pages}.`,
      };
    }
    if (dash && !to) {
      const example = first < pageCount ? ` Write it like ${first}-${pageCount}.` : "";
      return { error: `${quoted} has no last page.${example}` };
    }
    if (dash && !from) {
      const example = last > 1 ? ` Write it like 1-${last}.` : "";
      return { error: `${quoted} has no first page.${example}` };
    }
    if (!dash && from && to) {
      return { error: `Put a comma or a hyphen between the numbers in ${quoted}.` };
    }
    if (first > last) {
      return { error: `${quoted} is backwards. Write it as ${last}-${first}.` };
    }
    const other = parts.find((part) => part.first <= last && first <= part.last);
    if (other) {
      return {
        error: `Page ${Math.max(first, other.first)} is listed twice, in ${formatRange(other)} and in ${formatRange({ first, last })}.`,
      };
    }
    parts.push({ first, last });
  }
  return { parts };
}

/** The pages that are in none of the files. */
export function missingPages(parts: PageRange[], pageCount: number): PageRange[] {
  const missing: PageRange[] = [];
  let next = 1;
  for (const { first, last } of [...parts].sort((a, b) => a.first - b.first)) {
    if (first > next) missing.push({ first: next, last: first - 1 });
    next = last + 1;
  }
  if (next <= pageCount) missing.push({ first: next, last: pageCount });
  return missing;
}

/**
 * Names of the files, for example "Report-pages-04-06.pdf". Numbers have equal
 * length, so that file managers list the files in page order.
 */
export function splitFileNames(
  baseName: string,
  parts: PageRange[],
  pageCount: number
): string[] {
  const digits = String(pageCount).length;
  const pad = (page: number) => String(page).padStart(digits, "0");
  return parts.map(({ first, last }) => {
    const suffix =
      first === last ? `-page-${pad(first)}` : `-pages-${pad(first)}-${pad(last)}`;
    return safeFileName(`${baseName}.pdf`, suffix, MAX_NAME_BYTES);
  });
}

export function splitZipName(baseName: string): string {
  return safeFileName(`${baseName}.zip`, "-split", MAX_NAME_BYTES);
}

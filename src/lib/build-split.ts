/**
 * Builds the files of a split document and packs them into one ZIP file.
 *
 * Every file goes through `buildPdf`, exactly like a download of the same pages
 * alone: it gets all export options and holds nothing of the other pages. The
 * result is all or nothing. If one file fails or the user cancels, there is no
 * ZIP file, so nobody mistakes a part of the document for all of it.
 */

import type { PageItem } from "@/components/SortablePage";
import { userMessage } from "./app-files";
import { buildPdf, openSources, pauses, type BuildOptions } from "./build-pdf";
import type { Source } from "./document";
import { nextTask } from "./next-task";
import { passwordProblem } from "./pdf-password";
import { formatRange, splitFileNames, splitZipName, type PageRange } from "./split";
import { ZipWriter } from "./zip";

type SplitResult = {
  blob: Blob;
  fileName: string;
  /** As in `buildPdf`, for all files together. */
  incompleteFiles: string[];
  filesAsPictures: string[];
  damagedPictures: string[];
};

/**
 * One PDF per entry of `parts`, in a ZIP file. A single PDF comes without one.
 * Rejects with the signal's reason after a cancel, or with an error that names
 * the pages that could not be saved.
 */
export async function buildSplit(
  parts: PageRange[],
  document: { pages: PageItem[]; sources: Source[]; baseName: string },
  options: BuildOptions,
  signal: AbortSignal,
  onProgress: (finished: number) => void
): Promise<SplitResult> {
  // It would stop every file, so don't blame the first one.
  const problem = passwordProblem(options.password);
  if (problem) throw new Error(problem);
  const { pages, sources, baseName } = document;
  const names = splitFileNames(baseName, parts, pages.length);
  const zip = new ZipWriter();
  const incompleteFiles = new Set<string>();
  const filesAsPictures = new Set<string>();
  const damagedPictures = new Set<string>();
  let single: Blob | null = null;
  // Once for all files: reading a large source can take most of the time.
  const opened = openSources(
    parts.flatMap(({ first, last }) => pages.slice(first - 1, last)),
    pauses(signal)
  );

  try {
    for (const [i, part] of parts.entries()) {
      await nextTask();
      signal.throwIfAborted();
      try {
        // Only the ZIP file keeps the bytes, so the memory needed to build one
        // file is free again before the next.
        const built = await buildPdf(
          pages.slice(part.first - 1, part.last),
          sources,
          options,
          signal,
          undefined,
          opened
        );
        built.incompleteFiles.forEach((name) => incompleteFiles.add(name));
        built.filesAsPictures.forEach((name) => filesAsPictures.add(name));
        built.damagedPictures.forEach((name) => damagedPictures.add(name));
        if (parts.length > 1) zip.add(names[i], built.bytes);
        else single = new Blob([built.bytes as BlobPart], { type: "application/pdf" });
      } catch (err) {
        if (signal.aborted) throw err;
        const label = part.first === part.last ? "Page" : "Pages";
        const reason = userMessage(err, "the file could not be created.");
        throw new Error(`${label} ${formatRange(part)}: ${reason}`, { cause: err });
      }
      onProgress(i + 1);
    }
  } finally {
    opened.close();
  }
  // Cancelled during the last file.
  await nextTask();
  signal.throwIfAborted();

  return {
    blob: single ?? zip.finish(),
    fileName: single ? names[0] : splitZipName(baseName),
    incompleteFiles: [...incompleteFiles],
    filesAsPictures: [...filesAsPictures],
    damagedPictures: [...damagedPictures],
  };
}

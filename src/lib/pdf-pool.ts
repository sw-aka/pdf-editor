/**
 * The PDFs that are open for making previews. Each has a pdf.js worker with a
 * copy of the file, so only a few may be open at a time; adding a hundred files
 * at once would otherwise need twice their memory. A file that was closed too
 * early is opened again when its turn comes: slower, never wrong.
 *
 * Previews are made one after the other, so `get` may close every other file.
 */

import type { OpenPdf } from "./render-page";

export function createPdfPool(limit = 6) {
  const docs = new Map<string, OpenPdf>();
  const close = (id: string) => {
    void docs.get(id)?.loadingTask.destroy();
    docs.delete(id);
  };
  return {
    /** Take over a file that has just been read, if there is room for it. */
    add(id: string, doc: OpenPdf) {
      if (docs.size < limit) docs.set(id, doc);
      else void doc.loadingTask.destroy();
    },
    async get(id: string, open: () => Promise<OpenPdf>): Promise<OpenPdf> {
      const known = docs.get(id);
      if (known) return known;
      const doc = await open();
      close(id);
      while (docs.size >= limit) close(docs.keys().next().value!);
      docs.set(id, doc);
      return doc;
    },
    close,
    closeAll() {
      for (const id of [...docs.keys()]) close(id);
    },
  };
}

export type PdfPool = ReturnType<typeof createPdfPool>;

/**
 * Give up on `work` after a while. When a phone runs out of memory it can end
 * the worker of pdf.js, which then never answers again. This counts seconds in
 * which the page was running: the time a phone kept it asleep is no reason.
 */
export function orGiveUp<T>(work: Promise<T>, seconds = 90): Promise<T> {
  return new Promise((resolve, reject) => {
    let left = seconds;
    const timer = setInterval(() => {
      left -= 1;
      if (left > 0) return;
      clearInterval(timer);
      reject(new Error("The PDF reader doesn't answer."));
    }, 1000);
    work.then(resolve, reject).finally(() => clearInterval(timer));
  });
}

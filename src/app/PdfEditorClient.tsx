"use client";

/**
 * Client-side shell that mounts the real editor with `ssr: false`.
 *
 * The editor depends on browser APIs (pdf.js, pdf-lib, canvas, Blob, Worker),
 * so we intentionally keep it out of the server render to avoid evaluation
 * during SSR. Nothing else should be added to this file — put new UI inside
 * `@/components/PdfEditor` instead.
 */

import dynamic from "next/dynamic";

const PdfEditor = dynamic(() => import("@/components/PdfEditor"), {
  ssr: false,
  loading: () => (
    <div className="flex-1 w-full max-w-7xl mx-auto px-4 py-12 text-sm text-neutral-500">
      Loading editor…
    </div>
  ),
});

export default function PdfEditorClient() {
  return <PdfEditor />;
}

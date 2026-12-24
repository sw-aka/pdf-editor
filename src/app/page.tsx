// Server component entry for the `/` route. This file intentionally does no
// work — it renders the client-only editor shell. See `PdfEditorClient.tsx`
// for the reasoning.
import PdfEditorClient from "./PdfEditorClient";

export default function Home() {
  return <PdfEditorClient />;
}

/**
 * Parts of the app are downloaded only when first needed. That fails without
 * a connection, and also when a new version was published while this tab was
 * open, because the old version's files are then gone from the server.
 */

/** How browsers, the bundler and pdf.js word "an app file is missing". */
const MISSING_FILE =
  /failed to load chunk|loading chunk .* failed|dynamically imported module|importing a module script failed|setting up fake worker failed/i;

const MISSING_FILE_MESSAGE =
  "Part of the app could not be loaded. Check your internet connection and try again. If you are online, the app was updated while this page was open: download your work if you can, then reload the page.";

/** The message to show for `err`, or `fallback` if it has none. */
export function userMessage(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  if (err.name === "ChunkLoadError" || MISSING_FILE.test(err.message)) {
    return MISSING_FILE_MESSAGE;
  }
  // pdf.js names the broken part, which helps nobody.
  if (err.name === "InvalidPDFException") return "the file is damaged or not a PDF.";
  return err.message;
}

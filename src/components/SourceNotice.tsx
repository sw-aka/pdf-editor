/**
 * Licence line at the bottom of the editor.
 *
 * The app is AGPL-3.0-only: people using a hosted copy must be able to get
 * the source of the version they are using (section 13). If you host a
 * modified version, set `NEXT_PUBLIC_SOURCE_URL` at build time to a place
 * with your changes.
 */

const SOURCE_URL =
  process.env.NEXT_PUBLIC_SOURCE_URL || "https://github.com/sw-aka/pdf-editor";

// The licence files open in a tab of their own, which the native apps'
// webview doesn't have. The source repository contains both.
const HAS_TABS = process.env.NEXT_PUBLIC_BUILD_TARGET !== "capacitor";

const LINK_CLASS =
  "underline underline-offset-2 hover:text-neutral-900 dark:hover:text-neutral-100";

export function SourceNotice() {
  return (
    <p className="text-xs text-neutral-600 dark:text-neutral-400">
      Free software, licensed under the{" "}
      {HAS_TABS ? (
        <a href="/license.txt" target="_blank" className={LINK_CLASS}>
          GNU AGPL v3
        </a>
      ) : (
        "GNU AGPL v3"
      )}
      {". "}
      <a
        href={SOURCE_URL}
        target="_blank"
        rel="noopener noreferrer"
        className={LINK_CLASS}
      >
        Source code
      </a>
      {HAS_TABS && (
        <>
          {" · "}
          <a
            href="/third-party-notices.txt"
            target="_blank"
            className={LINK_CLASS}
          >
            Third-party notices
          </a>
        </>
      )}
    </p>
  );
}

"use client";

/**
 * SplitDialog: asks how to split the document into files, then shows the
 * progress. The rules are in `src/lib/split.ts`; the parent makes the files.
 *
 * It stays open until the files are saved. After a cancel or an error it shows
 * the form again and says that nothing was saved. With a password that PDFs
 * can't have it only says so and leads to the password field.
 */

import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { userMessage } from "@/lib/app-files";
import {
  formatRange,
  missingPages,
  parsePageRanges,
  parseSplitSize,
  splitEvery,
  type PageRange,
  type SplitPlan,
} from "@/lib/split";
import { useDialogFocus } from "./use-dialog-focus";
import { useBackToClose } from "@/lib/open-layers";

type Mode = "each" | "every" | "ranges";

const MODES: { id: Mode; label: string }[] = [
  { id: "each", label: "One file per page" },
  { id: "every", label: "A new file every few pages" },
  { id: "ranges", label: "Page ranges" },
];

/** Beyond this, a list of left out pages is no longer read by anybody. */
const MAX_MISSING_SHOWN = 8;

const FIELD =
  "h-9 pointer-coarse:h-11 w-full rounded-md border bg-white dark:bg-neutral-900 px-2 text-sm pointer-coarse:text-base focus:outline-hidden focus:ring-2 focus:ring-blue-500";
const PRIMARY_BUTTON =
  "px-4 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700";
const SECONDARY_BUTTON =
  "px-3 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 aria-disabled:opacity-50";

/** What the user gets, in one sentence each. */
function describePlan(
  parts: PageRange[],
  pageCount: number,
  options: { hasPassword: boolean; hasPageNumbers: boolean }
): string {
  const sentences = [
    parts.length === 1 ? "One PDF." : `${parts.length} PDFs in one ZIP file.`,
  ];
  const missing = missingPages(parts, pageCount);
  if (missing.length > 0) {
    const list = missing.slice(0, MAX_MISSING_SHOWN).map(formatRange).join(", ");
    const isOne = missing.length === 1 && missing[0].first === missing[0].last;
    const more = missing.length > MAX_MISSING_SHOWN ? " and more" : "";
    sentences.push(`Not included: ${isOne ? "page" : "pages"} ${list}${more}.`);
  }
  if (options.hasPageNumbers) {
    sentences.push("Page numbers start at 1 in every PDF.");
  }
  if (options.hasPassword) {
    sentences.push(
      parts.length === 1
        ? "The PDF gets the password from Options."
        : "Every PDF gets the password from Options, the ZIP file itself has none."
    );
  }
  return sentences.join(" ");
}

export function SplitDialog(props: {
  pageCount: number;
  hasPassword: boolean;
  hasPageNumbers: boolean;
  /** Why no PDF can have the password from Options. */
  passwordProblem?: string;
  /** Closes the dialog and leads to the password field. */
  onChangePassword: () => void;
  /**
   * Make and save the files. Rejects if nothing was saved: after an error, or
   * after `signal` was aborted.
   */
  onSplit: (
    parts: PageRange[],
    signal: AbortSignal,
    onProgress: (finished: number) => void
  ) => Promise<void>;
  onClose: () => void;
  /** Everything is saved. Closes the dialog, too. */
  onSaved: () => void;
}) {
  const { pageCount, onSplit, onClose, onSaved, passwordProblem } = props;
  const id = useId();
  const [mode, setMode] = useState<Mode>("each");
  const [size, setSize] = useState("2");
  const [ranges, setRanges] = useState("");
  /** Only shown once the user has tried, not while they are still typing. */
  const [inputError, setInputError] = useState<string | null>(null);
  /** Why the last attempt saved nothing. */
  const [failure, setFailure] = useState<string | null>(null);
  const [progress, setProgress] = useState<{
    finished: number;
    total: number;
  } | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const cancelRef = useRef<AbortController | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  useDialogFocus(dialogRef);

  let plan: SplitPlan = { parts: splitEvery(1, pageCount) };
  if (mode === "every") plan = parseSplitSize(size, pageCount);
  if (mode === "ranges") plan = parsePageRanges(ranges, pageCount);
  const { parts } = plan;

  /** All files are made. Saving them can't be stopped any more. */
  const isSaving = progress !== null && progress.finished === progress.total;

  const cancel = () => {
    if (isSaving) return;
    setIsCancelling(true);
    cancelRef.current?.abort();
  };

  const start = async (chosen: PageRange[]) => {
    const controller = new AbortController();
    const total = chosen.length;
    cancelRef.current = controller;
    setFailure(null);
    setIsCancelling(false);
    setProgress({ finished: 0, total });
    // The pressed button disappears. Not to the Cancel button: a key held
    // down would press it.
    dialogRef.current?.focus({ preventScroll: true });
    try {
      await onSplit(chosen, controller.signal, (finished) =>
        setProgress({ finished, total })
      );
    } catch (err) {
      if (controller.signal.aborted) {
        setFailure("Cancelled. Nothing was saved.");
      } else {
        console.error(err);
        setFailure(
          `Nothing was saved. ${userMessage(err, "Something went wrong.")}`
        );
      }
      setProgress(null);
      dialogRef.current?.focus({ preventScroll: true });
      return;
    }
    onSaved();
  };

  const submit = () => {
    if (parts) {
      void start(parts);
      return;
    }
    setFailure(null);
    setInputError(plan.error ?? null);
    fieldRef.current?.focus();
  };

  const leave = () => {
    if (progress) cancel();
    else onClose();
  };
  useBackToClose(leave);
  const onEscape = useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault(); // it must not also clear the selection
    leave();
  });
  useEffect(() => {
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, []);

  const field = {
    ref: fieldRef,
    type: "text",
    autoComplete: "off",
    spellCheck: false,
    "aria-invalid": inputError !== null,
    "aria-describedby": `${id}-hint ${id}-error`,
    className: `${FIELD} ${
      inputError
        ? "border-red-400 dark:border-red-500"
        : "border-neutral-200 dark:border-neutral-700"
    }`,
  } as const;

  let status = "";
  if (progress) {
    status = isCancelling
      ? "Stopping..."
      : isSaving
        ? "Saving..."
        : `Creating ${progress.total === 1 ? "the PDF" : `${progress.total} PDFs`}...`;
  } else if (passwordProblem) {
    status = `The files would get the password from Options. ${passwordProblem}`;
  } else if (parts) {
    status = describePlan(parts, pageCount, props);
  }

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      // Text that is there from the start is not read out by itself.
      aria-describedby={passwordProblem && `${id}-status`}
      className="outline-none fixed inset-0 z-50 flex items-center justify-center px-4 py-6"
    >
      <div
        className="absolute inset-0 bg-black/40 dark:bg-black/60"
        // A stray click must not end work in progress.
        onClick={progress ? undefined : onClose}
        aria-hidden
      />
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!progress) submit();
        }}
        className="relative w-full max-w-sm max-h-full overflow-y-auto overscroll-contain rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl p-4 flex flex-col gap-3 *:shrink-0"
      >
        <h2
          id={`${id}-title`}
          className="text-sm font-semibold text-neutral-900 dark:text-neutral-100"
        >
          Split into files
        </h2>

        {failure && (
          <p
            role="alert"
            className="text-sm text-red-700 dark:text-red-400 [overflow-wrap:anywhere]"
          >
            {failure}
          </p>
        )}

        {!progress && !passwordProblem && (
          <fieldset className="flex flex-col gap-1 min-w-0">
            <legend className="sr-only">How to split</legend>
            {MODES.map(({ id: value, label }) => (
              <label
                key={value}
                className="flex items-center gap-2 min-h-8 pointer-coarse:min-h-11 text-sm cursor-pointer"
              >
                <input
                  type="radio"
                  name={`${id}-mode`}
                  value={value}
                  checked={mode === value}
                  onChange={() => {
                    setMode(value);
                    setInputError(null);
                    setFailure(null);
                  }}
                  className="h-4 w-4 shrink-0 accent-blue-600"
                />
                {label}
              </label>
            ))}
          </fieldset>
        )}

        {!progress && !passwordProblem && mode !== "each" && (
          <div className="flex flex-col gap-1">
            <label
              htmlFor={`${id}-field`}
              className="text-xs font-medium text-neutral-700 dark:text-neutral-300"
            >
              {mode === "every" ? "Pages per file" : "Pages of each file"}
            </label>
            {mode === "every" ? (
              <input
                {...field}
                id={`${id}-field`}
                inputMode="numeric"
                value={size}
                onChange={(e) => {
                  setSize(e.target.value);
                  setInputError(null);
                }}
              />
            ) : (
              // No numeric keyboard: on iPhones it has no comma and no hyphen.
              <input
                {...field}
                id={`${id}-field`}
                placeholder="1-3, 4-6"
                value={ranges}
                onChange={(e) => {
                  setRanges(e.target.value);
                  setInputError(null);
                }}
              />
            )}
            <p
              id={`${id}-hint`}
              className="text-xs text-neutral-600 dark:text-neutral-400"
            >
              {mode === "every"
                ? "The last file may have fewer."
                : `Every range becomes a file. The document has ${pageCount} pages.`}
            </p>
            <p
              id={`${id}-error`}
              role="alert"
              className="text-xs text-red-600 dark:text-red-400 [overflow-wrap:anywhere] empty:hidden"
            >
              {inputError}
            </p>
          </div>
        )}

        {progress && (
          <div className="flex flex-col gap-1">
            <progress
              aria-label="PDFs created"
              value={progress.finished}
              max={progress.total}
              className="w-full accent-blue-600"
            />
            <p className="text-xs tabular-nums text-neutral-600 dark:text-neutral-400">
              {progress.finished} of {progress.total}
            </p>
          </div>
        )}

        {/* Always there, because screen readers only announce changes. */}
        <p
          id={`${id}-status`}
          role="status"
          className={`min-h-4 text-xs [overflow-wrap:anywhere] ${
            passwordProblem
              ? "text-red-600 dark:text-red-400"
              : "text-neutral-600 dark:text-neutral-400"
          }`}
        >
          {status}
        </p>

        <div className="flex items-center justify-end gap-2">
          {progress ? (
            <button
              key="cancel"
              type="button"
              onClick={cancel}
              aria-disabled={isSaving || isCancelling}
              className={SECONDARY_BUTTON}
            >
              Cancel
            </button>
          ) : (
            <>
              <button
                key="close"
                type="button"
                onClick={onClose}
                className={SECONDARY_BUTTON}
              >
                Close
              </button>
              {passwordProblem ? (
                <button
                  key="password"
                  type="button"
                  onClick={props.onChangePassword}
                  className={PRIMARY_BUTTON}
                >
                  Change password
                </button>
              ) : (
                <button key="start" type="submit" className={PRIMARY_BUTTON}>
                  {parts?.length === 1 ? "Download PDF" : "Download ZIP"}
                </button>
              )}
            </>
          )}
        </div>
      </form>
    </div>
  );
}

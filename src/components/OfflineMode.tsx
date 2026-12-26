"use client";

/**
 * Offline-mode footer (web build only).
 *
 * A slim bar at the bottom of the editor with a switch: turning it on
 * downloads the whole app into Cache Storage via the service worker so the
 * site keeps working — and can even be reopened — without an internet
 * connection. Turning it off asks for confirmation first (the cached copy
 * is deleted, so the site needs the network again). All the actual work
 * lives in `src/lib/offline.ts`; this file is only the UI.
 *
 * The component renders nothing on the Capacitor build (the native apps
 * are already fully offline) and in browsers without service worker
 * support (or on insecure origins, where `navigator.serviceWorker` is
 * absent). It is additionally imported via a compile-time-gated
 * `next/dynamic` in `PdfEditor.tsx` so the native bundle drops it
 * entirely.
 */

import { useEffect, useRef, useState } from "react";
import { userMessage } from "@/lib/app-files";
import {
  disableOfflineMode,
  enableOfflineMode,
  hasOfflineCopy,
  isOfflineModeEnabled,
  isOfflineModeSupported,
  OFFLINE_MODE_STORAGE_KEY,
  removeUnfinishedDownload,
  syncOfflineCache,
} from "@/lib/offline";
import { isNativePlatform } from "@/lib/save";
import { useDialogFocus } from "./use-dialog-focus";
import { useBackToClose } from "@/lib/open-layers";

type OfflineStatus = "off" | "downloading" | "on";

export default function OfflineMode() {
  // Lazy initializers may read browser APIs directly: this component never
  // renders on the server (the whole PdfEditor subtree is `ssr: false`).
  const [supported] = useState(
    () => !isNativePlatform() && isOfflineModeSupported()
  );
  const [status, setStatus] = useState<OfflineStatus>(() =>
    supported && isOfflineModeEnabled() ? "on" : "off"
  );
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The user used the switch: a check started before says nothing any more. */
  const switched = useRef(false);

  useEffect(() => {
    if (!supported) return;
    if (!isOfflineModeEnabled()) {
      void removeUnfinishedDownload();
      return;
    }
    const refresh = async () => {
      const stored = await hasOfflineCopy();
      if (!stored) setStatus("downloading");
      // Refresh the cached copy so a new deploy is re-downloaded while
      // online. Never throws, and does nothing when offline.
      await syncOfflineCache();
      if (stored || switched.current) return;
      if (!isOfflineModeEnabled()) {
        setStatus("off"); // turned off in another tab meanwhile
        return;
      }
      const complete = await hasOfflineCopy();
      if (switched.current) return;
      if (complete) {
        setStatus("on");
        return;
      }
      await disableOfflineMode().catch(() => {});
      setStatus("off");
      setError(
        "The browser removed the stored copy of the app, and downloading it again failed. Turn offline mode on again to retry."
      );
    };
    void refresh();
  }, [supported]);

  useEffect(() => {
    // Another tab turned it on or off (no key: all site data was cleared).
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== OFFLINE_MODE_STORAGE_KEY) return;
      setStatus(isOfflineModeEnabled() ? "on" : "off");
      setError(null);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  if (!supported) return null;

  const handleToggle = () => {
    if (status === "downloading") return;
    switched.current = true;
    if (status === "on") {
      setConfirming(true);
      return;
    }
    setError(null);
    setStatus("downloading");
    enableOfflineMode()
      .then(() => setStatus("on"))
      .catch((err: unknown) => {
        if (isOfflineModeEnabled()) {
          setStatus("on"); // another tab managed to
          return;
        }
        setStatus("off");
        setError(
          userMessage(
            err,
            "Downloading the app failed. Check your connection and try again."
          )
        );
      });
  };

  const confirmDisable = () => {
    setConfirming(false);
    setError(null);
    disableOfflineMode()
      .then(() => setStatus("off"))
      .catch(() => {
        // Unregistering practically can't fail; if it somehow does, the
        // toggle stays on so the UI never lies about the stored state.
        setError("Turning offline mode off failed. Please try again.");
      });
  };

  const isOn = status === "on";

  return (
    <footer
      aria-label="Offline mode"
      className="mt-auto border-t border-neutral-200 dark:border-neutral-800 pt-4 flex items-start justify-between gap-4"
    >
      <div className="flex flex-col gap-0.5 text-xs text-neutral-600 dark:text-neutral-400 max-w-xl">
        <span className="text-sm font-medium text-neutral-900 dark:text-neutral-100">
          Offline mode
        </span>
        {/* Always there: screen readers only speak changes inside of it. */}
        <span role="status">
          {status === "downloading"
            ? "Downloading the app to this device…"
            : isOn
              ? "Available offline: this site now works without an internet connection, even if you close it and come back later."
              : "Store the whole app on this device so it keeps working without an internet connection."}
        </span>
        {error && (
          <span role="alert" className="text-red-600 dark:text-red-400">
            {error}
          </span>
        )}
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={isOn}
        aria-label="Offline mode"
        title={isOn ? "Turn offline mode off" : "Turn offline mode on"}
        // Not `disabled`, which would take the focus away.
        aria-disabled={status === "downloading"}
        onClick={handleToggle}
        className={[
          "relative shrink-0 mt-0.5 h-6 w-11 rounded-full transition-colors",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500",
          status === "downloading"
            ? "cursor-wait bg-blue-400 dark:bg-blue-500/70"
            : isOn
              ? "bg-blue-600"
              : "bg-neutral-500 dark:bg-neutral-700",
        ].join(" ")}
      >
        <span
          aria-hidden
          className={[
            "absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform",
            isOn || status === "downloading" ? "translate-x-5" : "",
          ].join(" ")}
        />
      </button>

      {confirming && (
        <TurnOffConfirmDialog
          onCancel={() => setConfirming(false)}
          onConfirm={confirmDisable}
        />
      )}
    </footer>
  );
}

function TurnOffConfirmDialog(props: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);
  useBackToClose(props.onCancel);
  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="offline-mode-off-title"
      aria-describedby="offline-mode-off-text"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault(); // it must not also clear the selection
        props.onCancel();
      }}
      className="outline-none fixed inset-0 z-50 flex items-center justify-center px-4"
    >
      <div
        className="absolute inset-0 bg-black/40 dark:bg-black/60"
        onClick={props.onCancel}
      />
      <div className="relative w-full max-w-sm max-h-full overflow-y-auto rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl p-4 flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h2
            id="offline-mode-off-title"
            className="text-sm font-semibold text-neutral-900 dark:text-neutral-100"
          >
            Turn off offline mode?
          </h2>
          <p
            id="offline-mode-off-text"
            className="text-xs text-neutral-600 dark:text-neutral-400"
          >
            The copy of the app stored on this device will be deleted, so
            you&apos;ll need an internet connection the next time you use this
            site. You can turn offline mode back on at any time while online.
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={props.onCancel}
            className="px-3 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={props.onConfirm}
            className="px-4 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium bg-red-600 text-white hover:bg-red-700"
          >
            Turn off
          </button>
        </div>
      </div>
    </div>
  );
}

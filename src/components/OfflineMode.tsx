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

import { useEffect, useState } from "react";
import { userMessage } from "@/lib/app-files";
import {
  disableOfflineMode,
  enableOfflineMode,
  isOfflineModeEnabled,
  isOfflineModeSupported,
  syncOfflineCache,
} from "@/lib/offline";
import { isNativePlatform } from "@/lib/save";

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

  useEffect(() => {
    // Refresh the cached copy so a new deploy is re-downloaded while
    // online. Internally a no-op when unsupported, disabled, or offline.
    void syncOfflineCache();
  }, []);

  if (!supported) return null;

  const handleToggle = () => {
    if (status === "downloading") return;
    if (status === "on") {
      setConfirming(true);
      return;
    }
    setError(null);
    setStatus("downloading");
    enableOfflineMode()
      .then(() => setStatus("on"))
      .catch((err: unknown) => {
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
        setError("Turning offline mode off failed — please try again.");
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
        {status === "downloading" ? (
          <span role="status" aria-live="polite">
            Downloading the app to this device…
          </span>
        ) : isOn ? (
          <span role="status" aria-live="polite">
            Available offline — this site now works without an internet
            connection, even if you close it and come back later.
          </span>
        ) : (
          <span>
            Store the whole app on this device so it keeps working without an
            internet connection.
          </span>
        )}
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
        disabled={status === "downloading"}
        onClick={handleToggle}
        className={[
          "relative shrink-0 mt-0.5 h-6 w-11 rounded-full transition-colors",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500",
          status === "downloading"
            ? "cursor-wait bg-blue-400 dark:bg-blue-500/70"
            : isOn
              ? "bg-blue-600"
              : "bg-neutral-300 dark:bg-neutral-700",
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
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="offline-mode-off-title"
      className="fixed inset-0 z-50 flex items-center justify-center px-4"
    >
      <div
        className="absolute inset-0 bg-black/40 dark:bg-black/60"
        onClick={props.onCancel}
      />
      <div className="relative w-full max-w-sm rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl p-4 flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h2
            id="offline-mode-off-title"
            className="text-sm font-semibold text-neutral-900 dark:text-neutral-100"
          >
            Turn off offline mode?
          </h2>
          <p className="text-xs text-neutral-600 dark:text-neutral-400">
            The copy of the app stored on this device will be deleted, so
            you&apos;ll need an internet connection the next time you use this
            site. You can turn offline mode back on at any time while online.
          </p>
        </div>
        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={props.onCancel}
            className="px-3 h-9 rounded-md text-sm font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={props.onConfirm}
            className="px-4 h-9 rounded-md text-sm font-medium bg-red-600 text-white hover:bg-red-700"
          >
            Turn off
          </button>
        </div>
      </div>
    </div>
  );
}

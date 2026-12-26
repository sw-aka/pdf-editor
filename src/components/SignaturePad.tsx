"use client";

/**
 * SignaturePad: a large area to sign on, because the page itself is small on
 * a phone. Opened from the Draw tool of `PageAnnotationEditor`, which places
 * the result on the page and stores it if the user wants that.
 *
 * Invariants:
 *   - Strokes are kept in px as they were drawn. When the drawing area changes
 *     its size, only the `view` of them does. All of them together become one
 *     signature (`signatureFromInk`), so on the page it is a single edit.
 *   - One pointer draws at a time. `strokeRef` holds its stroke; state only
 *     holds what is shown of it, so nothing is saved from state (same rule
 *     as the gestures of the page editor).
 *   - No key gets to the page editor behind the dialog: undo takes back a
 *     stroke, not an edit of the page, and Escape closes only the dialog.
 */

import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { inkSvgPath, joinStrokes, type NormPoint } from "@/lib/annotations";
import { isRestingHand } from "@/lib/resting-hand";
import { isNativePlatform } from "@/lib/save";
import {
  fitStrokes,
  signatureFromInk,
  type PadView,
  type SavedSignature,
} from "@/lib/signature";
import { useDialogFocus } from "./use-dialog-focus";
import { useBackToClose } from "@/lib/open-layers";

/** Pen widths in px of the drawing area. */
const PEN_WIDTHS = [
  { id: "thin", label: "Thin", value: 2 },
  { id: "medium", label: "Medium", value: 3.5 },
  { id: "thick", label: "Thick", value: 5.5 },
] as const;

/** Points closer together than this are only the jitter of the hand. */
const MIN_SAMPLE_PX = 2;

/** What is on the pad, to go on with it after it was closed. */
export type PadDrawing = {
  strokes: NormPoint[][];
  color: string;
  penWidth: number;
};

const UPLOAD_NOTE =
  "This app does not upload it, but a backup of the device may contain it.";

const BUTTON =
  "shrink-0 h-9 pointer-coarse:h-11 px-3 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed";

const CHOICE =
  "h-9 w-9 pointer-coarse:h-11 pointer-coarse:w-11 inline-flex items-center justify-center";

export function SignaturePad(props: {
  colors: readonly { id: string; value: string; label: string }[];
  /** A signature is stored on this device. */
  hasSaved: boolean;
  /** Deletes the stored signature, returns what to tell the user. */
  onForget: () => string;
  onUse: (signature: SavedSignature, save: boolean) => void;
  /** Where the user left off, if there is something. */
  drawing: PadDrawing | null;
  /** Gets the drawing: a slip onto Escape or Cancel must not lose it. */
  onClose: (drawing: PadDrawing) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);

  const [{ strokes, view }, setDrawing] = useState<{
    strokes: NormPoint[][];
    view: PadView;
  }>({
    strokes: props.drawing?.strokes ?? [],
    view: { x: 0, y: 0, scale: 1 }, // fitted as soon as the size is known
  });
  const [color, setColor] = useState(
    props.drawing?.color ?? props.colors[0].value
  );
  const [penWidth, setPenWidth] = useState<number>(
    props.drawing?.penWidth ?? PEN_WIDTHS[1].value
  );
  const [forgetNote, setForgetNote] = useState("");

  // -------------------------------------------------------------------------
  // Drawing
  // -------------------------------------------------------------------------

  const areaRef = useRef<HTMLDivElement>(null);
  const strokeRef = useRef<{
    pointerId: number;
    isPen: boolean;
    points: NormPoint[];
  } | null>(null);
  /** When the last stroke ended, if it was one of a pen. */
  const penEndRef = useRef(-Infinity);
  /** What is on screen of the running stroke. */
  const [live, setLive] = useState<NormPoint[] | null>(null);

  /** End the running stroke. A lone dot counts only when it is `complete`. */
  const endStroke = (complete: boolean) => {
    const stroke = strokeRef.current;
    if (!stroke) return;
    strokeRef.current = null;
    penEndRef.current = stroke.isPen ? performance.now() : -Infinity;
    setLive(null);
    if (!complete && stroke.points.length < 2) return;
    setDrawing((now) => ({ ...now, strokes: [...now.strokes, stroke.points] }));
  };

  /** Remove the last `count` strokes and show the others as large as fits. */
  const removeStrokes = (count: number) => {
    const { clientWidth, clientHeight } = areaRef.current!;
    setDrawing((now) => {
      const left = now.strokes.slice(0, Math.max(0, now.strokes.length - count));
      return { strokes: left, view: fitStrokes(left, clientWidth, clientHeight) };
    });
  };

  // Turning the phone changes the size of the area. The rest of a running
  // stroke would be somewhere else.
  const onResize = useEffectEvent(() => {
    endStroke(false);
    removeStrokes(0);
  });
  useEffect(() => {
    const observer = new ResizeObserver(() => onResize());
    observer.observe(areaRef.current!);
    return () => observer.disconnect();
  }, []);

  const pointOf = (at: { clientX: number; clientY: number }): NormPoint => {
    const area = areaRef.current!.getBoundingClientRect();
    const x = Math.min(area.width, Math.max(0, at.clientX - area.left));
    const y = Math.min(area.height, Math.max(0, at.clientY - area.top));
    return { x: (x - view.x) / view.scale, y: (y - view.y) / view.scale };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const isPen = e.pointerType === "pen";
    if (strokes.length > 0 && isRestingHand(e, penEndRef.current)) return;
    const running = strokeRef.current;
    if (running && running.pointerId !== e.pointerId) {
      if (!isPen) return; // another finger, or the hand next to the pen
      // The hand landed before the pen: that was not a stroke.
      strokeRef.current = null;
    }
    endStroke(false);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer events made by a test have no pointer to capture.
    }
    const points = [pointOf(e)];
    strokeRef.current = { pointerId: e.pointerId, isPen, points };
    setLive(points);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const stroke = strokeRef.current;
    if (stroke?.pointerId !== e.pointerId) return;
    // Browsers report one move per frame, a fast stroke needs what is between.
    const between = e.nativeEvent.getCoalescedEvents?.() ?? [];
    for (const at of [...between, e]) {
      const p = pointOf(at);
      const before = stroke.points[stroke.points.length - 1];
      if (Math.hypot(p.x - before.x, p.y - before.y) < MIN_SAMPLE_PX) continue;
      stroke.points.push(p);
    }
    setLive([...stroke.points]);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const stroke = strokeRef.current;
    if (stroke?.pointerId !== e.pointerId) return;
    // The end always counts, or a fast stroke would be cut off.
    const p = pointOf(e);
    const before = stroke.points[stroke.points.length - 1];
    if (p.x !== before.x || p.y !== before.y) stroke.points.push(p);
    endStroke(true);
  };

  /** Interrupted by the system: keep what was drawn, the event has no place. */
  const onPointerLost = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (strokeRef.current?.pointerId === e.pointerId) endStroke(false);
  };

  // -------------------------------------------------------------------------
  // Buttons
  // -------------------------------------------------------------------------

  const close = () => {
    const running = strokeRef.current ? [strokeRef.current.points] : [];
    props.onClose({ strokes: [...strokes, ...running], color, penWidth });
  };
  useBackToClose(close);

  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    e.stopPropagation(); // the page editor listens further out
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (
      (e.metaKey || e.ctrlKey) &&
      !e.shiftKey &&
      e.key.toLowerCase() === "z"
    ) {
      e.preventDefault();
      removeStrokes(1);
    }
  });
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const { points, starts } = joinStrokes(strokes);
  const signature = signatureFromInk(points, penWidth, color, 1, 1, starts);
  const storage = isNativePlatform() ? "this app" : "this browser";

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Draw your signature"
      aria-describedby="signature-drawing-help"
      // Not `absolute`: the editor behind it may be scrolled.
      className="outline-none fixed inset-0 z-10 flex items-center justify-center pt-[max(0.5rem,env(safe-area-inset-top))] pb-[max(0.5rem,env(safe-area-inset-bottom))] pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.5rem,env(safe-area-inset-right))]"
    >
      {/* No click to close: a hand slips easily while it draws. */}
      <div className="absolute inset-0 bg-black/40 dark:bg-black/60" aria-hidden />
      <div className="relative w-full max-w-3xl h-full max-h-[34rem] overflow-y-auto overscroll-contain rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl p-2 sm:p-3 flex flex-col gap-2 *:shrink-0">
        <div className="flex items-center gap-1.5">
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            Signature
          </h2>
          <button
            type="button"
            onClick={() => removeStrokes(1)}
            aria-disabled={strokes.length === 0}
            className={BUTTON}
            aria-label="Undo last stroke"
            title="Undo last stroke (Cmd/Ctrl+Z)"
          >
            Undo
          </button>
          <button
            type="button"
            onClick={() => removeStrokes(strokes.length)}
            aria-disabled={strokes.length === 0}
            className={BUTTON}
            aria-label="Clear drawing"
            title="Remove all strokes"
          >
            Clear
          </button>
          <button
            type="button"
            onClick={close}
            className={BUTTON}
            aria-label="Cancel signature"
            title="Close without a signature (Esc). The drawing is still here when you come back."
          >
            Cancel
          </button>
        </div>

        {/* White in dark mode too: it stands for the paper. */}
        <div
          ref={areaRef}
          role="application"
          aria-label="Signature drawing area"
          aria-describedby="signature-drawing-help"
          className="relative flex-1 min-h-28 rounded-md bg-white ring-1 ring-inset ring-neutral-300 dark:ring-neutral-600 touch-none select-none overflow-clip cursor-crosshair forced-color-adjust-none"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerLost}
          onLostPointerCapture={onPointerLost}
        >
          {/* The line to sign on. */}
          <div
            aria-hidden
            className="absolute inset-x-6 top-3/4 border-t border-neutral-300 pointer-events-none"
          />
          <p
            id="signature-drawing-help"
            hidden={strokes.length > 0 || live !== null}
            className="absolute inset-x-6 bottom-1/4 pb-1 text-center text-xs text-neutral-500 pointer-events-none"
          >
            Sign here with a finger, pen or mouse. To type your name instead,
            cancel and use the Text tool.
          </p>
          <svg
            aria-hidden
            className="absolute inset-0 h-full w-full pointer-events-none"
            fill="none"
            stroke={color}
            strokeWidth={penWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
              {/* Apart, so that the finished ones are not computed again. */}
              {strokes.map((stroke, i) => (
                <path key={i} d={inkSvgPath(stroke, 1, 1)} />
              ))}
              {live && <path d={inkSvgPath(live, 1, 1)} />}
            </g>
          </svg>
        </div>
        <p role="status" className="sr-only">
          {strokes.length === 1 ? "1 stroke" : `${strokes.length} strokes`}
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Signature color"
            className="flex rounded-md border border-neutral-200 dark:border-neutral-700 overflow-hidden"
          >
            {props.colors.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setColor(c.value)}
                aria-label={`Signature color ${c.label}`}
                aria-pressed={color === c.value}
                title={c.label}
                className={CHOICE}
              >
                <span
                  aria-hidden
                  className={[
                    "h-5 w-5 rounded-full border-2 forced-color-adjust-none",
                    color === c.value
                      ? "border-blue-500 ring-2 ring-blue-400/40"
                      : "border-neutral-300 dark:border-neutral-600",
                  ].join(" ")}
                  style={{ backgroundColor: c.value }}
                />
              </button>
            ))}
          </div>
          <div
            role="group"
            aria-label="Signature pen width"
            className="flex rounded-md border border-neutral-200 dark:border-neutral-700 overflow-hidden"
          >
            {PEN_WIDTHS.map((w) => (
              <button
                key={w.id}
                type="button"
                onClick={() => setPenWidth(w.value)}
                aria-label={`Signature pen width ${w.label}`}
                aria-pressed={penWidth === w.value}
                title={w.label}
                className={[
                  CHOICE,
                  penWidth === w.value
                    ? "bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                    : "text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800",
                ].join(" ")}
              >
                <svg
                  aria-hidden
                  width="20"
                  height="8"
                  stroke="currentColor"
                  strokeWidth={w.value}
                  strokeLinecap="round"
                >
                  <line x1="3" y1="4" x2="17" y2="4" />
                </svg>
              </button>
            ))}
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => signature && props.onUse(signature, false)}
              aria-disabled={!signature}
              className={BUTTON}
              title="Place it on this page and keep no copy"
            >
              Use once
            </button>
            <button
              type="button"
              onClick={() => signature && props.onUse(signature, true)}
              aria-disabled={!signature}
              className="shrink-0 h-9 pointer-coarse:h-11 px-3 rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
              title="Place it on this page and keep a copy for other pages"
            >
              Save and use
            </button>
          </div>
        </div>

        <div className="text-xs text-neutral-600 dark:text-neutral-400">
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1">
              {props.hasSaved
                ? `Your saved signature is in the storage of ${storage} on this device. ${UPLOAD_NOTE} Saving a new one replaces it.`
                : `“Save and use” keeps a copy in the storage of ${storage} on this device. ${UPLOAD_NOTE} Anyone who uses ${storage} can insert it, until you press “Forget signature” here or in the Draw tool.`}
            </p>
            {props.hasSaved && (
              <button
                type="button"
                onClick={() => {
                  setForgetNote(props.onForget());
                  // The button goes, and the focus must not go with it.
                  dialogRef.current?.focus({ preventScroll: true });
                }}
                className={BUTTON}
                title="Delete the saved signature from this device"
              >
                Forget signature
              </button>
            )}
          </div>
          {/* Always there, a screen reader misses a region that is new. */}
          <p
            role="status"
            className="font-medium text-neutral-900 dark:text-neutral-100"
          >
            {forgetNote}
          </p>
        </div>
      </div>
    </div>
  );
}

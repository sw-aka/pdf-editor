"use client";

/**
 * PageAnnotationEditor — fullscreen single-page editor for content edits:
 * text boxes, freehand ink (drawing / signatures), and whiteout rectangles
 * that cover existing content.
 *
 * Place in the architecture: opened from a page card's pencil button.
 * `PdfEditor` owns the annotations (on `PageItem.annotations`) — this
 * component is controlled: every completed gesture calls
 * `onChangeAnnotations` immediately, so there is no Save button and closing
 * the editor never loses work ("auto-save"). The parent re-bakes the grid
 * thumbnail and bakes annotations into the export.
 *
 * History model (invariant):
 *   - The whole editing session records exactly ONE global undo entry —
 *     the parent does that for the first change it gets with
 *     `record: true`, live previews pass `record: false`. Toolbar
 *     Undo in the grid therefore reverts the entire session in one step.
 *   - Fine-grained undo/redo inside the editor uses the parent-owned
 *     per-page `history` prop, which persists across editor sessions —
 *     reopening a page keeps its full edit history until Reset / Clear.
 *
 * Coordinate model: the stage shows the page at its current display
 * rotation; pointer coords are converted to upright content space (see
 * `src/lib/annotations.ts`) before being stored, so annotations follow the
 * content through later rotations.
 *
 * Select tool (invariant): tapping an edit only selects it; moving needs a
 * second pointerdown on the already-selected item. A selected whiteout
 * shows 8 resize handles (corners scale both axes, edges one); the text
 * draft shows the same handles in place of the native textarea grip.
 *
 * Without dragging (WCAG 2.5.7): whatever is dragged can also be done with two
 * taps. The first one says what (`TapTarget`), the next one where.
 *
 * Pointer gestures (invariant): at most one runs at a time. It lives in
 * `gestureRef`, belongs to one pointer id and ends in exactly one place
 * (`onStagePointerUp` or `cancelGesture`). State only holds what is drawn
 * of it (`live`), updated once per animation frame, so nothing that is
 * saved may be read from state. While a pen is down, touches are the
 * resting hand and are ignored, and for some seconds after it they do not
 * draw (`isRestingHand`).
 *
 * Signature: drawn on a large area of its own (`SignaturePad`) or taken from
 * a selected ink stroke. It is put in the middle of the visible part of the
 * page as ONE ink edit, however many strokes it has, so placing it is one
 * undo step and it moves, scales and goes as a whole. Saving a copy
 * (localStorage, see `src/lib/signature.ts`) is up to the user.
 */

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { flushSync } from "react-dom";

import { userMessage } from "@/lib/app-files";
import {
  ANNOTATION_FONT_FAMILY,
  MIN_WHITEOUT_RESIZE,
  TEXT_LINE_HEIGHT,
  annotationName,
  annotationPosition,
  displayPointToUpright,
  drawAnnotationsUpright,
  displayRectToUpright,
  displayTextAngle,
  inkDisplayBox,
  inkLineWidth,
  inkStrokes,
  inkSvgPath,
  loadTextFont,
  moveAnnotation,
  placeMessage,
  resizeInsidePage,
  scaleBoxBy,
  scaleBoxFromCorner,
  scaleInk,
  selectionMessage,
  sizeMessage,
  stepInsidePage,
  textAngleForRotation,
  textBoxRoom,
  uprightPointToDisplay,
  uprightRectToDisplay,
  type InkAnnotation,
  type NormPoint,
  type NormRect,
  type PageAnnotation,
  type TextAnnotation,
  type WhiteoutAnnotation,
} from "@/lib/annotations";
import { clampPan, viewShowing, visiblePart } from "@/lib/page-view";
import { isRestingHand } from "@/lib/resting-hand";
import { isNativePlatform } from "@/lib/save";
import { nextSpoken } from "@/lib/spoken";
import { cleanText, domTextShift, textWidth, wrapText } from "@/lib/text-layout";
import {
  loadSavedSignature,
  placeSignature,
  signatureFromInk,
  storeSavedSignature,
  type SavedSignature,
} from "@/lib/signature";
import { SignaturePad, type PadDrawing } from "./SignaturePad";
import type { PageItem } from "./SortablePage";
import { useDialogFocus } from "./use-dialog-focus";
import { useBackToClose } from "@/lib/open-layers";

/** Upright page bitmap + dimensions, provided by the parent on open. */
export type EditorPageImage = {
  /** Data URL already rotated to the page's current display rotation. */
  displayUrl: string;
  /** Pixel dimensions of the upright (rotation 0) bitmap. */
  uprightWidth: number;
  uprightHeight: number;
};

/** A button in the row with the options of a tool. */
const OPTION_BUTTON =
  "shrink-0 px-3 h-9 pointer-coarse:h-11 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800";

type Tool = "select" | "pan" | "text" | "draw" | "whiteout";

const COLORS = [
  { id: "black", value: "#1a1a1a", label: "Black" },
  { id: "blue", value: "#2563eb", label: "Blue" },
  { id: "red", value: "#dc2626", label: "Red" },
] as const;

/** Pen colors of the signature pad: what people sign with. */
const SIGNATURE_COLORS = COLORS.filter((c) => c.id !== "red");

/** Whiteout fills: cover-with-paper white, redaction-style black. */
const WHITEOUT_COLORS = [
  { id: "white", value: "#ffffff", label: "White" },
  { id: "black", value: "#000000", label: "Black" },
] as const;

/** Fractions of min(contentW, contentH) — rotation-invariant (see lib docstring). */
const TEXT_SIZES = [
  { id: "sm", label: "S", value: 0.02 },
  { id: "md", label: "M", value: 0.03 },
  { id: "lg", label: "L", value: 0.045 },
] as const;

/**
 * Continuous text-size range for the slider, same units as the presets.
 * The UI displays `fraction × 1000` as a friendly unitless number (S/M/L
 * = 20/30/45), so the slider runs 8 ("really small") to 120 ("really
 * big").
 */
const TEXT_SIZE_MIN = 0.008;
const TEXT_SIZE_MAX = 0.12;

/**
 * UI number ⇄ internal fraction for the size sliders. Clamping to each
 * control's own range happens in the appliers, not here.
 */
const sizeToSliderValue = (size: number) => Math.round(size * 1000);
const sliderValueToSize = (v: number) => v / 1000;

const INK_WIDTHS = [
  { id: "sm", label: "S", value: 0.004 },
  { id: "md", label: "M", value: 0.008 },
  { id: "lg", label: "L", value: 0.014 },
] as const;

/**
 * Continuous pen-width range (slider shows 1-40; S/M/L = 4/8/14). Only for
 * what the user picks: when ink gets smaller or larger, the pen goes with it,
 * and `inkLineWidth` sees to it that the line can still be seen.
 */
const INK_WIDTH_MIN = 0.001;
const INK_WIDTH_MAX = 0.04;
const clampInkWidth = (width: number) =>
  Math.min(INK_WIDTH_MAX, Math.max(INK_WIDTH_MIN, width));

/**
 * A pointer that travels further than this between down and up is a drag or
 * an aborted pinch, not a tap.
 */
const TAP_MAX_MOVEMENT_PX = 8;
/** The same for a mouse or pen where a short drag is worth something. */
const EXACT_TAP_MAX_MOVEMENT_PX = 2;

/**
 * Minimum spacing between recorded ink samples, in screen pixels, so a
 * zoomed-in stroke keeps its detail. Below this, pointer jitter dominates
 * and the smoothed curve picks up wobble.
 */
const MIN_INK_SAMPLE_PX = 2;

/** Width of the invisible grab area over a stroke, in screen pixels. */
const INK_HIT_PX = { coarse: 24, fine: 12 };

/** Size of the invisible grab area around a resize handle. */
const HANDLE_HIT_PX = { coarse: 44, fine: 24 };

/**
 * Sides shorter than this get no edge handle, only the corners. Ink that is
 * shorter gets no handles at all: they would cover it, and it could not be
 * moved.
 */
const MIN_EDGE_HANDLE_SIDE_PX = 40;

function genAnnotationId(): string {
  return `ann-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
}

// ---------------------------------------------------------------------------
// Resize handles (whiteout boxes + the text draft)
//
// Standard 8-dot resize: corners scale both axes, edge midpoints scale one.
// All the math runs in display space (what the user sees), converting back
// to upright space only on commit.
// ---------------------------------------------------------------------------

type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

/** Handle id, position as a fraction of the box, and its resize cursor. */
const RESIZE_HANDLES: {
  h: ResizeHandle;
  x: number;
  y: number;
  cursor: string;
}[] = [
  { h: "nw", x: 0, y: 0, cursor: "nwse-resize" },
  { h: "n", x: 0.5, y: 0, cursor: "ns-resize" },
  { h: "ne", x: 1, y: 0, cursor: "nesw-resize" },
  { h: "e", x: 1, y: 0.5, cursor: "ew-resize" },
  { h: "se", x: 1, y: 1, cursor: "nwse-resize" },
  { h: "s", x: 0.5, y: 1, cursor: "ns-resize" },
  { h: "sw", x: 0, y: 1, cursor: "nesw-resize" },
  { h: "w", x: 0, y: 0.5, cursor: "ew-resize" },
];

/** What the arrow keys do, as a direction in display space. */
const ARROW_KEYS: Record<string, NormPoint | undefined> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

/** How far one press of an arrow key goes, as a fraction of the page. */
const ARROW_STEP = 0.01;

/** How far the zoom buttons and an arrow key of the Move tool go. */
const ZOOM_STEP = 1.5;
const PAN_STEP = 0.2;

/** How to use each tool without a mouse, read out when the page has focus. */
const KEYBOARD_HINTS: Record<Tool, string> = {
  select:
    "Enter selects the next edit. The arrow keys move it, and with Shift they resize a whiteout or drawing. Delete removes it.",
  pan: "The arrow keys move around the page while it is zoomed in. Plus and minus zoom.",
  text: "Enter adds a text box. Escape finishes it, and the arrow keys then move it.",
  draw: "Drawing needs a mouse, pen or finger. To sign without one, type your name with the Text tool.",
  whiteout: "Enter adds a whiteout. The arrow keys then move it, and with Shift they resize it.",
};

/**
 * Apply a handle drag of (dx, dy) to `start`, clamped to the page and to a
 * minimum size. Edge handles only touch their own axis, so e.g. dragging
 * the east dot never changes the height.
 */
function resizeRect(
  start: NormRect,
  handle: ResizeHandle,
  dx: number,
  dy: number
): NormRect {
  let x0 = start.x;
  let y0 = start.y;
  let x1 = start.x + start.w;
  let y1 = start.y + start.h;
  if (handle.includes("w")) {
    x0 = Math.min(Math.max(0, x0 + dx), x1 - MIN_WHITEOUT_RESIZE);
  }
  if (handle.includes("e")) {
    x1 = Math.max(Math.min(1, x1 + dx), x0 + MIN_WHITEOUT_RESIZE);
  }
  if (handle.includes("n")) {
    y0 = Math.min(Math.max(0, y0 + dy), y1 - MIN_WHITEOUT_RESIZE);
  }
  if (handle.includes("s")) {
    y1 = Math.max(Math.min(1, y1 + dy), y0 + MIN_WHITEOUT_RESIZE);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Rotate a pixel delta CW by a 90°-multiple — maps pointer movement between
 * display axes and a rotated text draft's local axes (screen coords, y down).
 */
function rotateDelta(
  dx: number,
  dy: number,
  angle: TextAnnotation["angle"]
): { dx: number; dy: number } {
  switch (angle) {
    case 90:
      return { dx: -dy, dy: dx };
    case 180:
      return { dx: -dx, dy: -dy };
    case 270:
      return { dx: dy, dy: -dx };
    default:
      return { dx, dy };
  }
}

/** Where a pointer is in the window. */
type ClientPoint = { clientX: number; clientY: number };

/** The one pointer gesture in progress on the page (display space). */
type Gesture = { pointerId: number; from: ClientPoint } & (
  | { kind: "pan"; panX: number; panY: number }
  | { kind: "tap" }
  | {
      kind: "ink";
      points: NormPoint[];
      /** Client position of the last recorded point. */
      lastX: number;
      lastY: number;
    }
  | { kind: "whiteout"; start: NormPoint; rect: NormRect }
  | { kind: "move"; id: string; start: NormPoint; dx: number; dy: number }
  | {
      kind: "resize";
      id: string;
      handle: ResizeHandle;
      startP: NormPoint;
      startRect: NormRect;
      rect: NormRect;
      /** Ink keeps its shape, a whiteout can be stretched. */
      keepShape: boolean;
    }
  | {
      kind: "textBox";
      handle: ResizeHandle;
      startP: NormPoint;
      /** The draft as it was when the drag started. */
      startDraft: TextDraft;
      /** Textarea px size when the drag started. */
      startW: number;
      startH: number;
    }
);

/** What the next tap on the page puts in its place. */
type TapTarget =
  | { kind: "move"; id: string }
  | { kind: "resize"; id: string; handle: ResizeHandle }
  /** The first corner of a new whiteout (display space). */
  | { kind: "corner"; start: NormPoint };

/** The part of a gesture that is drawn while it runs. */
type LiveShape =
  | { kind: "ink"; points: NormPoint[] }
  | { kind: "whiteout"; rect: NormRect }
  | { kind: "move"; id: string; dx: number; dy: number }
  | { kind: "resize"; id: string; from: NormRect; rect: NormRect };

/** How a stroke is drawn differently while it is moved or scaled. */
type InkTransform = { id: string; dx: number; dy: number; scale: number };

function inkTransform(live: LiveShape): InkTransform | null {
  if (live.kind === "move") {
    return { id: live.id, dx: live.dx, dy: live.dy, scale: 1 };
  }
  if (live.kind !== "resize") return null;
  const { id, from, rect } = live;
  const scale = rect.w / from.w;
  return {
    id,
    dx: rect.x - from.x * scale,
    dy: rect.y - from.y * scale,
    scale,
  };
}

function liveShape(g: Gesture | null): LiveShape | null {
  switch (g?.kind) {
    case "ink":
      return { kind: "ink", points: [...g.points] };
    case "whiteout":
      return { kind: "whiteout", rect: g.rect };
    case "move":
      return { kind: "move", id: g.id, dx: g.dx, dy: g.dy };
    case "resize":
      return { kind: "resize", id: g.id, from: g.startRect, rect: g.rect };
    default:
      return null;
  }
}

/** In-progress text edit: not committed until blur / Escape / close. */
type TextDraft = {
  id: string;
  /** True when the annotation doesn't exist in `annotations` yet. */
  isNew: boolean;
  value: string;
  /** Anchor in upright space (fixed at creation / taken from the annotation). */
  x: number;
  y: number;
  size: number;
  color: string;
  angle: TextAnnotation["angle"];
  /**
   * Explicit box size set by the resize handles, as fractions of the
   * stage layout (display space) — zoom-bake safe. Unset until the user
   * grabs a handle; the textarea then falls back to its CSS min sizes.
   * Draft-only: the committed annotation has no box, only line breaks where
   * the box had them (`wrapText`).
   */
  boxW?: number;
  boxH?: number;
};

/**
 * Per-page fine-grained edit history. Owned by `PdfEditor` (keyed by page
 * id) so it survives the editor being closed and reopened — reopening a
 * page always lets the user step back through every past edit. The editor
 * mutates the arrays in place and re-renders via a local version counter.
 */
export type PageAnnotationHistory = {
  past: PageAnnotation[][];
  future: PageAnnotation[][];
};

// The history store has ref semantics — in-place mutation is the point
// (it must outlive the component). The helpers live at module level
// because the React Compiler rightly forbids mutating props directly in
// component scope.

/** Record `base` as a new past entry; any redo branch dies. */
function historyRecord(
  h: PageAnnotationHistory,
  base: PageAnnotation[]
): void {
  h.past.push(base);
  h.future.length = 0;
}

/** Pop the previous state, filing `current` for redo. Null when empty. */
function historyPopUndo(
  h: PageAnnotationHistory,
  current: PageAnnotation[]
): PageAnnotation[] | null {
  const prev = h.past.pop();
  if (!prev) return null;
  h.future.push(current);
  return prev;
}

/** Pop the next state, filing `current` for undo. Null when empty. */
function historyPopRedo(
  h: PageAnnotationHistory,
  current: PageAnnotation[]
): PageAnnotation[] | null {
  const next = h.future.pop();
  if (!next) return null;
  h.past.push(current);
  return next;
}

/** Whether somebody who covers something was told that it stays in the file. */
let isCoverHintShown = false;
const COVER_HINT =
  "What is underneath stays in the downloaded file, unless you turn on \"Remove hidden content\" under Options.";

/** `message`, the first time with the hint. */
function withCoverHint(message: string): string {
  if (isCoverHintShown) return message;
  isCoverHintShown = true;
  return `${message} ${COVER_HINT}`.trim();
}

/** Border and padding of the box a text is typed in, in px. */
const TEXT_BOX_EDGE = { x: 3, y: 1 };
const TEXT_BOX_PLACEHOLDER = "Type here…";

/** Keep the lines as they are in the box: saved text has no width. */
function wrapLikeBox(text: string, box: HTMLTextAreaElement | null): string {
  const width = (box?.offsetWidth ?? 0) - 2 * TEXT_BOX_EDGE.x;
  if (!box || width <= 0) return text;
  const fontPx = parseFloat(box.style.fontSize);
  return wrapText(text, width, (line) => textWidth(line, fontPx));
}

const SIGNATURE_NOT_STORED =
  "Your browser did not store the signature. You can use it until you close this page.";

type Props = {
  page: PageItem;
  /** 1-based page number for the header label. */
  pageNumber: number;
  /** Renders the page bitmap; called once when the editor opens. */
  loadImage: () => Promise<EditorPageImage>;
  /**
   * Re-render a crop of the page (display space, normalized) at
   * `pixelWidth` bitmap width — used to keep PDF text sharp under
   * pinch-zoom. Resolves null for sources with no sharper representation
   * (images, blanks).
   */
  renderRegion: (crop: NormRect, pixelWidth: number) => Promise<string | null>;
  /** Persistent per-page undo/redo stacks (see `PageAnnotationHistory`). */
  history: PageAnnotationHistory;
  /** Whether the download leaves out what a whiteout covers. */
  removeHidden?: boolean;
  /**
   * Called when an open text box begins to hold something that is not in the
   * edits yet, with a function for the edits as they would be with it. Called
   * with null once there is nothing left to lose.
   */
  onUnsavedText?: (withText: (() => PageAnnotation[]) | null) => void;
  onChangeAnnotations: (
    annotations: PageAnnotation[],
    opts: { record: boolean }
  ) => void;
  onClose: () => void;
};

export function PageAnnotationEditor({
  page,
  pageNumber,
  loadImage,
  renderRegion,
  history,
  removeHidden = true,
  onUnsavedText,
  onChangeAnnotations,
  onClose,
}: Props) {
  const rotation = page.rotation;
  const annotations = page.annotations;

  const [image, setImage] = useState<EditorPageImage | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tool, setTool] = useState<Tool>("draw");
  const [color, setColor] = useState<string>(COLORS[0].value);
  /** Last freely-chosen pen/text color — shown as the palette's 4th swatch. */
  const [customColor, setCustomColor] = useState<string | null>(null);
  const [whiteoutColor, setWhiteoutColor] = useState<string>(
    WHITEOUT_COLORS[0].value
  );
  /** Last freely-chosen whiteout fill — the whiteout palette's 3rd swatch. */
  const [customWhiteoutColor, setCustomWhiteoutColor] = useState<
    string | null
  >(null);
  /** Which palette an armed eyedropper feeds; null = inactive. */
  const [eyedropper, setEyedropper] = useState<"ink" | "whiteout" | null>(
    null
  );
  const [textSize, setTextSize] = useState<number>(TEXT_SIZES[1].value);
  const [inkWidth, setInkWidth] = useState<number>(INK_WIDTHS[1].value);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  /** The running gesture, always current. See `Gesture`. */
  const gestureRef = useRef<Gesture | null>(null);
  /** What is on screen of the running gesture; lags by up to a frame. */
  const [live, setLive] = useState<LiveShape | null>(null);
  const liveFrameRef = useRef<number | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  const [tapFor, setTapFor] = useState<TapTarget | null>(null);
  /** Only as long as the tool and the selection it was meant for stay. */
  const tapTarget =
    tapFor &&
    (tapFor.kind === "corner"
      ? tool === "whiteout"
      : tool === "select" && tapFor.id === selectedId)
      ? tapFor
      : null;
  /** A finger needs larger grab areas than a mouse. */
  const [coarsePointer] = useState(
    () => window.matchMedia("(pointer: coarse)").matches
  );

  // Fine-grained per-page history. The stacks live in the parent-owned
  // `history` object so they survive close/reopen; this version counter
  // just forces a re-render (button disabled states) after mutations.
  // Not a `useCallback` over a setter: the React Compiler gives up on this
  // whole component when the setter comes from `const [, set]`.
  const [, bumpHistory] = useReducer((v: number) => v + 1, 0);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);

  const annotationsRef = useRef(annotations);
  useEffect(() => {
    annotationsRef.current = annotations;
  }, [annotations]);

  const pushChange = useCallback(
    (next: PageAnnotation[], opts: { record: boolean }) => {
      // Set right away: undo or delete may follow in the same event.
      annotationsRef.current = next;
      onChangeAnnotations(next, opts);
    },
    [onChangeAnnotations]
  );

  /**
   * Annotations as they were before a live size / color preview started;
   * null when none is running.
   */
  const previewBaseRef = useRef<PageAnnotation[] | null>(null);

  /** End a live preview: everything since its start is one undo step. */
  const settlePreview = useCallback(() => {
    const base = previewBaseRef.current;
    if (!base) return;
    previewBaseRef.current = null;
    historyRecord(history, base);
    bumpHistory();
  }, [history, bumpHistory]);

  /** Commit a completed gesture: pushes local history + the parent update. */
  const commit = useCallback(
    (next: PageAnnotation[]) => {
      settlePreview();
      historyRecord(history, annotationsRef.current);
      bumpHistory();
      pushChange(next, { record: true });
    },
    [history, bumpHistory, pushChange, settlePreview]
  );

  // -------------------------------------------------------------------------
  // Text draft lifecycle
  // -------------------------------------------------------------------------

  const textDraftRef = useRef<TextDraft | null>(null);
  useEffect(() => {
    textDraftRef.current = textDraft;
  }, [textDraft]);

  // ---------------------------------------------------------------------
  // Transient toast + "were you trying to edit existing text?" heuristic
  //
  // With the Text tool, tapping committed text just opens a fresh empty
  // draft on top of it — users who want to edit what they wrote keep
  // tapping and nothing happens. Two consecutive ABANDONED empty drafts
  // (opened, never typed in) is that signal; a fading toast points them
  // at the Select tool. Typing anything, or editing an existing box,
  // resets the streak.
  // ---------------------------------------------------------------------

  // Message + visibility are separate so the text stays in the DOM while
  // the opacity transition fades it out.
  const [toastMsg, setToastMsg] = useState("");
  const [toastVisible, setToastVisible] = useState(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = useCallback((message: string) => {
    setToastMsg((shown) => nextSpoken(shown, message));
    setToastVisible(true);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    // A long message needs more time to read.
    const shownMs = Math.max(4500, message.length * 70);
    toastTimerRef.current = setTimeout(() => setToastVisible(false), shownMs);
  }, []);
  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  /** Consecutive new text drafts abandoned without typing. */
  const emptyDraftStreakRef = useRef(0);

  /** Help overlay explaining every tool; Escape closes it first. */
  const [showHelp, setShowHelp] = useState(false);
  const showHelpRef = useRef(showHelp);
  useEffect(() => {
    showHelpRef.current = showHelp;
  }, [showHelp]);

  /** For people who don't see what happened. The toast is for everybody. */
  const [spoken, setSpoken] = useState("");
  const say = useCallback(
    (message: string) => setSpoken((shown) => nextSpoken(shown, message)),
    []
  );

  /** The text box opened with Enter. Escape hands it to the arrow keys. */
  const keyboardDraftIdRef = useRef<string | null>(null);

  /**
   * Fold the open text draft into the committed annotations. Empty text
   * discards a new draft or deletes the existing annotation being edited.
   */
  const commitTextDraft = useCallback(() => {
    const draft = textDraftRef.current;
    if (!draft) return;
    // Null the ref synchronously — blur and a toolbar click can both call
    // this in the same tick, and the state-mirroring effect runs too late
    // to stop the second call from double-committing.
    textDraftRef.current = null;
    keyboardDraftIdRef.current = null;
    setTextDraft(null);
    const current = annotationsRef.current;
    const trimmed = cleanText(draft.value).trimEnd();
    const text = wrapLikeBox(trimmed, textareaRef.current);
    if (draft.isNew) {
      if (trimmed.length === 0) {
        // Abandoned untouched — probably a failed attempt to tap
        // something that's already on the page.
        emptyDraftStreakRef.current += 1;
        if (emptyDraftStreakRef.current >= 2) {
          emptyDraftStreakRef.current = 0;
          showToast(
            "Trying to edit text you already added? Switch to the Select tool, then tap the text."
          );
        }
        return;
      }
      emptyDraftStreakRef.current = 0;
      const ann: TextAnnotation = {
        id: draft.id,
        kind: "text",
        x: draft.x,
        y: draft.y,
        text,
        size: draft.size,
        color: draft.color,
        angle: draft.angle,
      };
      commit([...current, ann]);
      return;
    }
    emptyDraftStreakRef.current = 0;
    const existing = current.find(
      (a): a is TextAnnotation => a.id === draft.id && a.kind === "text"
    );
    if (!existing) return;
    if (trimmed.length === 0) {
      setSelectedId(null);
      say(`${annotationName(existing)} deleted.`);
      commit(current.filter((a) => a.id !== draft.id));
      return;
    }
    // Resizing the box to the left or top moves the text. The tolerance
    // hides rounding from the trip through display space.
    const moved =
      Math.abs(draft.x - existing.x) > 1e-6 ||
      Math.abs(draft.y - existing.y) > 1e-6;
    if (
      trimmed === existing.text &&
      (draft.boxW == null || text === trimmed) &&
      draft.size === existing.size &&
      draft.color === existing.color &&
      !moved
    ) {
      return;
    }
    const next: TextAnnotation = {
      ...existing,
      text,
      size: draft.size,
      color: draft.color,
      ...(moved ? { x: draft.x, y: draft.y } : {}),
    };
    commit(current.map((a) => (a.id === draft.id ? next : a)));
  }, [commit, showToast, say]);

  // Said to the main screen, which asks before the tab is closed.
  const editedText = annotations.find((a) => a.id === textDraft?.id);
  const savedText = editedText?.kind === "text" ? editedText.text : "";
  const hasUnsavedText =
    textDraft !== null && cleanText(textDraft.value).trimEnd() !== savedText;
  const editsWithText = (): PageAnnotation[] => {
    const draft = textDraftRef.current;
    const current = annotationsRef.current;
    const trimmed = cleanText(draft?.value ?? "").trimEnd();
    if (!draft) return current;
    // Closing an emptied box deletes its text.
    if (!trimmed) return current.filter((a) => a.id !== draft.id);
    const { id, x, y, size, color, angle } = draft;
    const text = wrapLikeBox(trimmed, textareaRef.current);
    const edit: TextAnnotation = { id, kind: "text", x, y, text, size, color, angle };
    return draft.isNew ? [...current, edit] : current.map((a) => (a.id === id ? edit : a));
  };
  const tellUnsavedText = useEffectEvent((hasUnsaved: boolean) =>
    onUnsavedText?.(hasUnsaved ? editsWithText : null)
  );
  useEffect(() => {
    if (!hasUnsavedText) return;
    tellUnsavedText(true);
    return () => tellUnsavedText(false);
  }, [hasUnsavedText]);

  const commitTextDraftRef = useRef(commitTextDraft);
  useEffect(() => {
    commitTextDraftRef.current = commitTextDraft;
  }, [commitTextDraft]);

  // Undo, redo, clear and delete all act on the saved edits, so an open
  // text box is saved (or, when it is the thing deleted, closed) first.

  const localUndo = useCallback(() => {
    commitTextDraftRef.current();
    settlePreview();
    const prev = historyPopUndo(history, annotationsRef.current);
    if (!prev) return;
    bumpHistory();
    setSelectedId(null);
    // `record: true`: an undo of a previous session's edit is this
    // session's first change and must be capturable by the toolbar Undo.
    pushChange(prev, { record: true });
    say("Undone.");
  }, [history, bumpHistory, pushChange, settlePreview, say]);

  const localRedo = useCallback(() => {
    commitTextDraftRef.current();
    settlePreview();
    const next = historyPopRedo(history, annotationsRef.current);
    if (!next) return;
    bumpHistory();
    setSelectedId(null);
    pushChange(next, { record: true });
    say("Redone.");
  }, [history, bumpHistory, pushChange, settlePreview, say]);

  const deleteSelected = useCallback(() => {
    const id = selectedIdRef.current;
    if (!id) return;
    if (textDraftRef.current?.id === id) {
      textDraftRef.current = null;
      setTextDraft(null);
    } else {
      commitTextDraftRef.current();
    }
    setSelectedId(null);
    const ann = annotationsRef.current.find((a) => a.id === id);
    if (!ann) return;
    say(`${annotationName(ann)} deleted.`);
    commit(annotationsRef.current.filter((a) => a.id !== id));
  }, [commit, say]);

  // -------------------------------------------------------------------------
  // Signature: draw one on the pad or save a stroke, place it on any page
  //
  // "New signature" (Draw tool) opens the pad. "Save as signature" (Select
  // tool, ink selected) stores the stroke shape-normalized in localStorage;
  // "Insert signature" (Draw tool) stamps the stored one. Both land in the
  // middle of what is visible, upright in *display* space so they always
  // read correctly regardless of page rotation, and are handed to the
  // Select tool for positioning. See `src/lib/signature.ts`.
  // -------------------------------------------------------------------------

  // Lazy read is safe: the whole editor renders with ssr:false.
  const [savedSignature, setSavedSignature] = useState(() =>
    loadSavedSignature()
  );
  /** Transient "Saved" confirmation on the save button. */
  const [signatureJustSaved, setSignatureJustSaved] = useState(false);
  const signatureFlashRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  useEffect(() => {
    return () => {
      if (signatureFlashRef.current) clearTimeout(signatureFlashRef.current);
    };
  }, []);

  const [signaturePadOpen, setSignaturePadOpen] = useState(false);
  /** A drawing the pad was closed with. Gone when the editor is closed. */
  const [padDrawing, setPadDrawing] = useState<PadDrawing | null>(null);

  /** False: the browser refused, it only lasts until the page is closed. */
  const saveSignature = (sig: SavedSignature) => {
    setSavedSignature(sig);
    return storeSavedSignature(sig);
  };

  const saveSelectedAsSignature = () => {
    const ann = annotationsRef.current.find(
      (a): a is InkAnnotation =>
        a.id === selectedIdRef.current && a.kind === "ink"
    );
    if (!ann || !image) return;
    const sig = signatureFromInk(
      ann.points,
      ann.width,
      ann.color,
      image.uprightWidth,
      image.uprightHeight,
      ann.starts
    );
    if (!sig) return;
    if (signatureFlashRef.current) clearTimeout(signatureFlashRef.current);
    if (!saveSignature(sig)) {
      setSignatureJustSaved(false);
      showToast(SIGNATURE_NOT_STORED);
      return;
    }
    setSignatureJustSaved(true);
    signatureFlashRef.current = setTimeout(
      () => setSignatureJustSaved(false),
      1500
    );
  };

  /** For buttons that disappear when they are pressed. */
  const andKeepFocus = (action: () => void) => {
    action(); // first, or an open text box is saved as a step of its own
    dialogRef.current?.focus({ preventScroll: true });
  };

  /** Returns what to tell the user. */
  const forgetSignature = () => {
    setSavedSignature(null);
    return storeSavedSignature(null)
      ? "Signature removed from this device."
      : "Your browser did not remove the stored signature. It may come back after you reload this page.";
  };

  const insertSignature = (sig: SavedSignature) => {
    if (!layout) return;
    commitTextDraftRef.current();
    const placed = placeSignature(sig, layout.w, layout.h, partInView());
    const ann: InkAnnotation = {
      id: genAnnotationId(),
      kind: "ink",
      points: placed.points.map((p) => displayPointToUpright(p, rotation)),
      ...(sig.starts ? { starts: sig.starts } : {}),
      width: Math.min(INK_WIDTH_MAX, placed.widthFrac),
      color: sig.color,
    };
    commit([...annotationsRef.current, ann]);
    // Hand straight to Select so the user can drag it into position.
    setTool("select");
    setEyedropper(null);
    setSelectedId(ann.id);
    setInkWidth(clampInkWidth(ann.width));
    // It is hardly ever right in the middle of the page.
    setTapFor({ kind: "move", id: ann.id });
    showToast(
      "Signature added. Tap where it should go, or drag it. Drag a corner to resize it."
    );
  };

  const placeDrawnSignature = (sig: SavedSignature, save: boolean) => {
    // First, because nothing behind an open dialog takes the focus or is read
    // out.
    flushSync(() => setSignaturePadOpen(false));
    setPadDrawing(null);
    insertSignature(sig);
    // From there the arrow keys move it.
    stageRef.current?.focus({ preventScroll: true });
    if (save && !saveSignature(sig)) showToast(SIGNATURE_NOT_STORED);
  };

  // -------------------------------------------------------------------------
  // Text size (presets + slider)
  //
  // One value drives three targets: the next text box (`textSize`), the
  // open text draft, and — with the Select tool — the currently selected
  // text annotation. For the selected annotation the slider previews live
  // (`commit: false`, no history) and commits once on release against the
  // pre-drag annotations, so a whole drag is a single in-editor undo step
  // (same pattern as the grid's margin slider).
  // -------------------------------------------------------------------------

  /** The selected annotation, when it is a text box. */
  const selectedTextAnnotation = annotations.find(
    (a): a is TextAnnotation => a.kind === "text" && a.id === selectedId
  ) ?? null;

  /** The selected annotation, when it is an ink stroke. */
  const selectedInkAnnotation = annotations.find(
    (a): a is InkAnnotation => a.kind === "ink" && a.id === selectedId
  ) ?? null;

  /** The selected annotation, when it is a whiteout box. */
  const selectedWhiteoutAnnotation = annotations.find(
    (a): a is WhiteoutAnnotation =>
      a.kind === "whiteout" && a.id === selectedId
  ) ?? null;

  /**
   * Apply a restyle of the selected annotation. `commit: false` previews
   * it live, `commit: true` ends the preview. The first step already makes
   * the session's grid undo entry, which must hold the unchanged page.
   */
  const pushRestyle = (next: PageAnnotation[], opts: { commit: boolean }) => {
    if (!previewBaseRef.current) {
      previewBaseRef.current = annotationsRef.current;
    }
    pushChange(next, { record: true });
    if (opts.commit) settlePreview();
  };

  /**
   * Resize the selected annotation of `kind` (text `size` / ink `width`).
   * `commit: false` previews live without history; `commit: true` records
   * one history entry against the pre-drag annotations, so a whole slider
   * drag is a single undo step. No-op commits (release + blur both fire)
   * are skipped so they don't burn undo entries.
   */
  const applySizeToSelected = (kind: "text" | "ink", clamped: number, opts: { commit: boolean }) => {
    const selId = selectedIdRef.current;
    const target = annotationsRef.current.find(
      (a) => a.id === selId && a.kind === kind
    );
    if (!target) return;
    const current =
      target.kind === "text"
        ? target.size
        : target.kind === "ink"
          ? target.width
          : NaN;
    if (opts.commit && !previewBaseRef.current && current === clamped) {
      return;
    }
    const next = annotationsRef.current.map((a) => {
      if (a.id !== selId) return a;
      if (a.kind === "text") return { ...a, size: clamped };
      if (a.kind === "ink") return { ...a, width: clamped };
      return a;
    });
    pushRestyle(next, opts);
  };

  const applyTextSize = (size: number, opts: { commit: boolean }) => {
    const clamped = Math.min(TEXT_SIZE_MAX, Math.max(TEXT_SIZE_MIN, size));
    setTextSize(clamped);
    if (textDraftRef.current) {
      // The draft carries its own size and commits as one unit later.
      setTextDraft((d) => (d ? { ...d, size: clamped } : d));
      return;
    }
    applySizeToSelected("text", clamped, opts);
  };

  const applyInkWidth = (width: number, opts: { commit: boolean }) => {
    const clamped = clampInkWidth(width);
    setInkWidth(clamped);
    applySizeToSelected("ink", clamped, opts);
  };

  // -------------------------------------------------------------------------
  // Pointer gesture core: one gesture, one owning pointer
  // -------------------------------------------------------------------------

  /** Forget the running gesture and take its preview off the screen. */
  const clearGesture = () => {
    gestureRef.current = null;
    if (liveFrameRef.current !== null) {
      cancelAnimationFrame(liveFrameRef.current);
      liveFrameRef.current = null;
    }
    setLive(null);
  };

  /** Redraw the running gesture, at most once per animation frame. */
  const drawLiveSoon = () => {
    if (liveFrameRef.current !== null) return;
    liveFrameRef.current = requestAnimationFrame(() => {
      liveFrameRef.current = null;
      setLive(liveShape(gestureRef.current));
    });
  };
  useEffect(() => {
    return () => {
      if (liveFrameRef.current !== null) {
        cancelAnimationFrame(liveFrameRef.current);
      }
    };
  }, []);

  const commitInk = (points: NormPoint[]) => {
    commit([
      ...annotationsRef.current,
      {
        id: genAnnotationId(),
        kind: "ink",
        points: points.map((p) => displayPointToUpright(p, rotation)),
        width: inkWidth,
        color,
      },
    ]);
  };

  /**
   * Abort the running gesture, if any: the page goes back to how it was.
   * `keepInk` saves a stroke the system interrupted. A lone dot is not
   * kept, it is a touch that never became a stroke.
   */
  const cancelGesture = (opts: { keepInk: boolean }) => {
    const g = gestureRef.current;
    if (!g) return;
    clearGesture();
    if (g.kind === "ink" && opts.keepInk && g.points.length > 1) {
      commitInk(g.points);
    } else if (g.kind === "textBox") {
      const { id, x, y, boxW, boxH } = g.startDraft;
      setTextDraft((d) => (d?.id === id ? { ...d, x, y, boxW, boxH } : d));
    }
  };

  /**
   * Switch the active tool. Any selection is dropped — a selected item's
   * controls (Delete, size, color) belong to the Select tool and must not
   * linger once another tool is active. An open text draft is committed
   * by the editing tools but kept alive by Pan and Text (pure navigation
   * / more typing, respectively) — matching the stage's own behavior.
   */
  const switchTool = (next: Tool) => {
    if (next === tool) return;
    cancelGesture({ keepInk: true });
    settlePreview();
    if (next === "select" || next === "draw" || next === "whiteout") {
      commitTextDraftRef.current();
    }
    // Reaching for another tool means the user found their way — don't
    // let a stale abandoned-draft streak fire the hint later.
    emptyDraftStreakRef.current = 0;
    setSelectedId(null);
    setEyedropper(null);
    setTapFor(null);
    setTool(next);
  };

  /**
   * Recolor the selected annotation (any kind). Same preview/commit
   * contract as `applySizeToSelected`: `commit: false` previews live
   * (the native color picker fires per drag step), `commit: true`
   * records one history entry against the pre-preview annotations, so a
   * whole picker session is a single undo step.
   */
  const applyColorToSelected = (hex: string, opts: { commit: boolean }) => {
    const selId = selectedIdRef.current;
    const target = annotationsRef.current.find((a) => a.id === selId);
    if (!target) return;
    const current =
      target.kind === "whiteout" ? (target.color ?? "#ffffff") : target.color;
    if (opts.commit && !previewBaseRef.current && current === hex) return;
    const next = annotationsRef.current.map((a) =>
      a.id === selId ? { ...a, color: hex } : a
    );
    pushRestyle(next, opts);
  };

  /**
   * Set the pen/text color: applies to the next stroke / text box, to
   * the open text draft (which carries its own color and commits as one
   * unit), and — with the Select tool — to the selected annotation.
   * Off-palette picks become the reusable custom swatch.
   */
  const applyColor = (hex: string, opts: { commit: boolean }) => {
    setColor(hex);
    if (!COLORS.some((c) => c.value === hex)) setCustomColor(hex);
    if (textDraftRef.current) {
      setTextDraft((d) => (d ? { ...d, color: hex } : d));
      return;
    }
    if (tool === "select") applyColorToSelected(hex, opts);
  };

  /**
   * Set the whiteout fill: the next box, or — with the Select tool — the
   * selected whiteout.
   */
  const applyWhiteoutColor = (hex: string, opts: { commit: boolean }) => {
    setWhiteoutColor(hex);
    if (!WHITEOUT_COLORS.some((c) => c.value === hex)) {
      setCustomWhiteoutColor(hex);
    }
    if (tool === "select") applyColorToSelected(hex, opts);
  };

  const clearAllEdits = () => {
    commitTextDraftRef.current();
    setSelectedId(null);
    if (annotationsRef.current.length === 0) return;
    commit([]);
    say("All edits of this page removed.");
  };

  /** Commit any pending text, then close. Used by Done / backdrop / Escape. */
  const finishGestureRef = useRef(() => {});
  useEffect(() => {
    finishGestureRef.current = () => cancelGesture({ keepInk: true });
  });

  const handleClose = useCallback(() => {
    finishGestureRef.current();
    commitTextDraftRef.current();
    settlePreview();
    onClose();
  }, [onClose, settlePreview]);
  useBackToClose(handleClose);

  // -------------------------------------------------------------------------
  // Image loading + stage sizing
  // -------------------------------------------------------------------------

  const loadImageRef = useRef(loadImage);
  useEffect(() => {
    loadImageRef.current = loadImage;
  }, [loadImage]);

  useEffect(() => {
    let cancelled = false;
    void loadImageRef.current()
      .then((img) => {
        if (!cancelled) setImage(img);
      })
      .catch((e: unknown) => {
        console.error("Failed to render page for editing", e);
        if (!cancelled) {
          setLoadError(userMessage(e, "Failed to render the page"));
        }
      });
    return () => {
      cancelled = true;
    };
    // Intentionally mount-only: the page bitmap doesn't change while the
    // editor is open (annotations are overlaid as DOM/SVG, not baked here).
  }, []);

  /** How far the browser has to move text (`domTextShift`), known with the font. */
  const [textShift, setTextShift] = useState(domTextShift);
  useEffect(() => {
    let cancelled = false;
    void loadTextFont().then(() => {
      if (!cancelled) setTextShift(domTextShift());
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // -------------------------------------------------------------------------
  // Eyedropper: sample a color off the page — bitmap AND annotations
  //
  // The base bitmap is copied once into an *upright-space* canvas (the
  // display image un-rotated), so the user's annotations — stored in
  // upright coordinates — can be composited over it at sample time with
  // the same `drawAnnotationsUpright` routine the thumbnails and export
  // use. Tapping your own ink / text / whiteout therefore picks up its
  // color, e.g. to draw with a color used earlier.
  // -------------------------------------------------------------------------

  /** 2D context over a (downscaled) upright copy of the page bitmap. */
  const sampleCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  useEffect(() => {
    if (!image) return;
    let cancelled = false;
    const el = new Image();
    el.onload = () => {
      if (cancelled) return;
      // The bitmap is display-rotated; un-rotate it into upright space.
      const rotated90 = rotation % 180 !== 0;
      const upW = rotated90 ? el.height : el.width;
      const upH = rotated90 ? el.width : el.height;
      // Color picking doesn't need full resolution — cap the copy.
      const scale = Math.min(1, 1600 / Math.max(upW, upH));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(upW * scale));
      canvas.height = Math.max(1, Math.round(upH * scale));
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      // Composite over white first: transparent bitmap regions must sample
      // as the white "paper" the user sees, not as black.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.scale(scale, scale);
      // Inverse of the display rotation (verified against
      // `displayPointToUpright`: display (x,y) lands on the same upright
      // pixel the point transform produces).
      if (rotation === 90) {
        ctx.translate(0, upH);
        ctx.rotate(-Math.PI / 2);
      } else if (rotation === 180) {
        ctx.translate(upW, upH);
        ctx.rotate(Math.PI);
      } else if (rotation === 270) {
        ctx.translate(upW, 0);
        ctx.rotate(Math.PI / 2);
      }
      ctx.drawImage(el, 0, 0, el.width, el.height);
      ctx.restore();
      sampleCtxRef.current = ctx;
    };
    el.src = image.displayUrl;
    return () => {
      cancelled = true;
      sampleCtxRef.current = null;
    };
  }, [image, rotation]);

  /** Pixel color at a display-space point as `#rrggbb`; null while loading. */
  const samplePageColor = (p: NormPoint): string | null => {
    const base = sampleCtxRef.current;
    if (!base) return null;
    const w = base.canvas.width;
    const h = base.canvas.height;
    // Composite the current annotations over a scratch copy so they are
    // sampleable too. Per-tap cost only; the on-screen rendering (SVG /
    // DOM overlays) is untouched.
    let ctx = base;
    if (annotationsRef.current.length > 0) {
      const scratch = document.createElement("canvas");
      scratch.width = w;
      scratch.height = h;
      const sctx = scratch.getContext("2d", { willReadFrequently: true });
      if (sctx) {
        sctx.drawImage(base.canvas, 0, 0);
        drawAnnotationsUpright(sctx, annotationsRef.current, w, h);
        ctx = sctx;
      }
    }
    const up = displayPointToUpright(p, rotation);
    const x = Math.min(w - 1, Math.max(0, Math.floor(up.x * w)));
    const y = Math.min(h - 1, Math.max(0, Math.floor(up.y * h)));
    const d = ctx.getImageData(x, y, 1, 1).data;
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    return `#${hex(d[0])}${hex(d[1])}${hex(d[2])}`;
  };

  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  /** Top toolbar — text-draft blur into it must not commit the draft. */
  const toolbarRef = useRef<HTMLDivElement>(null);
  /** The row in it whose controls depend on the tool and the selection. */
  const optionsRowRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState<{
    w: number;
    h: number;
  } | null>(null);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () =>
      setContainerSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** Stage pixel size: display-space aspect fit inside the container. */
  const stage = useMemo(() => {
    if (!image || !containerSize) return null;
    const rotated90 = rotation % 180 !== 0;
    const dispW = rotated90 ? image.uprightHeight : image.uprightWidth;
    const dispH = rotated90 ? image.uprightWidth : image.uprightHeight;
    const scale = Math.min(containerSize.w / dispW, containerSize.h / dispH);
    return {
      w: Math.max(1, Math.floor(dispW * scale)),
      h: Math.max(1, Math.floor(dispH * scale)),
    };
  }, [image, containerSize, rotation]);

  /**
   * Zoom "baked" into the stage's real layout size. During a gesture the
   * wrapper scales with CSS transform (fast); once it settles the zoom is
   * folded into the layout instead and the transform returns to ~1.
   * Without this, Chrome keeps the whole stage rasterized at 1× and
   * upscales it — SVG strokes, text, and even focus rings go pixelated
   * when zoomed in.
   */
  const [bakedZoom, setBakedZoom] = useState(1);

  /** Actual layout pixel size of the stage (fit size × baked zoom). */
  const layoutW = stage ? Math.max(1, Math.round(stage.w * bakedZoom)) : 0;
  const layoutH = stage ? Math.max(1, Math.round(stage.h * bakedZoom)) : 0;
  const layout = stage ? { w: layoutW, h: layoutH } : null;
  const layoutMinDim = layout ? Math.min(layout.w, layout.h) : 0;

  // -------------------------------------------------------------------------
  // Pinch-to-zoom / pan
  //
  // Two touch pointers zoom and pan the stage instead of drawing: the
  // moment a second finger lands, any in-progress single-finger gesture is
  // discarded and tools stay suppressed until every finger lifts —
  // otherwise a pinch would leave a scribble behind. Trackpads get the
  // same via ctrl+wheel (how browsers report trackpad pinches).
  //
  // The transform lives on a wrapper around the stage; pointer→norm math
  // is unaffected because it reads the stage's live bounding rect, which
  // already includes the scale.
  // -------------------------------------------------------------------------

  // A receipt several metres long, or a banner, would stay a thin strip at 5x.
  // It gets as wide (or high) as the screen, but not larger than browsers draw.
  const maxZoom =
    stage && containerSize
      ? Math.max(
          5,
          Math.min(
            Math.max(containerSize.w / stage.w, containerSize.h / stage.h),
            16_000 / Math.max(stage.w, stage.h)
          )
        )
      : 5;
  const [view, setView] = useState({ zoom: 1, panX: 0, panY: 0 });
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  /** Live touch pointers over the stage container, by pointerId. */
  const activePointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{
    dist0: number;
    mid0: { x: number; y: number };
    zoom0: number;
    pan0: { x: number; y: number };
  } | null>(null);
  /** True from the second finger landing until all fingers lift. */
  const suppressToolsRef = useRef(false);
  /** The pen touching the page, if any. */
  const penIdRef = useRef<number | null>(null);
  /** When a pen was last lifted off the page. */
  const penEndRef = useRef(-Infinity);
  // On window: the pen can lift outside the stage area.
  useEffect(() => {
    const onEnd = (e: PointerEvent) => {
      if (e.pointerId !== penIdRef.current) return;
      penIdRef.current = null;
      penEndRef.current = performance.now();
    };
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    return () => {
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
  }, []);

  /**
   * Compute the view that keeps the content point under `anchor` (client
   * coords) fixed while zooming from `zoom0`/`pan0` to `zoom`. Uses the
   * container center as the transform origin (the stage is centered).
   */
  const anchoredView = useCallback(
    (
      anchor0: { x: number; y: number },
      anchor: { x: number; y: number },
      zoom0: number,
      pan0: { x: number; y: number },
      zoom: number
    ) => {
      const rect = containerRef.current!.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const contentX = (anchor0.x - cx - pan0.x) / zoom0;
      const contentY = (anchor0.y - cy - pan0.y) / zoom0;
      const s = stage ?? { w: rect.width, h: rect.height };
      return {
        zoom,
        panX: clampPan(anchor.x - cx - contentX * zoom, s.w, zoom),
        panY: clampPan(anchor.y - cy - contentY * zoom, s.h, zoom),
      };
    },
    [stage]
  );

  /**
   * Measure the pinch from here on. With three fingers the two that count
   * change when one is lifted, and the page must not jump.
   */
  const startPinch = () => {
    const [a, b] = [...activePointersRef.current.values()];
    pinchRef.current = b
      ? {
          dist0: Math.hypot(b.x - a.x, b.y - a.y) || 1,
          mid0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
          zoom0: viewRef.current.zoom,
          pan0: { x: viewRef.current.panX, y: viewRef.current.panY },
        }
      : null;
  };

  /** Where new things go: not off the screen when the page is zoomed in. */
  const partInView = () =>
    stage && containerSize
      ? visiblePart(viewRef.current, stage, containerSize)
      : undefined;

  const onContainerPointerDownCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pts = activePointersRef.current;
    if (e.pointerType === "pen") {
      penIdRef.current = e.pointerId;
      // The hand often lands before the pen: drop what it started.
      if (pts.size > 0) {
        pts.clear();
        pinchRef.current = null;
        suppressToolsRef.current = false;
        cancelGesture({ keepInk: false });
      }
      return;
    }
    if (e.pointerType !== "touch") return;
    if (penIdRef.current !== null) {
      // A hand resting on the page while the pen writes.
      e.stopPropagation();
      return;
    }
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      // Second finger = pinch. Throw away whatever the first finger
      // started (drawing, panning, a tap for a text box) and lock the
      // tools out for this gesture: the pinch handler owns the view now.
      cancelGesture({ keepInk: false });
      suppressToolsRef.current = true;
      startPinch();
    }
  };

  const onContainerPointerMoveCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch") return;
    const pts = activePointersRef.current;
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pinch = pinchRef.current;
    if (!pinch || pts.size < 2) return;
    const [a, b] = [...pts.values()];
    const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const zoom = Math.min(
      maxZoom,
      Math.max(1, pinch.zoom0 * (dist / pinch.dist0))
    );
    const next = anchoredView(pinch.mid0, mid, pinch.zoom0, pinch.pan0, zoom);
    viewRef.current = next; // a finger may lift before the next render
    setView(next);
  };

  const onContainerPointerEndCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch") return;
    const pts = activePointersRef.current;
    if (pts.delete(e.pointerId)) startPinch();
    if (pts.size === 0) suppressToolsRef.current = false;
  };

  // Trackpad wheel: pinches arrive as ctrl+wheel and zoom; a plain
  // two-finger scroll pans while zoomed in. Non-passive native listener
  // so preventDefault can stop the browser's own page zoom / scrolling.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !stage) return;
    const onWheel = (e: WheelEvent) => {
      const v = viewRef.current;
      if (e.ctrlKey) {
        e.preventDefault();
        const zoom = Math.min(
          maxZoom,
          Math.max(1, v.zoom * Math.exp(-e.deltaY * 0.01))
        );
        const anchor = { x: e.clientX, y: e.clientY };
        setView(
          anchoredView(anchor, anchor, v.zoom, { x: v.panX, y: v.panY }, zoom)
        );
        return;
      }
      if (v.zoom <= 1) return;
      e.preventDefault();
      setView({
        zoom: v.zoom,
        panX: clampPan(v.panX - e.deltaX, stage.w, v.zoom),
        panY: clampPan(v.panY - e.deltaY, stage.h, v.zoom),
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [anchoredView, stage, maxZoom]);

  const resetView = () => {
    setView({ zoom: 1, panX: 0, panY: 0 });
    setBakedZoom(1);
  };

  /** Zoom without a pinch or a wheel: the middle of the screen stays. */
  const zoomBy = (factor: number) => {
    const middle = visibleMiddle();
    setView((v) => {
      const next = Math.min(maxZoom, v.zoom * factor);
      const zoom = next < 1.01 ? 1 : next; // decimals are not exact
      const pan = { x: v.panX, y: v.panY };
      return anchoredView(middle, middle, v.zoom, pan, zoom);
    });
  };

  const visibleMiddle = () => {
    const box = containerRef.current!.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  };

  /** Move around the page by a part of the screen, for arrow keys. */
  const panBy = (dx: number, dy: number) => {
    if (!stage || !containerSize) return;
    setView((v) => ({
      zoom: v.zoom,
      panX: clampPan(v.panX - dx * containerSize.w, stage.w, v.zoom),
      panY: clampPan(v.panY - dy * containerSize.h, stage.h, v.zoom),
    }));
  };

  // -------------------------------------------------------------------------
  // On-screen keyboard avoidance (mobile)
  //
  // Focusing the text-draft textarea opens the keyboard; browsers respond
  // by scrolling the focused element into view, which visibly shoves and
  // shifts the whole fixed-position editor. Instead: put the document
  // scroll back where it was when the editor opened, so the toolbar and page
  // stay anchored and the grid behind keeps its place, and only when
  // the textarea would actually sit under the keyboard, slide the stage up
  // by exactly the overlap (undone when the keyboard closes).
  // -------------------------------------------------------------------------

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  /** Where the page grid was scrolled to when the editor opened. */
  const [gridScrollY] = useState(() => window.scrollY);
  /** Upward translation (px) applied to the stage wrapper. */
  const [keyboardShift, setKeyboardShift] = useState(0);

  const updateKeyboardShift = useCallback(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const keyboardInset = Math.max(
      0,
      window.innerHeight - vv.height - vv.offsetTop
    );
    if (keyboardInset <= 0) {
      setKeyboardShift(0);
      return;
    }
    // Undo the browser's own scroll-into-view of the focused textarea.
    if (Math.abs(window.scrollY - gridScrollY) > 1) {
      window.scrollTo(0, gridScrollY);
    }
    const ta = textareaRef.current;
    // Keyboard open without an open draft — nothing of ours to reveal.
    if (!ta) {
      setKeyboardShift(0);
      return;
    }
    const keyboardTop = vv.offsetTop + vv.height;
    const margin = 12;
    setKeyboardShift((prev) => {
      // The live rect already includes the current shift; measure the
      // unshifted position so the computation is idempotent.
      const bottom = ta.getBoundingClientRect().bottom + prev;
      return Math.max(0, bottom + margin - keyboardTop);
    });
  }, [gridScrollY]);

  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    vv.addEventListener("resize", updateKeyboardShift);
    vv.addEventListener("scroll", updateKeyboardShift);
    window.addEventListener("scroll", updateKeyboardShift);
    return () => {
      vv.removeEventListener("resize", updateKeyboardShift);
      vv.removeEventListener("scroll", updateKeyboardShift);
      window.removeEventListener("scroll", updateKeyboardShift);
    };
  }, [updateKeyboardShift]);

  // Recompute when a draft opens (or grows) under an already-open
  // keyboard, and snap back once the draft commits. Deferred a frame —
  // the recompute needs the just-(un)mounted textarea's layout, and
  // effects must not set state synchronously.
  useEffect(() => {
    void textDraft;
    const raf = requestAnimationFrame(updateKeyboardShift);
    return () => cancelAnimationFrame(raf);
  }, [textDraft, updateKeyboardShift]);

  // -------------------------------------------------------------------------
  // Hi-res zoom crop
  //
  // The base bitmap has finite resolution, so under pinch-zoom the page
  // goes soft. Like a real PDF viewer, the visible region is re-rendered
  // at the zoomed scale once the gesture settles (debounced) and overlaid
  // on the base image. Only PDF sources benefit — `renderRegion` returns
  // null for images/blanks, whose base bitmap is already intrinsic-res.
  // -------------------------------------------------------------------------

  const [zoomCrop, setZoomCrop] = useState<{
    url: string;
    rect: NormRect;
  } | null>(null);
  const zoomCropGenRef = useRef(0);
  const renderRegionRef = useRef(renderRegion);
  useEffect(() => {
    renderRegionRef.current = renderRegion;
  }, [renderRegion]);

  useEffect(() => {
    const gen = ++zoomCropGenRef.current;
    // Note: no sync state changes here (React forbids setState in effect
    // bodies) — the render guard below hides the crop at zoom ≈ 1.
    if (!stage || !containerSize || view.zoom <= 1.05) {
      // Fold the layout back to 1× once the user has zoomed out.
      const t = setTimeout(() => setBakedZoom(1), 250);
      return () => clearTimeout(t);
    }
    const { zoom, panX, panY } = view;
    const timer = setTimeout(() => {
      // Bake the zoom into the stage's layout so SVG strokes, text, and
      // selection rings re-render at native resolution instead of being
      // GPU-upscaled from a 1× raster (see `bakedZoom`).
      setBakedZoom(zoom);
      // Visible display-space rect: invert the wrapper transform for the
      // container corners, then pad by 15% so small pans stay covered.
      const toNorm = (cx: number, cy: number, axis: "x" | "y") => {
        const dim = axis === "x" ? stage.w : stage.h;
        const c = axis === "x" ? containerSize.w / 2 : containerSize.h / 2;
        const pan = axis === "x" ? panX : panY;
        const p = axis === "x" ? cx : cy;
        return ((p - c - pan) / zoom + dim / 2) / dim;
      };
      const pad = 0.15;
      const x0 = Math.max(0, toNorm(0, 0, "x") - pad / zoom);
      const y0 = Math.max(0, toNorm(0, 0, "y") - pad / zoom);
      const x1 = Math.min(1, toNorm(containerSize.w, 0, "x") + pad / zoom);
      const y1 = Math.min(1, toNorm(0, containerSize.h, "y") + pad / zoom);
      const rect: NormRect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      if (rect.w <= 0 || rect.h <= 0) return;
      const dpr = window.devicePixelRatio || 1;
      const pixelWidth = Math.min(
        4096,
        Math.round(rect.w * stage.w * dpr * zoom)
      );
      void renderRegionRef.current(rect, pixelWidth)
        .then((url) => {
          if (gen !== zoomCropGenRef.current) return;
          if (url) setZoomCrop({ url, rect });
        })
        .catch((e: unknown) => {
          console.error("Failed to render zoom crop", e);
        });
    }, 250);
    return () => clearTimeout(timer);
  }, [view, stage, containerSize]);

  // -------------------------------------------------------------------------
  // Pointer handling on the stage
  // -------------------------------------------------------------------------

  const pointerToNorm = (e: ClientPoint): NormPoint => {
    const rect = stageRef.current!.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    };
  };

  /**
   * `setPointerCapture` throws for pointer ids the browser isn't tracking
   * (synthetic PointerEvents in tests); capture is an optimization, not a
   * requirement, so failures are ignored.
   */
  const capturePointer = (e: ReactPointerEvent<Element>) => {
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* no-op */
    }
  };

  type NewGesture = Gesture extends infer G
    ? G extends Gesture
      ? Omit<G, "pointerId" | "from">
      : never
    : never;

  /** Start a gesture, owned by the pointer of `e`. */
  const startGesture = (e: ReactPointerEvent<Element>, start: NewGesture) => {
    // Normally nothing is running here; a lost pointerup leaves one behind.
    cancelGesture({ keepInk: true });
    capturePointer(e);
    const from = { clientX: e.clientX, clientY: e.clientY };
    const gesture = { ...start, pointerId: e.pointerId, from } as Gesture;
    gestureRef.current = gesture;
    setLive(liveShape(gesture));
  };

  const onStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!stage || e.button !== 0) return;
    // A pinch is in progress (or just was) — this pointer is part of the
    // zoom gesture, not a tool action.
    if (suppressToolsRef.current) return;
    if (eyedropper) {
      e.preventDefault();
      const hex = samplePageColor(pointerToNorm(e));
      // Bitmap still decoding — keep the eyedropper armed for the next tap.
      if (!hex) return;
      const target = eyedropper;
      setEyedropper(null);
      if (target === "whiteout") applyWhiteoutColor(hex, { commit: true });
      else applyColor(hex, { commit: true });
      return;
    }
    if (tool === "pan") {
      // Pure navigation: keep the open draft and selection untouched.
      e.preventDefault();
      startGesture(e, {
        kind: "pan",
        panX: viewRef.current.panX,
        panY: viewRef.current.panY,
      });
      return;
    }
    // Cancel the compatibility mouse events for this pointer. On touch,
    // mousedown fires AFTER pointerup — it would instantly blur (and
    // discard) the text box the pointerup handler just created. Focus /
    // blur bookkeeping is done explicitly here instead.
    e.preventDefault();
    // Only react to events on the stage surface itself — annotation
    // elements stop propagation for their own interactions.
    const p = pointerToNorm(e);
    // It moves along the page between two words. Two fingers still zoom.
    if (tool === "draw" && !tapTarget && isRestingHand(e, penEndRef.current)) {
      return;
    }
    commitTextDraftRef.current();
    if (tapTarget && tapTarget.kind !== "corner") {
      startGesture(e, { kind: "tap" });
      return;
    }
    setSelectedId(null);

    if (tool === "draw") {
      startGesture(e, {
        kind: "ink",
        points: [p],
        lastX: e.clientX,
        lastY: e.clientY,
      });
    } else if (tool === "whiteout") {
      startGesture(e, {
        kind: "whiteout",
        start: p,
        rect: { x: p.x, y: p.y, w: 0, h: 0 },
      });
    } else if (tool === "text") {
      // The textarea itself mounts on pointer UP: if it mounted here,
      // the browser's follow-up mousedown on the stage would move
      // focus away and instantly blur-commit the empty draft.
      startGesture(e, { kind: "tap" });
    }
  };

  /**
   * Feed a pointer position into the running gesture. The gesture is
   * updated in place; the screen follows on the next frame.
   */
  const trackGesture = (
    g: Gesture,
    e: ClientPoint,
    last: boolean
  ) => {
    const p = pointerToNorm(e);
    switch (g.kind) {
      case "pan": {
        if (!stage) return;
        const zoom = viewRef.current.zoom;
        setView({
          zoom,
          panX: clampPan(g.panX + e.clientX - g.from.clientX, stage.w, zoom),
          panY: clampPan(g.panY + e.clientY - g.from.clientY, stage.h, zoom),
        });
        return;
      }
      case "ink": {
        // Thin the samples: pointer events arrive far denser than the
        // hand actually moves, and the jitter reads as jagged bands. The
        // end of the stroke always counts.
        const dist = Math.hypot(e.clientX - g.lastX, e.clientY - g.lastY);
        if (last ? dist === 0 : dist < MIN_INK_SAMPLE_PX) return;
        g.points.push(p);
        g.lastX = e.clientX;
        g.lastY = e.clientY;
        break;
      }
      case "whiteout":
        g.rect = {
          x: Math.min(g.start.x, p.x),
          y: Math.min(g.start.y, p.y),
          w: Math.abs(p.x - g.start.x),
          h: Math.abs(p.y - g.start.y),
        };
        break;
      case "move":
        g.dx = p.x - g.start.x;
        g.dy = p.y - g.start.y;
        break;
      case "resize":
        g.rect = (g.keepShape ? scaleBoxFromCorner : resizeRect)(
          g.startRect,
          g.handle,
          p.x - g.startP.x,
          p.y - g.startP.y
        );
        break;
      case "textBox":
        resizeTextBox(g, p);
        return;
      default:
        return;
    }
    drawLiveSoon();
  };

  // Moves and lifts of every gesture end up here: annotations and handles
  // sit inside the stage, so their events bubble to it.
  const onStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    // Browsers report one move per frame. A fast signature needs the
    // positions in between as well, or its curves get corners.
    const between =
      g.kind === "ink" ? (e.nativeEvent.getCoalescedEvents?.() ?? []) : [];
    for (const point of between) trackGesture(g, point, false);
    trackGesture(g, e, false);
  };

  const onStagePointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (gestureRef.current?.pointerId !== e.pointerId) return;
    // The position of a cancel event means nothing, so it is not used.
    cancelGesture({ keepInk: true });
  };

  const onStagePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    trackGesture(g, e, true);
    clearGesture();
    const distance = Math.hypot(
      e.clientX - g.from.clientX,
      e.clientY - g.from.clientY
    );
    const isExactTap =
      distance <=
      (e.pointerType === "touch"
        ? TAP_MAX_MOVEMENT_PX
        : EXACT_TAP_MAX_MOVEMENT_PX);
    switch (g.kind) {
      case "pan": {
        if (!isExactTap || !stage) return;
        // Moving around without dragging: what is tapped goes to the middle.
        const { zoom, panX, panY } = viewRef.current;
        const middle = visibleMiddle();
        setView({
          zoom,
          panX: clampPan(panX + middle.x - e.clientX, stage.w, zoom),
          panY: clampPan(panY + middle.y - e.clientY, stage.h, zoom),
        });
        return;
      }
      case "tap": {
        // Only a genuine tap counts: a finger that dragged (scroll attempt)
        // must not drop something where it happened to lift.
        if (distance > TAP_MAX_MOVEMENT_PX) return;
        if (tapTarget) {
          finishWithTap(tapTarget, pointerToNorm(e));
          return;
        }
        setTextDraft({
          id: genAnnotationId(),
          isNew: true,
          value: "",
          ...displayPointToUpright(pointerToNorm(e), rotation),
          size: textSize,
          color,
          angle: textAngleForRotation(rotation),
        });
        return;
      }
      case "ink":
        commitInk(g.points);
        return;
      case "whiteout":
        if (!isExactTap) {
          addWhiteout(g.start, pointerToNorm(e));
        } else if (tapTarget) {
          finishWithTap(tapTarget, g.start);
        } else {
          setTapFor({ kind: "corner", start: g.start });
          showToast("Now tap the opposite corner of the area to cover.");
        }
        return;
      case "move":
        if (isExactTap && tapTarget) finishWithTap(tapTarget, pointerToNorm(e));
        else finishMove(g.id, g.dx, g.dy);
        return;
      case "resize":
        if (isExactTap) {
          setTapFor({ kind: "resize", id: g.id, handle: g.handle });
          showToast("Now tap where this side or corner should go.");
        } else {
          finishResize(g.id, g.startRect, g.rect);
        }
        return;
      case "textBox":
        // Mouse resizes can steal focus from the textarea: hand it back
        // so the user keeps typing.
        textareaRef.current?.focus({ preventScroll: true });
        return;
    }
  };

  // -------------------------------------------------------------------------
  // Moving annotations (select tool) — tap to select, then drag to move
  //
  // A pointerdown on an UNselected annotation only selects it (and syncs
  // the styling controls); the drag begins on the next pointerdown, once
  // the item is already selected. Deliberate two-step: a finger swiping
  // across the page to look around must never drag an edit with it.
  // -------------------------------------------------------------------------

  /** Select `ann` and mirror its style into the toolbar controls. */
  const selectAnnotation = (ann: PageAnnotation) => {
    setSelectedId(ann.id);
    setTapFor(null);
    if (ann.kind === "text") {
      setTextSize(ann.size);
      setColor(ann.color);
      if (!COLORS.some((c) => c.value === ann.color)) setCustomColor(ann.color);
    } else if (ann.kind === "ink") {
      setInkWidth(clampInkWidth(ann.width));
      setColor(ann.color);
      if (!COLORS.some((c) => c.value === ann.color)) setCustomColor(ann.color);
    } else {
      setWhiteoutColor(ann.color ?? "#ffffff");
      if (
        ann.color &&
        !WHITEOUT_COLORS.some((c) => c.value === ann.color)
      ) {
        setCustomWhiteoutColor(ann.color);
      }
    }
  };

  /**
   * Shared select-tool pointerdown for every annotation kind: first tap
   * selects, a tap on the already-selected item starts a move drag.
   */
  const onAnnotationPointerDown = (
    e: ReactPointerEvent<Element>,
    ann: PageAnnotation
  ) => {
    if (tool !== "select" || e.button !== 0) return;
    if (suppressToolsRef.current) return;
    // The tap says where another edit should go: the page takes it.
    if (tapTarget && ann.id !== selectedIdRef.current) return;
    e.stopPropagation();
    commitTextDraftRef.current();
    if (selectedIdRef.current !== ann.id) {
      selectAnnotation(ann);
      return;
    }
    startGesture(e, {
      kind: "move",
      id: ann.id,
      start: pointerToNorm(e),
      dx: 0,
      dy: 0,
    });
  };

  /** Press on a stroke of the `InkLayer`. */
  const onInkPointerDown = (e: ReactPointerEvent<SVGGElement>) => {
    const id = (e.target as SVGElement).dataset.ink;
    const ann = annotations.find((a) => a.id === id);
    if (ann) onAnnotationPointerDown(e, ann);
  };

  /**
   * A part of the page in px on the screen. People zoom in to be exact, so
   * what is too small to be meant depends on the zoom.
   */
  const pxOnScreen = (x: number, y: number) => ({
    x: Math.abs(x) * (stage?.w ?? 0) * viewRef.current.zoom,
    y: Math.abs(y) * (stage?.h ?? 0) * viewRef.current.zoom,
  });

  const finishMove = (id: string, dx: number, dy: number) => {
    // The hand always shakes a little: a plain click, which keeps the selection.
    const moved = pxOnScreen(dx, dy);
    if (moved.x < 2 && moved.y < 2) return;
    const ann = annotationsRef.current.find((a) => a.id === id);
    if (!ann) return;
    setTapFor(null);
    const next = moveAnnotation(ann, dx, dy, rotation);
    commit(
      annotationsRef.current.map((a) => (a.id === ann.id ? next : a))
    );
  };

  /** After a whiteout was added. The first time it also says what it doesn't do. */
  const showCoverToast = (message: string) => {
    const text = removeHidden ? message : withCoverHint(message);
    if (text) showToast(text);
  };

  /** Cover the area between two corners, unless there is hardly any. */
  const addWhiteout = (a: NormPoint, b: NormPoint) => {
    const w = Math.abs(a.x - b.x);
    const h = Math.abs(a.y - b.y);
    const size = pxOnScreen(w, h);
    if (size.x <= 3 || size.y <= 3) return;
    setTapFor(null);
    const rect = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w, h };
    commit([
      ...annotationsRef.current,
      {
        id: genAnnotationId(),
        kind: "whiteout",
        color: whiteoutColor,
        ...displayRectToUpright(rect, rotation),
      },
    ]);
    showCoverToast("");
  };

  /** The second tap of an action that can also be done by dragging. */
  const finishWithTap = (target: TapTarget, p: NormPoint) => {
    if (target.kind === "corner") {
      addWhiteout(target.start, p);
      return;
    }
    const ann = annotationsRef.current.find((a) => a.id === target.id);
    if (!ann) return;
    if (target.kind === "move") {
      const at = annotationPosition(ann, rotation);
      finishMove(ann.id, p.x - at.x, p.y - at.y);
    } else if (ann.kind !== "text") {
      const box = displayBox(ann);
      const { x, y } = RESIZE_HANDLES.find((h) => h.h === target.handle)!;
      const by = [p.x - (box.x + x * box.w), p.y - (box.y + y * box.h)] as const;
      const resize = ann.kind === "ink" ? scaleBoxFromCorner : resizeRect;
      finishResize(ann.id, box, resize(box, target.handle, ...by));
    }
  };

  // -------------------------------------------------------------------------
  // The page without a mouse: Enter adds or selects, the arrow keys move
  // -------------------------------------------------------------------------

  /** Whether Shift was down with the last arrow key. It may be let go first. */
  const isResizingRef = useRef(false);

  /** Bring an edit back into sight when the page is zoomed in. */
  const showEdit = (ann: PageAnnotation) => {
    if (!stage || !containerSize) return;
    const at = annotationPosition(ann, rotation);
    setView((v) => viewShowing(at, v, stage, containerSize));
  };

  const addOrSelectWithEnter = () => {
    // A text box may still be open: it stays so while the toolbar is used.
    commitTextDraftRef.current();
    const part = partInView();
    if (!part) return;
    if (tool === "text") {
      const id = genAnnotationId();
      keyboardDraftIdRef.current = id;
      setTextDraft({
        id,
        isNew: true,
        value: "",
        ...displayPointToUpright(
          { x: part.x + part.w * 0.3, y: part.y + part.h * 0.45 },
          rotation
        ),
        size: textSize,
        color,
        angle: textAngleForRotation(rotation),
      });
    } else if (tool === "whiteout") {
      const ann: WhiteoutAnnotation = {
        id: genAnnotationId(),
        kind: "whiteout",
        color: whiteoutColor,
        ...displayRectToUpright(
          {
            x: part.x + part.w * 0.35,
            y: part.y + part.h * 0.45,
            w: part.w * 0.3,
            h: part.h * 0.05,
          },
          rotation
        ),
      };
      commit([...annotationsRef.current, ann]);
      setTool("select");
      setSelectedId(ann.id);
      showCoverToast(
        "Whiteout added. The arrow keys move it, and with Shift they resize it."
      );
    } else if (tool === "select") {
      const all = annotationsRef.current;
      if (all.length === 0) {
        showToast("There is nothing to select on this page yet.");
        return;
      }
      const last = all.findIndex((a) => a.id === selectedIdRef.current);
      const index = (last + 1) % all.length;
      selectAnnotation(all[index]);
      showEdit(all[index]);
      showToast(selectionMessage(all, index, rotation));
    } else if (tool === "draw") {
      showToast(KEYBOARD_HINTS.draw);
    }
  };

  /** Box of an edit in display space. */
  const displayBox = (ann: WhiteoutAnnotation | InkAnnotation): NormRect =>
    ann.kind === "ink"
      ? inkDisplayBox(ann, rotation, layoutW, layoutH)
      : uprightRectToDisplay(ann, rotation);

  const onStageKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // The open text box is inside the page and has keys of its own.
    if (e.target !== e.currentTarget) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (gestureRef.current || eyedropper || !layout) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!e.repeat) addOrSelectWithEnter();
      return;
    }
    const arrow = ARROW_KEYS[e.key];
    if (tool === "pan") {
      const factor = { "+": ZOOM_STEP, "=": ZOOM_STEP, "-": 1 / ZOOM_STEP }[e.key];
      if (!arrow && !factor) return;
      e.preventDefault();
      if (arrow) panBy(arrow.x * PAN_STEP, arrow.y * PAN_STEP);
      if (factor) zoomBy(factor);
      return;
    }
    if (arrow) commitTextDraftRef.current(); // or its old place would win
    const ann = annotationsRef.current.find((a) => a.id === selectedId);
    if (!arrow || !ann) return;
    e.preventDefault();
    setTapFor(null);
    isResizingRef.current = e.shiftKey;
    const stepSize = ARROW_STEP / view.zoom; // the same on the screen
    let next: PageAnnotation;
    if (!e.shiftKey) {
      const from = annotationPosition(ann, rotation);
      const dx = stepInsidePage(from.x, arrow.x * stepSize);
      const dy = stepInsidePage(from.y, arrow.y * stepSize);
      if (dx === 0 && dy === 0) return;
      next = moveAnnotation(ann, dx, dy, rotation);
    } else if (ann.kind === "whiteout") {
      const rect = resizeInsidePage(uprightRectToDisplay(ann, rotation), {
        x: arrow.x * stepSize,
        y: arrow.y * stepSize,
      });
      if (!rect) return; // nothing to undo
      next = { ...ann, ...displayRectToUpright(rect, rotation) };
    } else if (ann.kind === "ink") {
      const from = displayBox(ann);
      const to = scaleBoxBy(from, (arrow.x + arrow.y) * stepSize);
      if (!to) return; // nothing to undo
      next = scaleInk(ann, rotation, from, to);
    } else {
      return;
    }
    showEdit(next);
    // One undo step for as long as the key is held down.
    pushRestyle(
      annotationsRef.current.map((a) => (a.id === ann.id ? next : a)),
      { commit: false }
    );
  };

  const onStageKeyUp = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || !ARROW_KEYS[e.key]) return;
    settlePreview();
    const ann = annotationsRef.current.find((a) => a.id === selectedId);
    if (!ann) return;
    // The middle hardly moves when the size changes, so that is said instead.
    say(
      isResizingRef.current && ann.kind !== "text"
        ? sizeMessage(displayBox(ann), 0)
        : placeMessage(ann, rotation)
    );
  };

  // -------------------------------------------------------------------------
  // Resize (select tool): 8 handles around a whiteout, 4 around ink
  // -------------------------------------------------------------------------

  const onResizeHandleDown = (
    e: ReactPointerEvent<Element>,
    ann: WhiteoutAnnotation | InkAnnotation,
    handle: ResizeHandle
  ) => {
    if (suppressToolsRef.current || e.button !== 0) return;
    e.stopPropagation();
    const startRect = displayBox(ann);
    startGesture(e, {
      kind: "resize",
      id: ann.id,
      handle,
      startP: pointerToNorm(e),
      startRect,
      rect: startRect,
      keepShape: ann.kind === "ink",
    });
  };

  const finishResize = (id: string, from: NormRect, to: NormRect) => {
    // A tap that never dragged must not burn an undo entry.
    const changed = pxOnScreen(to.w - from.w, to.h - from.h);
    if (changed.x < 1 && changed.y < 1) return;
    setTapFor(null);
    const rect = displayRectToUpright(to, rotation);
    commit(
      annotationsRef.current.map((a) => {
        if (a.id !== id) return a;
        if (a.kind === "whiteout") return { ...a, ...rect };
        return a.kind === "ink" ? scaleInk(a, rotation, from, to) : a;
      })
    );
  };

  // -------------------------------------------------------------------------
  // Text draft resize — same 8 handles replace the native textarea grip
  //
  // The handles resize the editing box (px, stored zoom-safe as layout
  // fractions); north/west handles also move the text anchor so the
  // opposite edge stays put, like any standard resize. The box itself is
  // draft-only: of it only the line breaks stay (`wrapText`).
  // -------------------------------------------------------------------------

  const onDraftHandleDown = (
    e: ReactPointerEvent<Element>,
    handle: ResizeHandle
  ) => {
    const ta = textareaRef.current;
    if (!textDraft || !ta || suppressToolsRef.current || e.button !== 0) {
      return;
    }
    e.stopPropagation();
    startGesture(e, {
      kind: "textBox",
      handle,
      startP: pointerToNorm(e),
      startDraft: textDraft,
      startW: ta.offsetWidth,
      startH: ta.offsetHeight,
    });
  };

  const resizeTextBox = (
    rs: Extract<Gesture, { kind: "textBox" }>,
    p: NormPoint
  ) => {
    // A mere click on a handle must not fix the size of the box.
    if (!layout || (p.x === rs.startP.x && p.y === rs.startP.y)) return;
    const draft = rs.startDraft;
    const angle = displayTextAngle(draft.angle, rotation);
    // Pointer delta in px, rotated into the (possibly rotated) box's
    // local axes so "east" always means the box's own right edge.
    const local = rotateDelta(
      (p.x - rs.startP.x) * layout.w,
      (p.y - rs.startP.y) * layout.h,
      ((360 - angle) % 360) as TextAnnotation["angle"]
    );
    let w = rs.startW;
    let h = rs.startH;
    if (rs.handle.includes("e")) w += local.dx;
    if (rs.handle.includes("w")) w -= local.dx;
    if (rs.handle.includes("s")) h += local.dy;
    if (rs.handle.includes("n")) h -= local.dy;
    w = Math.max(60, w);
    h = Math.max(32, h);
    // North/west drags move the anchor by however much the box actually
    // shrank/grew, keeping the opposite edge fixed.
    const anchorLocal = {
      dx: rs.handle.includes("w") ? rs.startW - w : 0,
      dy: rs.handle.includes("n") ? rs.startH - h : 0,
    };
    const anchorDisp = rotateDelta(anchorLocal.dx, anchorLocal.dy, angle);
    const startDisp = uprightPointToDisplay(
      { x: draft.x, y: draft.y },
      rotation
    );
    const anchor = displayPointToUpright(
      {
        x: startDisp.x + anchorDisp.dx / layout.w,
        y: startDisp.y + anchorDisp.dy / layout.h,
      },
      rotation
    );
    setTextDraft((d) =>
      d
        ? {
            ...d,
            x: anchor.x,
            y: anchor.y,
            boxW: w / layout.w,
            boxH: h / layout.h,
          }
        : d
    );
  };

  // Open box: focus it without letting the browser scroll it into view
  // (that would shift the page), and follow its size for the handles.
  const [draftBox, setDraftBox] = useState({ w: 0, h: 0 });
  const draftId = textDraft?.id ?? null;
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!draftId || !ta) return;
    ta.focus({ preventScroll: true });
    const update = () =>
      setDraftBox({ w: ta.offsetWidth, h: ta.offsetHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(ta);
    return () => ro.disconnect();
  }, [draftId]);

  /**
   * Pressing a toolbar button must not take the focus from an open text
   * box. Safari does not focus buttons, so its blur event would not even
   * tell that the click was in the toolbar, and the box would close.
   */
  const onToolbarMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (
      document.activeElement === textareaRef.current &&
      (e.target as Element).closest("button, label")
    ) {
      e.preventDefault();
    }
  };

  /** Reopen a committed text annotation for typing (draft mode). */
  const startTextEdit = (ann: TextAnnotation) => {
    setTextDraft({
      id: ann.id,
      isNew: false,
      value: ann.text,
      x: ann.x,
      y: ann.y,
      size: ann.size,
      color: ann.color,
      angle: ann.angle,
    });
  };

  const onTextDoubleClick = (ann: TextAnnotation) => {
    if (tool !== "select") return;
    startTextEdit(ann);
  };

  // -------------------------------------------------------------------------
  // Keyboard: Escape closes (or commits text), Cmd/Ctrl+Z undo, Delete
  // removes the selection. The parent suppresses its own shortcuts while
  // the editor is open.
  // -------------------------------------------------------------------------

  /** Take back a first tap or the eyedropper. False if there is none. */
  const disarm = useEffectEvent(() => {
    if (!eyedropper && !tapTarget) return false;
    setEyedropper(null);
    setTapFor(null);
    return true;
  });

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Escape or Enter that belongs to an input method (Japanese, Pinyin).
      if (e.isComposing) return;
      const target = e.target;
      // Sliders and color pickers are inputs too, but nobody types there.
      const typing =
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLInputElement && target.type === "text");

      if (e.key === "Escape") {
        e.preventDefault();
        // Innermost layer first: help overlay, then an open text draft, then
        // what waits for a tap, then the editor itself.
        if (showHelpRef.current) setShowHelp(false);
        else if (textDraftRef.current) {
          const { id, value } = textDraftRef.current;
          const isFromKeyboard = keyboardDraftIdRef.current === id;
          // First the page gets the focus, or it would be gone with the box.
          stageRef.current?.focus({ preventScroll: true });
          commitTextDraftRef.current();
          if (isFromKeyboard && value.trim()) {
            setTool("select");
            setEyedropper(null); // it would take the arrow keys
            setSelectedId(id);
            showToast("Text added. The arrow keys move it.");
          }
        } else if (!disarm()) handleClose();
        return;
      }
      if (typing) return;

      // The controls of the selected edit are about to go. The page gets the
      // focus before it is lost with them.
      const keepFocus = () => {
        if (!selectedIdRef.current) return;
        if (!optionsRowRef.current?.contains(document.activeElement)) return;
        stageRef.current?.focus({ preventScroll: true });
      };

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        keepFocus();
        if (e.shiftKey) localRedo();
        else localUndo();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        keepFocus();
        localRedo();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        keepFocus();
        deleteSelected();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [handleClose, localUndo, localRedo, deleteSelected, showToast]);

  // -------------------------------------------------------------------------
  // Render helpers
  // -------------------------------------------------------------------------

  const moveDrag = live?.kind === "move" ? live : null;

  const stageCursor = eyedropper || tapTarget
    ? "crosshair"
    : tool === "draw" || tool === "whiteout"
      ? "crosshair"
      : tool === "text"
        ? "text"
        : tool === "pan"
          ? "grab"
          : "default";

  /** Convert an upright-space text annotation to display CSS. */
  const textStyle = (ann: TextAnnotation): CSSProperties => {
    const disp = uprightPointToDisplay({ x: ann.x, y: ann.y }, rotation);
    const drag = moveDrag && moveDrag.id === ann.id ? moveDrag : null;
    const left = (disp.x + (drag?.dx ?? 0)) * (layout?.w ?? 0);
    const top = (disp.y + (drag?.dy ?? 0)) * (layout?.h ?? 0);
    return {
      left,
      top,
      color: ann.color,
      fontSize: Math.max(1, ann.size * layoutMinDim),
      lineHeight: TEXT_LINE_HEIGHT,
      fontFamily: ANNOTATION_FONT_FAMILY,
      fontKerning: "none",
      transform: `rotate(${displayTextAngle(ann.angle, rotation)}deg) translateY(${textShift}em)`,
      transformOrigin: "top left",
      whiteSpace: "pre",
    };
  };

  const textAnnotations = annotations.filter(
    (a): a is TextAnnotation => a.kind === "text"
  );
  const whiteoutAnnotations = annotations.filter(
    (a): a is WhiteoutAnnotation => a.kind === "whiteout"
  );
  const inkAnnotations = annotations.filter(
    (a): a is InkAnnotation => a.kind === "ink"
  );
  /**
   * The live move or resize, only when it is a stroke that changes. It looks
   * in `annotations`: with `inkAnnotations` the compiler would make that list
   * anew for every move of a gesture, and the saved strokes with it.
   */
  const movingInk = live ? inkTransform(live) : null;
  const inkChange = annotations.some(
    (a) => a.kind === "ink" && a.id === movingInk?.id
  )
    ? movingInk
    : null;

  // Built outside the big JSX block below, so that the compiler can keep the
  // element while a gesture redraws everything around it. It takes plain
  // numbers because the `layout` object is new on every render.
  const inkLayer = (
    <InkLayer
      strokes={inkAnnotations}
      rotation={rotation}
      w={layoutW}
      h={layoutH}
      selectedId={selectedId}
      selectable={tool === "select" && !eyedropper}
      hitWidth={coarsePointer ? INK_HIT_PX.coarse : INK_HIT_PX.fine}
      moving={inkChange}
    />
  );

  /** What gets resize handles, if anything. */
  const resizable = selectedWhiteoutAnnotation ?? selectedInkAnnotation;
  const resizableBox =
    tool === "select" && !eyedropper && resizable && !moveDrag
      ? live?.kind === "resize"
        ? live.rect
        : displayBox(resizable)
      : null;
  // The handle in use stays, however small the ink gets: without it the end
  // of the drag could be missed.
  const hasHandles =
    resizableBox !== null &&
    (selectedWhiteoutAnnotation !== null ||
      live?.kind === "resize" ||
      Math.max(resizableBox.w * layoutW, resizableBox.h * layoutH) >=
        MIN_EDGE_HANDLE_SIDE_PX);

  const draftDisplay = textDraft
    ? uprightPointToDisplay({ x: textDraft.x, y: textDraft.y }, rotation)
    : null;
  const draftAngle = textDraft
    ? displayTextAngle(textDraft.angle, rotation)
    : 0;
  /** Widest the text box may get before it leaves the page. */
  const draftRoom =
    draftDisplay && layout
      ? textBoxRoom(draftDisplay, draftAngle, layout.w, layout.h)
      : 0;
  // The box grows with the text. Up to the edge of the page, or its own size
  // once the handles were used, it breaks no line.
  const draftFontPx = Math.max(1, (textDraft?.size ?? 0) * layoutMinDim);
  const draftLine = (line: string) => textWidth(line, draftFontPx);
  const draftText = textDraft?.value || TEXT_BOX_PLACEHOLDER;
  const widestLine = draftText
    .split("\n")
    .reduce((widest, line) => Math.max(widest, draftLine(line)), 160);
  const draftWidth =
    textDraft?.boxW == null
      ? // 2: the cursor, and widths are rounded.
        Math.min(draftRoom, Math.ceil(widestLine) + 2 * TEXT_BOX_EDGE.x + 2)
      : textDraft.boxW * layoutW;
  const draftRows = wrapText(
    draftText,
    draftWidth - 2 * TEXT_BOX_EDGE.x,
    draftLine
  ).split("\n").length;
  /** From the anchor to the edge of the page, in the direction of the lines. */
  const draftRoomBelow = draftDisplay
    ? textBoxRoom(
        draftDisplay,
        ((draftAngle + 90) % 360) as TextAnnotation["angle"],
        layoutW,
        layoutH
      )
    : 0;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={`Edit page ${pageNumber}`}
      // Fixed overlays don't inherit the body's safe-area padding (see
      // globals.css), so pad against the notch / home indicator here too.
      className="outline-none fixed inset-0 z-50 flex flex-col overflow-y-auto overscroll-contain bg-neutral-100 dark:bg-neutral-950 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
    >
      {/*
        Top bar, two rows so controls never jump when the tool changes:
        row 1 holds only tool-independent controls; row 2 is a reserved
        (fixed-min-height) strip for the active tool's options — color,
        size slider, Delete — or a usage hint when there are none.
      */}
      <div
        ref={toolbarRef}
        onMouseDown={onToolbarMouseDown}
        className="shrink-0 border-b border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-3 sm:px-4 py-2 flex flex-col gap-2"
      >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          type="button"
          onClick={handleClose}
          className="px-3 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 inline-flex items-center gap-1.5"
          aria-label="Done"
          title="Back to all pages (Esc). Your changes are kept."
        >
          <BackIcon />
          Done
        </button>
        {/* Takes what is left: the tools must not wrap for it, which would
            take a third of the page on a phone held sideways. */}
        <div className="min-w-0 sm:min-w-14 flex flex-1 flex-col">
          <span className="text-sm font-medium text-neutral-900 dark:text-neutral-100 truncate">
            Page {pageNumber}
          </span>
          <span className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
            {isNativePlatform() ? "Kept while the app is open" : "Kept in this tab"}
            <span className="max-lg:hidden">. Download the PDF to save it.</span>
          </span>
        </div>

        {/* On phones the tools get a row of their own, below the rest. */}
        <div className="contents sm:flex items-center gap-2 sm:ml-auto">
          <div
            role="group"
            aria-label="Editing tool"
            className="max-sm:order-1 flex items-stretch h-11 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
          >
            <ToolButton
              active={tool === "select"}
              onClick={() => switchTool("select")}
              label="Select tool"
              title="Select: tap an edit to select it, then drag to move; drag the handles to resize a whiteout or drawing; double-click text to edit"
            >
              <CursorIcon />
            </ToolButton>
            <ToolButton
              active={tool === "pan"}
              onClick={() => switchTool("pan")}
              label="Move tool"
              title="Move around the page while zoomed in"
            >
              <HandIcon />
            </ToolButton>
            <ToolButton
              active={tool === "text"}
              onClick={() => switchTool("text")}
              label="Text tool"
              title="Text — click the page to add text"
            >
              <TextIcon />
            </ToolButton>
            <ToolButton
              active={tool === "draw"}
              onClick={() => switchTool("draw")}
              label="Draw tool"
              title="Draw — freehand ink, e.g. a signature"
            >
              <PenIcon />
            </ToolButton>
            <ToolButton
              active={tool === "whiteout"}
              onClick={() => switchTool("whiteout")}
              label="Whiteout tool"
              title="Whiteout — drag a white box to cover existing content"
            >
              <WhiteoutIcon />
            </ToolButton>
          </div>

          <div
            role="group"
            aria-label="Edit history"
            className="max-sm:order-1 flex items-stretch h-9 pointer-coarse:h-11 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
          >
            <button
              type="button"
              onClick={localUndo}
              // Not `disabled`: the last step must not take the focus away.
              aria-disabled={history.past.length === 0 && !textDraft?.value.trim()}
              className="px-2 pointer-coarse:px-3 inline-flex items-center justify-center text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
              aria-label="Undo edit"
              title="Undo edit (Cmd/Ctrl+Z)"
            >
              <UndoIcon />
            </button>
            <div className="w-px bg-neutral-200 dark:bg-neutral-700" />
            <button
              type="button"
              onClick={localRedo}
              aria-disabled={history.future.length === 0}
              className="px-2 pointer-coarse:px-3 inline-flex items-center justify-center text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
              aria-label="Redo edit"
              title="Redo edit (Cmd/Ctrl+Shift+Z)"
            >
              <RedoIcon />
            </button>
          </div>

          <button
            type="button"
            onClick={() => andKeepFocus(clearAllEdits)}
            disabled={annotations.length === 0 && !textDraft}
            className="px-3 h-9 pointer-coarse:h-11 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed"
            aria-label="Clear edits"
            title="Remove every edit from this page"
          >
            Clear<span className="max-md:hidden"> edits</span>
          </button>

          <button
            type="button"
            onClick={() => setShowHelp(true)}
            className="h-9 w-9 pointer-coarse:h-11 pointer-coarse:w-11 rounded-md text-sm font-semibold border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            aria-label="Editor help"
            title="What each tool does and how to use it"
          >
            ?
          </button>
        </div>
      </div>

      {/* Row 2: the active tool's options. FIXED height + horizontal
          scroll instead of wrapping: on narrow screens the options for a
          selected annotation (palette + slider + buttons) used to wrap to
          extra lines, growing the toolbar and visibly shoving the stage
          every time something was selected or deselected. */}
      <div
        ref={optionsRowRef}
        className="flex items-center gap-2 h-9 pointer-coarse:h-11 overflow-x-auto overflow-y-hidden whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {/* First in the row: the rest scrolls out of view on phones. */}
        {tool === "draw" && (
          <button
            type="button"
            onClick={() => setSignaturePadOpen(true)}
            disabled={!layout}
            className={`${OPTION_BUTTON} disabled:opacity-40 disabled:cursor-not-allowed`}
            title="Sign on a large area, then place the signature on this page"
          >
            New signature
          </button>
        )}
        {(tool === "text" ||
          tool === "draw" ||
          (tool === "select" &&
            (selectedTextAnnotation !== null ||
              selectedInkAnnotation !== null ||
              textDraft !== null))) && (
          <ColorSwatchGroup
            label="Color"
            presets={COLORS}
            value={
              textDraft?.color ??
              selectedTextAnnotation?.color ??
              selectedInkAnnotation?.color ??
              color
            }
            customValue={customColor}
            onPreview={(hex) => applyColor(hex, { commit: false })}
            onCommit={(hex) => applyColor(hex, { commit: true })}
            eyedropperActive={eyedropper === "ink"}
            onEyedropperToggle={() =>
              setEyedropper((v) => (v === "ink" ? null : "ink"))
            }
            eyedropperLabel="Pick color from page"
          />
        )}

        {(tool === "text" ||
          (tool === "select" &&
            (selectedTextAnnotation !== null || textDraft !== null))) && (
          <SliderSizeControl
            label="Text size"
            sliderLabel="Text size slider"
            presets={TEXT_SIZES}
            min={TEXT_SIZE_MIN}
            max={TEXT_SIZE_MAX}
            value={
              textDraft?.size ?? selectedTextAnnotation?.size ?? textSize
            }
            onPreview={(size) => applyTextSize(size, { commit: false })}
            onCommit={(size) => applyTextSize(size, { commit: true })}
          />
        )}
        {(tool === "draw" ||
          (tool === "select" && selectedInkAnnotation !== null)) && (
          <SliderSizeControl
            label="Pen width"
            sliderLabel="Pen width slider"
            presets={INK_WIDTHS}
            min={INK_WIDTH_MIN}
            max={INK_WIDTH_MAX}
            value={clampInkWidth(selectedInkAnnotation?.width ?? inkWidth)}
            onPreview={(w) => applyInkWidth(w, { commit: false })}
            onCommit={(w) => applyInkWidth(w, { commit: true })}
          />
        )}

        {tool === "draw" && savedSignature && (
          <button
            type="button"
            onClick={() => {
              insertSignature(savedSignature);
              // From there the arrow keys move it.
              stageRef.current?.focus({ preventScroll: true });
            }}
            className={OPTION_BUTTON}
            aria-label="Insert signature"
            title="Stamp your saved signature onto this page, then drag it into place"
          >
            Insert signature
          </button>
        )}
        {tool === "draw" && savedSignature && (
          <button
            type="button"
            onClick={() => andKeepFocus(() => showToast(forgetSignature()))}
            className={OPTION_BUTTON}
            aria-label="Forget signature"
            title="Remove your saved signature from this device"
          >
            Forget signature
          </button>
        )}

        {tool === "select" && selectedId && !textDraft && (
          <button
            type="button"
            onClick={() => {
              const isOn = tapTarget?.kind === "move";
              setTapFor(isOn ? null : { kind: "move", id: selectedId });
              if (!isOn) showToast("Now tap where it should go.");
            }}
            aria-pressed={tapTarget?.kind === "move"}
            className={
              tapTarget?.kind === "move"
                ? "shrink-0 px-3 h-9 pointer-coarse:h-11 rounded-md text-sm border bg-blue-600 border-blue-600 text-white"
                : OPTION_BUTTON
            }
            title="Move it without dragging: press this, then tap where it should go"
          >
            Tap to place
          </button>
        )}

        {tool === "select" && selectedInkAnnotation && (
          <button
            type="button"
            onClick={saveSelectedAsSignature}
            className={OPTION_BUTTON}
            title="Remember this stroke as your signature — reuse it on any page via the Draw tool"
          >
            <span aria-live="polite">
              {signatureJustSaved ? "Saved ✓" : "Save as signature"}
            </span>
          </button>
        )}

        {tool === "select" && selectedTextAnnotation && !textDraft && (
          <button
            type="button"
            onClick={() => startTextEdit(selectedTextAnnotation)}
            className={OPTION_BUTTON}
            aria-label="Edit text"
            title="Edit the selected text (or double-tap it)"
          >
            Edit text
          </button>
        )}

        {selectedId && (
          <button
            type="button"
            onClick={() => andKeepFocus(deleteSelected)}
            className="shrink-0 px-3 h-9 pointer-coarse:h-11 rounded-md text-sm border border-red-200 dark:border-red-900/60 bg-white dark:bg-neutral-900 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
            aria-label="Delete selected annotation"
            title="Delete the selected edit (Delete)"
          >
            Delete
          </button>
        )}

        {(tool === "whiteout" ||
          (tool === "select" && selectedWhiteoutAnnotation !== null)) && (
          <ColorSwatchGroup
            label="Whiteout color"
            presets={WHITEOUT_COLORS}
            value={selectedWhiteoutAnnotation?.color ?? whiteoutColor}
            customValue={customWhiteoutColor}
            onPreview={(hex) => applyWhiteoutColor(hex, { commit: false })}
            onCommit={(hex) => applyWhiteoutColor(hex, { commit: true })}
            eyedropperActive={eyedropper === "whiteout"}
            onEyedropperToggle={() =>
              setEyedropper((v) => (v === "whiteout" ? null : "whiteout"))
            }
            eyedropperLabel="Pick whiteout color from page"
          />
        )}

        {eyedropper && (
          <span className="shrink-0 text-xs text-neutral-500 dark:text-neutral-400">
            Tap the page to pick a color.
          </span>
        )}

        {/* Hint text keeps the row visibly purposeful when the active
            tool has no options. Kept short: the row never wraps, so a
            long hint would just scroll out of view on phones. */}
        {tool === "select" &&
          !selectedId &&
          !selectedTextAnnotation &&
          !textDraft && (
            <span className="shrink-0 text-xs text-neutral-500 dark:text-neutral-400">
              Tap an edit to select it, then drag to move or resize.
            </span>
          )}
        {tool === "whiteout" && (
          <span className="shrink-0 text-xs text-neutral-500 dark:text-neutral-400">
            Drag a box to cover content. To remove it from the file, see Options.
          </span>
        )}
        {tool === "pan" &&
          [
            { label: "Zoom out", sign: "\u2212", factor: 1 / ZOOM_STEP, isLast: view.zoom <= 1 },
            { label: "Zoom in", sign: "+", factor: ZOOM_STEP, isLast: view.zoom >= maxZoom },
          ].map((b) => (
            <button
              key={b.label}
              type="button"
              onClick={() => zoomBy(b.factor)}
              // Not `disabled`: the last step must not take the focus away.
              aria-disabled={b.isLast}
              aria-label={b.label}
              title={b.label}
              className="shrink-0 w-11 h-9 pointer-coarse:h-11 rounded-md text-lg leading-none border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
            >
              {b.sign}
            </button>
          ))}
        {tool === "pan" && (
          <span className="shrink-0 text-xs text-neutral-500 dark:text-neutral-400">
            Drag to move around, or tap what should be in the middle.
          </span>
        )}
      </div>
      </div>

      {/* Stage area. `touch-none` + the capture handlers implement
          pinch-to-zoom for every finger inside the container, even ones
          that land outside the page itself.
          On a very low screen (a phone on its side, a window at 400%) the
          tools take most of the height. The page then keeps 60 percent of it
          and the editor scrolls: with the wheel, or a finger on the tools,
          some of which always stay in sight. */}
      <div
        ref={containerRef}
        className="group/area relative flex-1 min-h-[60%] flex items-center justify-center p-4 sm:p-6 overflow-clip touch-none"
        onPointerDownCapture={onContainerPointerDownCapture}
        onPointerMoveCapture={onContainerPointerMoveCapture}
        onPointerUpCapture={onContainerPointerEndCapture}
        onPointerCancelCapture={onContainerPointerEndCapture}
      >
        {loadError && (
          <div role="alert" className="text-sm text-red-700 dark:text-red-400">
            {loadError}
          </div>
        )}
        {!loadError && (!image || !stage) && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-neutral-600 dark:text-neutral-400"
          >
            Rendering page…
          </div>
        )}
        {image && stage && layout && (
          <div
            // shrink-0: flex must never shrink the wrapper once the baked
            // layout outgrows the container, or the transform origin
            // (wrapper centre) would drift off the stage centre.
            className="shrink-0 will-change-transform"
            style={{
              transform: `translate(${view.panX}px, ${view.panY - keyboardShift}px) scale(${view.zoom / bakedZoom})`,
            }}
          >
          <div
            ref={stageRef}
            role="application"
            aria-label="Annotation area"
            aria-describedby="page-keyboard-hint"
            tabIndex={0}
            onKeyDown={onStageKeyDown}
            onKeyUp={onStageKeyUp}
            onBlur={settlePreview}
            className="relative bg-white shadow-2xl touch-none select-none overflow-clip outline-none"
            style={{ width: layout.w, height: layout.h, cursor: stageCursor }}
            onPointerDown={onStagePointerDown}
            onPointerMove={onStagePointerMove}
            onPointerUp={onStagePointerUp}
            onPointerCancel={onStagePointerCancel}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={image.displayUrl}
              alt={`Page ${pageNumber}`}
              draggable={false}
              className="absolute inset-0 h-full w-full pointer-events-none"
            />

            {/* Sharper re-render of the visible region while zoomed in.
                Positioned in stage coordinates, so it pans and scales
                with the page until the next settle refresh. Hidden (not
                cleared) at 100% so re-zooming shows the last crop while
                the fresh one renders. */}
            {zoomCrop && view.zoom > 1.05 && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={zoomCrop.url}
                alt=""
                aria-hidden
                data-zoom-crop
                draggable={false}
                className="absolute pointer-events-none"
                style={{
                  left: zoomCrop.rect.x * layout.w,
                  top: zoomCrop.rect.y * layout.h,
                  width: zoomCrop.rect.w * layout.w,
                  height: zoomCrop.rect.h * layout.h,
                }}
              />
            )}

            {/* Whiteout + ink live in SVG; clickable only with Select.
                Whiteouts come first, as in the thumbnail and the export:
                ink always stays on top of them. */}
            <svg
              className="absolute inset-0 h-full w-full"
              viewBox={`0 0 ${layout.w} ${layout.h}`}
              style={{
                pointerEvents: "none",
              }}
              aria-hidden
            >
              {whiteoutAnnotations.map((a) => {
                // Live rect: resize preview wins, then any move drag.
                const base =
                  live?.kind === "resize" && live.id === a.id
                    ? live.rect
                    : uprightRectToDisplay(a, rotation);
                const drag =
                  moveDrag && moveDrag.id === a.id ? moveDrag : null;
                const r = drag
                  ? { ...base, x: base.x + drag.dx, y: base.y + drag.dy }
                  : base;
                return (
                  <rect
                    key={a.id}
                    x={r.x * layout.w}
                    y={r.y * layout.h}
                    width={r.w * layout.w}
                    height={r.h * layout.h}
                    fill={a.color ?? "#ffffff"}
                    stroke={
                      selectedId === a.id ? "#2563eb" : "#d4d4d4"
                    }
                    strokeDasharray={selectedId === a.id ? "" : "4 3"}
                    strokeWidth={selectedId === a.id ? 2 : 1}
                    style={{
                      // An armed eyedropper must sample through the
                      // annotation to the page underneath.
                      pointerEvents:
                        tool === "select" && !eyedropper ? "auto" : "none",
                      cursor:
                        tool === "select"
                          ? selectedId === a.id
                            ? "move"
                            : "pointer"
                          : undefined,
                    }}
                    onPointerDown={(e) => onAnnotationPointerDown(e, a)}
                  />
                );
              })}

              {live?.kind === "whiteout" && (
                <rect
                  x={live.rect.x * layout.w}
                  y={live.rect.y * layout.h}
                  width={live.rect.w * layout.w}
                  height={live.rect.h * layout.h}
                  fill={whiteoutColor}
                  stroke="#2563eb"
                  strokeDasharray="4 3"
                />
              )}

              {tapTarget?.kind === "corner" && (
                <circle
                  cx={tapTarget.start.x * layout.w}
                  cy={tapTarget.start.y * layout.h}
                  r={5}
                  fill="#ffffff"
                  stroke="#2563eb"
                  strokeWidth={2}
                />
              )}

              <g onPointerDown={onInkPointerDown}>{inkLayer}</g>

              {live?.kind === "ink" && (
                <path
                  d={inkSvgPath(live.points, layout.w, layout.h)}
                  fill="none"
                  stroke={color}
                  strokeWidth={Math.max(1, inkWidth * layoutMinDim)}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
            </svg>

            {/* Resize handles around the selected whiteout or drawing.
                Hidden while it is being moved: the box is following the
                finger and the dots would lag it. */}
            {hasHandles && resizable && resizableBox && (
              <>
                {resizable.kind === "ink" && (
                  <div
                    className="absolute border border-dashed border-blue-500 pointer-events-none"
                    style={{
                      left: resizableBox.x * layout.w,
                      top: resizableBox.y * layout.h,
                      width: resizableBox.w * layout.w,
                      height: resizableBox.h * layout.h,
                    }}
                  />
                )}
                <ResizeHandles
                  label={
                    resizable.kind === "ink"
                      ? "Resize drawing"
                      : "Resize whiteout"
                  }
                  left={resizableBox.x * layout.w}
                  top={resizableBox.y * layout.h}
                  width={resizableBox.w * layout.w}
                  height={resizableBox.h * layout.h}
                  coarse={coarsePointer}
                  cornersOnly={resizable.kind === "ink"}
                  onHandleDown={(e, h) => onResizeHandleDown(e, resizable, h)}
                />
              </>
            )}

            {/* Text annotations as DOM so editing/moving feels native. */}
            {textAnnotations.map((a) => {
              if (textDraft && textDraft.id === a.id) return null;
              return (
                <div
                  key={a.id}
                  className={[
                    "absolute",
                    tool === "select" && !eyedropper
                      ? selectedId === a.id
                        ? "cursor-move"
                        : "cursor-pointer"
                      : "pointer-events-none",
                    selectedId === a.id
                      ? // ring (box-shadow), NOT outline: Chrome leaves
                        // stale outline fragments behind when the element
                        // moves inside a scaled/composited layer.
                        "ring-2 ring-blue-500 rounded-sm forced-colors:outline-2"
                      : "",
                  ].join(" ")}
                  style={textStyle(a)}
                  onPointerDown={(e) => onAnnotationPointerDown(e, a)}
                  onDoubleClick={() => onTextDoubleClick(a)}
                >
                  {a.text}
                </div>
              );
            })}

            {/* The one text box currently being typed. The wrapper owns
                position + rotation so the resize handles rotate with the
                box; the native textarea resize grip is replaced by the
                same 8-dot handles the whiteout uses. */}
            {textDraft && draftDisplay && (
              <div
                className="absolute"
                style={{
                  left: draftDisplay.x * layout.w,
                  top: draftDisplay.y * layout.h,
                  // What is typed is where it will stay, not the frame.
                  transform: `rotate(${draftAngle}deg) translate(${-TEXT_BOX_EDGE.x}px, ${textShift * draftFontPx - TEXT_BOX_EDGE.y}px)`,
                  transformOrigin: "top left",
                }}
              >
                <textarea
                  ref={textareaRef}
                  value={textDraft.value}
                  rows={Math.max(2, draftRows)}
                  aria-label="Text annotation content"
                  placeholder={TEXT_BOX_PLACEHOLDER}
                  onChange={(e) =>
                    setTextDraft((d) =>
                      d ? { ...d, value: e.target.value } : d
                    )
                  }
                  onBlur={(e) => {
                    // The whole window lost focus, not the box: it comes
                    // back with the window.
                    if (document.activeElement === e.currentTarget) return;
                    // A resize-handle drag can steal focus mid-gesture;
                    // the end of the drag refocuses, so don't commit.
                    if (gestureRef.current?.kind === "textBox") return;
                    // Focus moving into the toolbar (size slider, presets)
                    // keeps the draft open so it can be styled while typing;
                    // tool switches and Done commit explicitly, everything
                    // else commits here.
                    const to = e.relatedTarget as HTMLElement | null;
                    if (to && toolbarRef.current?.contains(to)) return;
                    commitTextDraft();
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                  className={[
                    "block bg-white/80 dark:bg-white/80 border border-blue-500 rounded-sm px-0.5 focus:outline-hidden focus:ring-2 focus:ring-blue-400 resize-none placeholder:text-neutral-600",
                    // CSS mins apply until the handles set an explicit box.
                    textDraft.boxW == null ? "min-h-[2.5em]" : "",
                  ].join(" ")}
                  style={{
                    color: textDraft.color,
                    fontSize: draftFontPx,
                    lineHeight: TEXT_LINE_HEIGHT,
                    fontFamily: ANNOTATION_FONT_FAMILY,
                    fontKerning: "none",
                    tabSize: 4,
                    maxWidth: draftRoom,
                    maxHeight:
                      textDraft.boxH == null ? draftRoomBelow : undefined,
                    width: draftWidth,
                    height:
                      textDraft.boxH != null
                        ? textDraft.boxH * layout.h
                        : undefined,
                  }}
                />
                <ResizeHandles
                  label="Resize text box"
                  left={0}
                  top={0}
                  width={draftBox.w}
                  height={draftBox.h}
                  coarse={coarsePointer}
                  onHandleDown={onDraftHandleDown}
                />
              </div>
            )}
          </div>
          </div>
        )}

        {/* The page's focus frame. Around the page itself it would be cut
            off, because the page fills this area or is zoomed beyond it. */}
        <div
          aria-hidden
          data-testid="page-focus-frame"
          className="pointer-events-none absolute inset-0 hidden border-2 border-blue-600 group-has-[[role=application]:focus-visible]/area:block"
        />

        <p id="page-keyboard-hint" className="sr-only">
          {KEYBOARD_HINTS[tool]}
        </p>
        <p role="status" className="sr-only">
          {spoken}
        </p>

        {/* Transient hint toast — fades in/out above the zoom pill. Kept
            mounted so the opacity transition can fade the text out. */}
        <div
          role="status"
          aria-live="polite"
          data-testid="editor-toast"
          className={[
            "absolute bottom-16 left-1/2 -translate-x-1/2 max-w-[calc(100%-2rem)] px-4 py-2 rounded-lg text-sm text-center",
            "bg-neutral-900/90 text-white dark:bg-white/95 dark:text-neutral-900 shadow-lg backdrop-blur",
            "pointer-events-none transition-opacity duration-500",
            toastVisible ? "opacity-100" : "opacity-0",
          ].join(" ")}
        >
          {toastMsg}
        </div>

        {/* Zoom indicator + reset — shown only while zoomed in. */}
        {view.zoom !== 1 && (
          <button
            type="button"
            // The button goes, and the focus must not go with it.
            onClick={() => andKeepFocus(resetView)}
            title="Back to 100%"
            className="absolute bottom-4 left-1/2 -translate-x-1/2 px-3 h-8 rounded-full text-xs font-medium bg-neutral-900/80 text-white dark:bg-white/90 dark:text-neutral-900 shadow-lg backdrop-blur tabular-nums pointer-coarse:before:absolute pointer-coarse:before:-inset-1.5"
          >
            {Math.round(view.zoom * 100)}% · Reset
          </button>
        )}
      </div>

      {showHelp && <EditorHelpOverlay onClose={() => setShowHelp(false)} />}
      {signaturePadOpen && (
        <SignaturePad
          colors={SIGNATURE_COLORS}
          hasSaved={savedSignature !== null}
          onForget={forgetSignature}
          onUse={placeDrawnSignature}
          drawing={padDrawing}
          onClose={(drawing) => {
            setPadDrawing(drawing);
            setSignaturePadOpen(false);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Help overlay — what each tool does, in plain words
// ---------------------------------------------------------------------------

/** One entry per tool, mirroring the toolbar's order and icons. */
const HELP_TOPICS: {
  name: string;
  icon: React.ReactNode;
  body: string;
}[] = [
  {
    name: "Select",
    icon: <CursorIcon />,
    body: "Tap any edit (text, ink, whiteout) to select it: its color and size controls appear in the toolbar. Drag the selected edit to move it, or press “Tap to place” and tap where it should go. A selected whiteout (or a text box while typing) gets round handles to resize. A selected drawing or signature gets them on its corners. Drag a handle, or tap it and then tap where it should go. To change existing text, select it and hit “Edit text”, or double-tap it.",
  },
  {
    name: "Move",
    icon: <HandIcon />,
    body: "Zoom with the + and − buttons, then drag to move around the page or tap what should be in the middle. With any tool you can also pinch with two fingers (or ctrl+scroll on a trackpad).",
  },
  {
    name: "Text",
    icon: <TextIcon />,
    body: "Tap anywhere on the page and start typing. Pick a color and size in the toolbar; drag the round handles to shape the box. Tapping elsewhere finishes the text — it does NOT edit other text; use Select for that.",
  },
  {
    name: "Draw",
    icon: <PenIcon />,
    body: "Freehand ink on the page. Pick pen color and width in the toolbar. To sign, press “New signature”: you get a large area to sign on, then tap the page where the signature should go. If you save it, “Insert signature” puts it on any page. The copy is on this device. This app does not upload it, but a backup of the device may contain it. “Forget signature” deletes it. You can also keep a stroke you drew on a page: select it and press “Save as signature”.",
  },
  {
    name: "Whiteout",
    icon: <WhiteoutIcon />,
    body: "Drag a box to cover existing content, or tap two opposite corners of it: white to blend with paper, black for redaction-style blocks, or any custom color (the eyedropper matches the page). What is underneath stays in the downloaded file unless you turn on “Remove hidden content” under Options. Type replacement text on top with the Text tool.",
  },
];

function EditorHelpOverlay(props: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);
  useBackToClose(props.onClose);
  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Editor help"
      // Not `absolute`: the editor behind it may be scrolled.
      className="outline-none fixed inset-0 z-10 flex items-center justify-center p-4"
    >
      <div
        className="absolute inset-0 bg-black/40 dark:bg-black/60"
        onClick={props.onClose}
        aria-hidden
      />
      <div className="relative w-full max-w-md max-h-full overflow-y-auto rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            How the editing tools work
          </h2>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close help"
            className="h-8 w-8 pointer-coarse:h-11 pointer-coarse:w-11 rounded-md text-neutral-500 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center justify-center"
            title="Close (Esc)"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <ul className="flex flex-col gap-3">
          {HELP_TOPICS.map((t) => (
            <li key={t.name} className="flex gap-3">
              <span className="shrink-0 h-8 w-8 rounded-md border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-800 text-neutral-700 dark:text-neutral-200 inline-flex items-center justify-center">
                {t.icon}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-medium text-neutral-900 dark:text-neutral-100">
                  {t.name}
                </span>
                <span className="block text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
                  {t.body}
                </span>
              </span>
            </li>
          ))}
        </ul>

        <p className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400 border-t border-neutral-200 dark:border-neutral-800 pt-3">
          Without a mouse: press Tab until the page has a frame. Enter then adds
          a text or whiteout, or selects the next edit. The arrow keys move it,
          Shift with the arrow keys resizes a whiteout or drawing, and Delete
          removes it. With the Move tool, plus and minus zoom and the arrow keys
          move around.
        </p>
        <p className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
          Everything saves automatically — closing the editor never loses
          work. Every change is undoable with the ⟲ / ⟳ buttons
          (Cmd/Ctrl+Z), and “Clear edits” removes everything on
          this page at once.
        </p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stage pieces
// ---------------------------------------------------------------------------

/**
 * The saved strokes. A component of its own so a running gesture does not
 * redraw them: its props only change with the edits, the selection and the
 * zoom (`moving` is set only while one of these strokes is dragged). It
 * takes no callback, because a new function would redraw it too: presses
 * are handled by the parent, which finds the stroke by `data-ink`.
 */
function InkLayer(props: {
  strokes: InkAnnotation[];
  rotation: PageItem["rotation"];
  /** Layout pixel size of the stage. */
  w: number;
  h: number;
  selectedId: string | null;
  selectable: boolean;
  hitWidth: number;
  moving: InkTransform | null;
}) {
  const { strokes, rotation, w, h, selectedId, selectable, moving } = props;
  const items = strokes.map((ann) => ({
    ann,
    d: inkStrokes(
      ann.points.map((p) => uprightPointToDisplay(p, rotation)),
      ann.starts
    )
      .map((stroke) => inkSvgPath(stroke, w, h))
      .join(" "),
  }));
  /** Scaled together with the stroke it is as thick as it will be after that. */
  const lineWidth = (ann: InkAnnotation) => {
    const scale = moving?.id === ann.id ? moving.scale : 1;
    return Math.max(1, inkLineWidth(ann.width * scale, w, h)) / scale;
  };
  const transformOf = (id: string) =>
    moving && moving.id === id
      ? `translate(${moving.dx * w} ${moving.dy * h}) scale(${moving.scale})`
      : undefined;
  const cursorOf = (id: string) =>
    selectable ? (selectedId === id ? "move" : "pointer") : undefined;
  return (
    <g
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ pointerEvents: selectable ? "stroke" : "none" }}
    >
      {/* Invisible wide copies, easy to hit with a finger. All of them lie
          below the visible strokes, so a tap right on a stroke gets it. */}
      {items.map(({ ann, d }) => (
        <path
          key={ann.id}
          data-ink={ann.id}
          d={d}
          stroke="transparent"
          strokeWidth={Math.max(lineWidth(ann), props.hitWidth)}
          transform={transformOf(ann.id)}
          style={{ cursor: cursorOf(ann.id) }}
        />
      ))}
      {items.map(({ ann, d }) => (
        <g key={ann.id} transform={transformOf(ann.id)}>
          {selectedId === ann.id && (
            <path
              d={d}
              stroke="#60a5fa"
              strokeOpacity={0.5}
              strokeWidth={lineWidth(ann) + 6}
              style={{ pointerEvents: "none" }}
            />
          )}
          <path
            data-ink={ann.id}
            d={d}
            stroke={ann.color}
            strokeWidth={lineWidth(ann)}
            style={{ cursor: cursorOf(ann.id) }}
            />
        </g>
      ))}
    </g>
  );
}

/**
 * Resize dots around a box. Each has an invisible grab area larger than
 * the dot; it shrinks on small boxes so the areas do not cover each other
 * or the middle of the box, which is where it is moved.
 */
function ResizeHandles(props: {
  /** Start of the accessible name; the handle id follows. */
  label: string;
  /** Box in px, relative to the positioned parent. */
  left: number;
  top: number;
  width: number;
  height: number;
  coarse: boolean;
  cornersOnly?: boolean;
  onHandleDown: (e: ReactPointerEvent<Element>, handle: ResizeHandle) => void;
}) {
  const { left, top, width, height } = props;
  const max = (props.coarse ? HANDLE_HIT_PX.coarse : HANDLE_HIT_PX.fine) / 2;
  // Half the grab area: at least the dot (7 px), at most a quarter side.
  const reach = (side: number) => Math.max(7, Math.min(max, side / 4));
  // The area is placed from inside the dot's 2 px border.
  const insetX = 5 - reach(width);
  const insetY = 5 - reach(height);
  const handles = RESIZE_HANDLES.filter(
    (h) =>
      (h.x !== 0.5 ||
        (!props.cornersOnly && width >= MIN_EDGE_HANDLE_SIDE_PX)) &&
      (h.y !== 0.5 ||
        (!props.cornersOnly && height >= MIN_EDGE_HANDLE_SIDE_PX))
  );
  return handles.map((h) => (
    <div
      key={h.h}
      aria-label={`${props.label} ${h.h}`}
      className="absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-blue-600 bg-white shadow"
      style={{
        left: left + h.x * width,
        top: top + h.y * height,
        cursor: h.cursor,
        touchAction: "none",
      }}
      // preventDefault keeps a mouse-drag from blurring the text box
      // (mousedown's default is the focus change).
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => props.onHandleDown(e, h.h)}
    >
      <span
        aria-hidden
        className="absolute"
        style={{ left: insetX, right: insetX, top: insetY, bottom: insetY }}
      />
    </div>
  ));
}

// ---------------------------------------------------------------------------
// Small presentational pieces
// ---------------------------------------------------------------------------

function ToolButton(props: {
  active: boolean;
  onClick: () => void;
  label: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-label={props.label}
      aria-pressed={props.active}
      title={props.title}
      className={[
        "min-w-12 px-1.5 inline-flex flex-col items-center justify-center gap-0.5",
        props.active
          ? "bg-blue-600 text-white"
          : "text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800",
      ].join(" ")}
    >
      {props.children}
      <span className="text-[11px] leading-none">
        {props.label.replace(" tool", "")}
      </span>
    </button>
  );
}

/**
 * Preset color swatches + a free-choice swatch (native color picker
 * styled as a wheel) + an eyedropper toggle that samples a color off the
 * page bitmap. Preset clicks and closing the native picker call
 * `onCommit`; live picker movement calls `onPreview`, so a selected
 * annotation can restyle live without burning an undo entry per step.
 */
function ColorSwatchGroup(props: {
  label: string;
  presets: readonly { id: string; value: string; label: string }[];
  /** The currently active color (highlights the matching swatch). */
  value: string;
  /** Last custom pick; the wheel swatch shows it (or a rainbow when unset). */
  customValue: string | null;
  onPreview: (hex: string) => void;
  onCommit: (hex: string) => void;
  eyedropperActive: boolean;
  onEyedropperToggle: () => void;
  eyedropperLabel: string;
}) {
  const customActive = !props.presets.some((c) => c.value === props.value);
  const customInputRef = useRef<HTMLInputElement>(null);
  const onCommitRef = useRef(props.onCommit);
  useEffect(() => {
    onCommitRef.current = props.onCommit;
  }, [props.onCommit]);
  // The native `change` event fires once when the picker closes; React's
  // onChange maps to `input` (every drag step), so committing the final
  // pick needs a manual listener.
  useEffect(() => {
    const el = customInputRef.current;
    if (!el) return;
    const commit = () => onCommitRef.current(el.value);
    el.addEventListener("change", commit);
    return () => el.removeEventListener("change", commit);
  }, []);
  return (
    <div
      role="group"
      aria-label={props.label}
      className="shrink-0 flex items-center gap-1 px-1.5 h-9 pointer-coarse:h-11 pointer-coarse:gap-4 pointer-coarse:px-2.5 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900"
    >
      {props.presets.map((c) => (
        <button
          key={c.id}
          type="button"
          onClick={() => props.onCommit(c.value)}
          aria-label={`${props.label} ${c.label}`}
          aria-pressed={props.value === c.value}
          title={c.label}
          className={[
            // The invisible frame makes it large enough for a finger.
            "relative h-5 w-5 pointer-coarse:before:absolute pointer-coarse:before:-inset-x-2 pointer-coarse:before:-inset-y-3 rounded-full border-2 forced-color-adjust-none",
            props.value === c.value
              ? "border-blue-500 ring-2 ring-blue-400/40"
              : "border-neutral-300 dark:border-neutral-600",
          ].join(" ")}
          style={{ backgroundColor: c.value }}
        />
      ))}
      <label
        title="Custom color"
        className={[
          "relative h-5 w-5 rounded-full border-2 cursor-pointer forced-color-adjust-none",
          // The input itself is invisible.
          "has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-blue-600 dark:has-focus-visible:outline-blue-400",
          "pointer-coarse:before:absolute pointer-coarse:before:-inset-x-2 pointer-coarse:before:-inset-y-3",
          customActive
            ? "border-blue-500 ring-2 ring-blue-400/40"
            : "border-neutral-300 dark:border-neutral-600",
        ].join(" ")}
        style={{
          background:
            props.customValue ??
            "conic-gradient(#ef4444, #f59e0b, #84cc16, #06b6d4, #6366f1, #d946ef, #ef4444)",
        }}
      >
        <input
          ref={customInputRef}
          type="color"
          // The seed only matters before the first pick — any valid hex.
          value={props.customValue ?? "#10b981"}
          aria-label={`${props.label}: custom`}
          onChange={(e) => props.onPreview(e.target.value)}
          className="absolute inset-0 h-full w-full opacity-0 cursor-pointer"
        />
      </label>
      <button
        type="button"
        onClick={props.onEyedropperToggle}
        aria-label={props.eyedropperLabel}
        aria-pressed={props.eyedropperActive}
        title="Eyedropper — tap the page to pick its color"
        className={[
          "h-6 w-6 pointer-coarse:h-11 pointer-coarse:w-9 rounded inline-flex items-center justify-center",
          props.eyedropperActive
            ? "bg-blue-600 text-white"
            : "text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800",
        ].join(" ")}
      >
        <EyedropperIcon />
      </button>
    </div>
  );
}

/**
 * Preset + slider size control shared by the Text and Draw tools. The
 * slider always reflects the size of whatever is active — the next
 * text/stroke, the open text draft, or the selected annotation — so
 * clicking a preset moves the slider and vice versa. Slider drags call
 * `onPreview` per step and `onCommit` once on release (single undo
 * step); preset clicks commit immediately. Values are fractions of the
 * page's min dimension, displayed ×1000 as a friendly unitless number.
 */
function SliderSizeControl(props: {
  label: string;
  sliderLabel: string;
  presets: readonly { id: string; label: string; value: number }[];
  min: number;
  max: number;
  value: number;
  onPreview: (size: number) => void;
  onCommit: (size: number) => void;
}) {
  const sliderValue = sizeToSliderValue(props.value);
  /** The slider was moved and that is not committed yet. */
  const previewingRef = useRef(false);
  const finishPreview = (el: HTMLInputElement) => {
    // Tabbing past the slider must not touch the size.
    if (!previewingRef.current) return;
    previewingRef.current = false;
    props.onCommit(sliderValueToSize(Number(el.value)));
  };
  return (
    <div
      role="group"
      aria-label={props.label}
      className="shrink-0 flex items-center h-9 pointer-coarse:h-11 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
    >
      {props.presets.map((o) => {
        const active = sizeToSliderValue(o.value) === sliderValue;
        return (
          <button
            key={o.id}
            type="button"
            onClick={() => props.onCommit(o.value)}
            aria-pressed={active}
            title={`${props.label}: ${o.label} (${sizeToSliderValue(o.value)})`}
            className={[
              "px-2.5 pointer-coarse:min-w-11 h-full text-xs font-medium",
              active
                ? "bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                : "text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800",
            ].join(" ")}
          >
            {o.label}
          </button>
        );
      })}
      <div className="w-px self-stretch bg-neutral-200 dark:bg-neutral-700" />
      <input
        type="range"
        min={sizeToSliderValue(props.min)}
        max={sizeToSliderValue(props.max)}
        step={1}
        value={sliderValue}
        aria-label={props.sliderLabel}
        onChange={(e) => {
          previewingRef.current = true;
          props.onPreview(sliderValueToSize(Number(e.target.value)));
        }}
        onPointerUp={(e) => finishPreview(e.currentTarget)}
        onBlur={(e) => finishPreview(e.currentTarget)}
        // Any key: arrows, Page Up / Down, Home and End all move a slider.
        onKeyUp={(e) => finishPreview(e.currentTarget)}
        className="w-20 sm:w-24 pointer-coarse:h-11 mx-2 accent-blue-600"
      />
      <span
        className="pr-2 text-xs tabular-nums text-neutral-500 dark:text-neutral-400 w-7 text-right select-none"
        aria-hidden
      >
        {sliderValue}
      </span>
    </div>
  );
}

function BackIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polyline points="15 18 9 12 15 6" />
    </svg>
  );
}

function CursorIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M4 3l7 17 2.5-6.5L20 11z" />
    </svg>
  );
}

function HandIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2" />
      <path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2" />
      <path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8" />
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
    </svg>
  );
}

function TextIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polyline points="4 7 4 4 20 4 20 7" />
      <line x1="12" y1="4" x2="12" y2="20" />
      <line x1="9" y1="20" x2="15" y2="20" />
    </svg>
  );
}

function PenIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 19l7-7 3 3-7 7-3-3z" />
      <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" />
      <path d="M2 2l7.586 7.586" />
      <circle cx="11" cy="11" r="2" />
    </svg>
  );
}

function WhiteoutIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="4" y="7" width="16" height="10" rx="1" />
      <line x1="4" y1="12" x2="20" y2="12" strokeDasharray="2 2" />
    </svg>
  );
}

function EyedropperIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="m2 22 1-1h3l9-9" />
      <path d="M3 21v-3l9-9" />
      <path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z" />
    </svg>
  );
}

function UndoIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 7v6h6" />
      <path d="M21 17a9 9 0 0 0-15-6.7L3 13" />
    </svg>
  );
}

function RedoIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M21 7v6h-6" />
      <path d="M3 17a9 9 0 0 1 15-6.7L21 13" />
    </svg>
  );
}

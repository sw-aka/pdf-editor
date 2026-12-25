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
 *     the first change of the session (commit, undo, or redo) passes
 *     `record: true`, everything after passes `record: false`. Toolbar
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
 * Saved signature: a selected ink stroke can be persisted
 * (localStorage, see `src/lib/signature.ts`) and re-stamped centered on
 * any page from the Draw tool, then positioned with Select.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { userMessage } from "@/lib/app-files";
import {
  ANNOTATION_FONT_FAMILY,
  TEXT_LINE_HEIGHT,
  displayPointToUpright,
  drawAnnotationsUpright,
  displayRectToUpright,
  displayTextAngle,
  inkSvgPath,
  textAngleForRotation,
  uprightPointToDisplay,
  uprightRectToDisplay,
  type InkAnnotation,
  type NormPoint,
  type NormRect,
  type PageAnnotation,
  type TextAnnotation,
  type WhiteoutAnnotation,
} from "@/lib/annotations";
import {
  loadSavedSignature,
  placeSignature,
  signatureFromInk,
  storeSavedSignature,
} from "@/lib/signature";
import type { PageItem } from "./SortablePage";

/** Upright page bitmap + dimensions, provided by the parent on open. */
export type EditorPageImage = {
  /** Data URL already rotated to the page's current display rotation. */
  displayUrl: string;
  /** Pixel dimensions of the upright (rotation 0) bitmap. */
  uprightWidth: number;
  uprightHeight: number;
};

type Tool = "select" | "pan" | "text" | "draw" | "whiteout";

const COLORS = [
  { id: "black", value: "#1a1a1a", label: "Black" },
  { id: "blue", value: "#2563eb", label: "Blue" },
  { id: "red", value: "#dc2626", label: "Red" },
] as const;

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

/** Continuous pen-width range (slider shows 1–40; S/M/L = 4/8/14). */
const INK_WIDTH_MIN = 0.001;
const INK_WIDTH_MAX = 0.04;

/**
 * A text-tool pointer that travels further than this between down and up
 * is a drag / aborted pinch, not a tap — no text box is placed.
 */
const TEXT_TAP_MAX_MOVEMENT_PX = 8;

/**
 * Minimum spacing between recorded ink samples, in page-normalized
 * units (~2px on a typical stage). Below this, pointer jitter dominates
 * and the smoothed curve picks up wobble.
 */
const MIN_INK_SAMPLE_DIST = 0.0035;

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

/** Smallest whiteout dimension a resize can shrink to (display-normalized). */
const MIN_WHITEOUT_RESIZE = 0.01;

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

/** In-progress text edit — not committed until blur / Escape / close. */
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
   * Draft-only: the committed annotation has no box, text never wraps.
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

  // In-progress gesture state (display space, normalized).
  const [draftStroke, setDraftStroke] = useState<NormPoint[] | null>(null);
  const [draftRect, setDraftRect] = useState<NormRect | null>(null);
  const rectStartRef = useRef<NormPoint | null>(null);
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  /** Pointerdown position of a potential text-placement tap (client px). */
  const textTapStartRef = useRef<{ x: number; y: number } | null>(null);
  /**
   * Live move of an already-selected annotation (any kind): display-space
   * delta from where the drag started. Only a pointerdown on the item
   * that is ALREADY selected starts one — the first tap only selects, so
   * a stray swipe while navigating can't shove annotations around.
   */
  const [moveDrag, setMoveDrag] = useState<{
    id: string;
    dx: number;
    dy: number;
  } | null>(null);
  const moveDragStartRef = useRef<NormPoint | null>(null);

  // Fine-grained per-page history. The stacks live in the parent-owned
  // `history` object so they survive close/reopen; this version counter
  // just forces a re-render (button disabled states) after mutations.
  const [, setHistoryVersion] = useState(0);
  const bumpHistory = useCallback(() => setHistoryVersion((v) => v + 1), []);
  /** Whether this session has already recorded its single global undo entry. */
  const recordedRef = useRef(false);

  const annotationsRef = useRef(annotations);
  useEffect(() => {
    annotationsRef.current = annotations;
  }, [annotations]);

  const pushChange = useCallback(
    (next: PageAnnotation[], opts: { record: boolean }) => {
      onChangeAnnotations(next, {
        record: opts.record && !recordedRef.current,
      });
      if (opts.record) recordedRef.current = true;
    },
    [onChangeAnnotations]
  );

  /** Commit a completed gesture: pushes local history + the parent update. */
  const commit = useCallback(
    (next: PageAnnotation[]) => {
      historyRecord(history, annotationsRef.current);
      bumpHistory();
      pushChange(next, { record: true });
    },
    [history, bumpHistory, pushChange]
  );

  const localUndo = useCallback(() => {
    const prev = historyPopUndo(history, annotationsRef.current);
    if (!prev) return;
    bumpHistory();
    setSelectedId(null);
    // `record: true`: an undo of a previous session's edit is this
    // session's first change and must be capturable by the toolbar Undo.
    pushChange(prev, { record: true });
  }, [history, bumpHistory, pushChange]);

  const localRedo = useCallback(() => {
    const next = historyPopRedo(history, annotationsRef.current);
    if (!next) return;
    bumpHistory();
    setSelectedId(null);
    pushChange(next, { record: true });
  }, [history, bumpHistory, pushChange]);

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
    setToastMsg(message);
    setToastVisible(true);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastVisible(false), 4500);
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
    setTextDraft(null);
    const current = annotationsRef.current;
    const trimmed = draft.value.replace(/\s+$/g, "");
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
        text: trimmed,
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
      commit(current.filter((a) => a.id !== draft.id));
    } else if (trimmed !== existing.text) {
      commit(
        current.map((a) =>
          a.id === draft.id ? { ...existing, text: trimmed } : a
        )
      );
    }
  }, [commit, showToast]);

  const commitTextDraftRef = useRef(commitTextDraft);
  useEffect(() => {
    commitTextDraftRef.current = commitTextDraft;
  }, [commitTextDraft]);

  const deleteSelected = useCallback(() => {
    const id = selectedIdRef.current;
    if (!id) return;
    setSelectedId(null);
    commit(annotationsRef.current.filter((a) => a.id !== id));
  }, [commit]);

  // -------------------------------------------------------------------------
  // Saved signature — persist one ink stroke and re-stamp it on any page
  //
  // "Save as signature" (Select tool, ink selected) stores the stroke
  // shape-normalized in localStorage; "Insert signature" (Draw tool)
  // stamps it centered on the page, upright in *display* space so it
  // always reads correctly regardless of page rotation, then hands it to
  // the Select tool for positioning. See `src/lib/signature.ts`.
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
      image.uprightHeight
    );
    if (!sig) return;
    setSavedSignature(sig);
    storeSavedSignature(sig);
    setSignatureJustSaved(true);
    if (signatureFlashRef.current) clearTimeout(signatureFlashRef.current);
    signatureFlashRef.current = setTimeout(
      () => setSignatureJustSaved(false),
      1500
    );
  };

  const insertSignature = () => {
    if (!savedSignature || !layout) return;
    commitTextDraftRef.current();
    const placed = placeSignature(savedSignature, layout.w, layout.h);
    const ann: InkAnnotation = {
      id: genAnnotationId(),
      kind: "ink",
      points: placed.points.map((p) => displayPointToUpright(p, rotation)),
      width: Math.min(
        INK_WIDTH_MAX,
        Math.max(INK_WIDTH_MIN, placed.widthFrac)
      ),
      color: savedSignature.color,
    };
    commit([...annotationsRef.current, ann]);
    // Hand straight to Select so the user can drag it into position.
    setTool("select");
    setEyedropper(null);
    setSelectedId(ann.id);
    setInkWidth(ann.width);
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

  /** Annotations as they were before the current slider drag started. */
  const sizeDragBaseRef = useRef<PageAnnotation[] | null>(null);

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
    if (opts.commit && !sizeDragBaseRef.current && current === clamped) {
      return;
    }
    const next = annotationsRef.current.map((a) => {
      if (a.id !== selId) return a;
      if (a.kind === "text") return { ...a, size: clamped };
      if (a.kind === "ink") return { ...a, width: clamped };
      return a;
    });
    if (opts.commit) {
      const base = sizeDragBaseRef.current ?? annotationsRef.current;
      sizeDragBaseRef.current = null;
      historyRecord(history, base);
      bumpHistory();
      pushChange(next, { record: true });
    } else {
      if (!sizeDragBaseRef.current) {
        sizeDragBaseRef.current = annotationsRef.current;
      }
      pushChange(next, { record: false });
    }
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
    const clamped = Math.min(INK_WIDTH_MAX, Math.max(INK_WIDTH_MIN, width));
    setInkWidth(clamped);
    applySizeToSelected("ink", clamped, opts);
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
    if (next === "select" || next === "draw" || next === "whiteout") {
      commitTextDraftRef.current();
    }
    // Reaching for another tool means the user found their way — don't
    // let a stale abandoned-draft streak fire the hint later.
    emptyDraftStreakRef.current = 0;
    setSelectedId(null);
    setEyedropper(null);
    setTool(next);
  };

  /** Annotations as they were before a live color preview started. */
  const colorDragBaseRef = useRef<PageAnnotation[] | null>(null);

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
    if (opts.commit && !colorDragBaseRef.current && current === hex) return;
    const next = annotationsRef.current.map((a) =>
      a.id === selId ? { ...a, color: hex } : a
    );
    if (opts.commit) {
      const base = colorDragBaseRef.current ?? annotationsRef.current;
      colorDragBaseRef.current = null;
      historyRecord(history, base);
      bumpHistory();
      pushChange(next, { record: true });
    } else {
      if (!colorDragBaseRef.current) {
        colorDragBaseRef.current = annotationsRef.current;
      }
      pushChange(next, { record: false });
    }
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
    setTextDraft(null);
    setSelectedId(null);
    if (annotationsRef.current.length === 0) return;
    commit([]);
  };

  /** Commit any pending text, then close. Used by Done / backdrop / Escape. */
  const handleClose = useCallback(() => {
    commitTextDraftRef.current();
    onClose();
  }, [onClose]);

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
  const layout = stage
    ? {
        w: Math.max(1, Math.round(stage.w * bakedZoom)),
        h: Math.max(1, Math.round(stage.h * bakedZoom)),
      }
    : null;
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

  const MAX_ZOOM = 5;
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
  /**
   * Active pan-tool drag: the owning pointer, its start position, and the
   * pan offset at that moment. Bound to one pointerId — without that, a
   * second finger's moves also feed the pan and the view jumps between
   * fingers instead of pinch-zooming.
   */
  const panDragRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    panX: number;
    panY: number;
  } | null>(null);

  /** Pan is clamped so the stage can never be flung fully out of view. */
  const clampPan = (v: number, dim: number, zoom: number) => {
    const limit = ((zoom - 1) * dim) / 2;
    return Math.min(limit, Math.max(-limit, v));
  };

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

  const onContainerPointerDownCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch") return;
    const pts = activePointersRef.current;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      // Second finger = pinch. Throw away whatever the first finger
      // started (drawing OR panning) and lock the tools out for this
      // gesture — the pinch handler owns the view from here.
      setDraftStroke(null);
      setDraftRect(null);
      rectStartRef.current = null;
      panDragRef.current = null;
      setMoveDrag(null);
      moveDragStartRef.current = null;
      setWhiteoutResizeRect(null);
      whiteoutResizeRef.current = null;
      draftResizeRef.current = null;
      suppressToolsRef.current = true;
      const [a, b] = [...pts.values()];
      pinchRef.current = {
        dist0: Math.hypot(b.x - a.x, b.y - a.y) || 1,
        mid0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        zoom0: viewRef.current.zoom,
        pan0: { x: viewRef.current.panX, y: viewRef.current.panY },
      };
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
      MAX_ZOOM,
      Math.max(1, pinch.zoom0 * (dist / pinch.dist0))
    );
    setView(anchoredView(pinch.mid0, mid, pinch.zoom0, pinch.pan0, zoom));
  };

  const onContainerPointerEndCapture = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch") return;
    const pts = activePointersRef.current;
    pts.delete(e.pointerId);
    if (pts.size < 2) pinchRef.current = null;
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
          MAX_ZOOM,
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
  }, [anchoredView, stage]);

  const resetView = () => {
    setView({ zoom: 1, panX: 0, panY: 0 });
    setBakedZoom(1);
  };

  // -------------------------------------------------------------------------
  // On-screen keyboard avoidance (mobile)
  //
  // Focusing the text-draft textarea opens the keyboard; browsers respond
  // by scrolling the focused element into view, which visibly shoves and
  // shifts the whole fixed-position editor. Instead: pin the document
  // scroll back to 0 so the toolbar and page stay anchored, and only when
  // the textarea would actually sit under the keyboard, slide the stage up
  // by exactly the overlap (undone when the keyboard closes).
  // -------------------------------------------------------------------------

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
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
    if (window.scrollY !== 0) window.scrollTo(0, 0);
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
  }, []);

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

  const pointerToNorm = (e: ReactPointerEvent): NormPoint => {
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

  const onStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!stage) return;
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
      capturePointer(e);
      panDragRef.current = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        panX: viewRef.current.panX,
        panY: viewRef.current.panY,
      };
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
    commitTextDraftRef.current();
    setSelectedId(null);

    if (tool === "draw") {
      capturePointer(e);
      setDraftStroke([p]);
    } else if (tool === "whiteout") {
      capturePointer(e);
      rectStartRef.current = p;
      setDraftRect({ x: p.x, y: p.y, w: 0, h: 0 });
    } else if (tool === "text") {
      // Remember where the pointer went down so pointerup can tell a
      // tap (place a text box) from a drag or aborted pinch (don't).
      // The textarea itself mounts on pointer UP: if it mounted here,
      // the browser's follow-up mousedown on the stage would move
      // focus away and instantly blur-commit the empty draft.
      textTapStartRef.current = { x: e.clientX, y: e.clientY };
    }
  };

  const onStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const panDrag = panDragRef.current;
    if (panDrag && stage) {
      // Only the owning pointer moves the pan; a pinch (suppress) has
      // already cleared the drag via the container capture handler.
      if (
        suppressToolsRef.current ||
        e.pointerId !== panDrag.pointerId
      ) {
        return;
      }
      const zoom = viewRef.current.zoom;
      setView({
        zoom,
        panX: clampPan(panDrag.panX + e.clientX - panDrag.x, stage.w, zoom),
        panY: clampPan(panDrag.panY + e.clientY - panDrag.y, stage.h, zoom),
      });
      return;
    }
    if (draftStroke) {
      const p = pointerToNorm(e);
      setDraftStroke((prev) => {
        if (!prev) return prev;
        // Thin the samples: pointer events arrive far denser than the
        // hand actually moves, and the jitter reads as jagged bands.
        const last = prev[prev.length - 1];
        if (
          Math.hypot(p.x - last.x, p.y - last.y) < MIN_INK_SAMPLE_DIST
        ) {
          return prev;
        }
        return [...prev, p];
      });
    } else if (draftRect && rectStartRef.current) {
      const p = pointerToNorm(e);
      const s = rectStartRef.current;
      setDraftRect({
        x: Math.min(s.x, p.x),
        y: Math.min(s.y, p.y),
        w: Math.abs(p.x - s.x),
        h: Math.abs(p.y - s.y),
      });
    }
  };

  const onStagePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (panDragRef.current) {
      if (e.pointerId === panDragRef.current.pointerId) {
        panDragRef.current = null;
      }
      return;
    }
    // Fingers lifting off a pinch must not place text or commit shapes.
    if (suppressToolsRef.current) return;
    if (tool === "text" && !draftStroke && !draftRect) {
      // Only a genuine tap places a text box — a finger that dragged
      // (scroll attempt, aborted pinch) must not drop text where it
      // happened to lift.
      const start = textTapStartRef.current;
      textTapStartRef.current = null;
      if (!start) return;
      if (
        Math.hypot(e.clientX - start.x, e.clientY - start.y) >
        TEXT_TAP_MAX_MOVEMENT_PX
      ) {
        return;
      }
      const p = pointerToNorm(e);
      setTextDraft({
        id: genAnnotationId(),
        isNew: true,
        value: "",
        ...displayPointToUpright(p, rotation),
        size: textSize,
        color,
        angle: textAngleForRotation(rotation),
      });
      return;
    }
    if (draftStroke) {
      setDraftStroke(null);
      commit([
        ...annotationsRef.current,
        {
          id: genAnnotationId(),
          kind: "ink",
          points: draftStroke.map((p) =>
            displayPointToUpright(p, rotation)
          ),
          width: inkWidth,
          color,
        },
      ]);
    } else if (draftRect) {
      setDraftRect(null);
      rectStartRef.current = null;
      // Ignore accidental clicks that never dragged out an area.
      if (draftRect.w > 0.005 && draftRect.h > 0.005) {
        commit([
          ...annotationsRef.current,
          {
            id: genAnnotationId(),
            kind: "whiteout",
            color: whiteoutColor,
            ...displayRectToUpright(draftRect, rotation),
          },
        ]);
      }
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
    if (ann.kind === "text") {
      setTextSize(ann.size);
      setColor(ann.color);
      if (!COLORS.some((c) => c.value === ann.color)) setCustomColor(ann.color);
    } else if (ann.kind === "ink") {
      setInkWidth(ann.width);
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
    if (tool !== "select") return;
    if (suppressToolsRef.current) return;
    e.stopPropagation();
    commitTextDraftRef.current();
    if (selectedIdRef.current !== ann.id) {
      selectAnnotation(ann);
      return;
    }
    capturePointer(e);
    moveDragStartRef.current = pointerToNorm(e);
    setMoveDrag({ id: ann.id, dx: 0, dy: 0 });
  };

  const onMoveDragMove = (e: ReactPointerEvent<Element>) => {
    if (!moveDrag || !moveDragStartRef.current) return;
    const p = pointerToNorm(e);
    const s = moveDragStartRef.current;
    setMoveDrag((d) => (d ? { ...d, dx: p.x - s.x, dy: p.y - s.y } : d));
  };

  const onMoveDragUp = (ann: PageAnnotation) => {
    if (!moveDrag || moveDrag.id !== ann.id) return;
    const { dx, dy } = moveDrag;
    setMoveDrag(null);
    moveDragStartRef.current = null;
    // Treat sub-3px-ish movement as a plain click (keep the selection).
    if (Math.abs(dx) < 0.004 && Math.abs(dy) < 0.004) return;
    const shift = (p: NormPoint): NormPoint => {
      const disp = uprightPointToDisplay(p, rotation);
      return displayPointToUpright(
        { x: disp.x + dx, y: disp.y + dy },
        rotation
      );
    };
    let next: PageAnnotation;
    if (ann.kind === "text") {
      next = { ...ann, ...shift({ x: ann.x, y: ann.y }) };
    } else if (ann.kind === "ink") {
      next = { ...ann, points: ann.points.map(shift) };
    } else {
      const disp = uprightRectToDisplay(ann, rotation);
      next = {
        ...ann,
        ...displayRectToUpright(
          { ...disp, x: disp.x + dx, y: disp.y + dy },
          rotation
        ),
      };
    }
    commit(
      annotationsRef.current.map((a) => (a.id === ann.id ? next : a))
    );
  };

  // -------------------------------------------------------------------------
  // Whiteout resize (select tool) — 8 handles around the selected box
  // -------------------------------------------------------------------------

  /** Live display-space rect of the whiteout being resized. */
  const [whiteoutResizeRect, setWhiteoutResizeRect] =
    useState<NormRect | null>(null);
  const whiteoutResizeRef = useRef<{
    id: string;
    handle: ResizeHandle;
    start: NormRect;
    startP: NormPoint;
  } | null>(null);

  const onWhiteoutHandleDown = (
    e: ReactPointerEvent<Element>,
    ann: WhiteoutAnnotation,
    handle: ResizeHandle
  ) => {
    if (suppressToolsRef.current) return;
    e.stopPropagation();
    capturePointer(e);
    const start = uprightRectToDisplay(ann, rotation);
    whiteoutResizeRef.current = {
      id: ann.id,
      handle,
      start,
      startP: pointerToNorm(e),
    };
    setWhiteoutResizeRect(start);
  };

  const onWhiteoutHandleMove = (e: ReactPointerEvent<Element>) => {
    const rs = whiteoutResizeRef.current;
    if (!rs) return;
    const p = pointerToNorm(e);
    setWhiteoutResizeRect(
      resizeRect(rs.start, rs.handle, p.x - rs.startP.x, p.y - rs.startP.y)
    );
  };

  const onWhiteoutHandleUp = (e: ReactPointerEvent<Element>) => {
    const rs = whiteoutResizeRef.current;
    if (!rs) return;
    whiteoutResizeRef.current = null;
    setWhiteoutResizeRect(null);
    const p = pointerToNorm(e);
    const dx = p.x - rs.startP.x;
    const dy = p.y - rs.startP.y;
    // A tap that never dragged must not burn an undo entry.
    if (Math.abs(dx) < 0.002 && Math.abs(dy) < 0.002) return;
    const rect = displayRectToUpright(
      resizeRect(rs.start, rs.handle, dx, dy),
      rotation
    );
    commit(
      annotationsRef.current.map((a) =>
        a.id === rs.id && a.kind === "whiteout" ? { ...a, ...rect } : a
      )
    );
  };

  // -------------------------------------------------------------------------
  // Text draft resize — same 8 handles replace the native textarea grip
  //
  // The handles resize the editing box (px, stored zoom-safe as layout
  // fractions); north/west handles also move the text anchor so the
  // opposite edge stays put, like any standard resize. The box itself is
  // draft-only — committed text has no box and never wraps.
  // -------------------------------------------------------------------------

  const draftResizeRef = useRef<{
    handle: ResizeHandle;
    startP: NormPoint;
    /** Draft anchor (upright space) when the drag started. */
    startX: number;
    startY: number;
    /** Textarea px size when the drag started. */
    startW: number;
    startH: number;
  } | null>(null);

  const onDraftHandleDown = (
    e: ReactPointerEvent<Element>,
    handle: ResizeHandle
  ) => {
    const draft = textDraftRef.current;
    const ta = textareaRef.current;
    if (!draft || !ta || suppressToolsRef.current) return;
    e.stopPropagation();
    capturePointer(e);
    draftResizeRef.current = {
      handle,
      startP: pointerToNorm(e),
      startX: draft.x,
      startY: draft.y,
      startW: ta.offsetWidth,
      startH: ta.offsetHeight,
    };
  };

  const onDraftHandleMove = (e: ReactPointerEvent<Element>) => {
    const rs = draftResizeRef.current;
    if (!rs || !layout) return;
    const draft = textDraftRef.current;
    if (!draft) return;
    const p = pointerToNorm(e);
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
      { x: rs.startX, y: rs.startY },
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

  const onDraftHandleUp = () => {
    if (!draftResizeRef.current) return;
    draftResizeRef.current = null;
    // Mouse resizes can steal focus from the textarea — hand it back so
    // the user keeps typing (and blur-commit stays suppressed meanwhile).
    textareaRef.current?.focus();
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

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target?.tagName === "TEXTAREA" || target?.tagName === "INPUT";

      if (e.key === "Escape") {
        e.preventDefault();
        // Innermost layer first: help overlay, then an open text draft,
        // then the editor itself.
        if (showHelpRef.current) setShowHelp(false);
        else if (textDraftRef.current) commitTextDraftRef.current();
        else handleClose();
        return;
      }
      if (typing) return;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) localRedo();
        else localUndo();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        localRedo();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        deleteSelected();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [handleClose, localUndo, localRedo, deleteSelected]);

  // -------------------------------------------------------------------------
  // Render helpers
  // -------------------------------------------------------------------------

  const stageCursor = eyedropper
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
      transform: `rotate(${displayTextAngle(ann.angle, rotation)}deg)`,
      transformOrigin: "top left",
      whiteSpace: "pre",
    };
  };

  const svgPath = (points: NormPoint[]): string => {
    if (!layout) return "";
    return inkSvgPath(points, layout.w, layout.h);
  };

  const textAnnotations = annotations.filter(
    (a): a is TextAnnotation => a.kind === "text"
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Edit page ${pageNumber}`}
      // Fixed overlays don't inherit the body's safe-area padding (see
      // globals.css), so pad against the notch / home indicator here too.
      className="fixed inset-0 z-50 flex flex-col bg-neutral-100 dark:bg-neutral-950 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
    >
      {/*
        Top bar, two rows so controls never jump when the tool changes:
        row 1 holds only tool-independent controls; row 2 is a reserved
        (fixed-min-height) strip for the active tool's options — color,
        size slider, Delete — or a usage hint when there are none.
      */}
      <div
        ref={toolbarRef}
        className="shrink-0 border-b border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-3 sm:px-4 py-2 flex flex-col gap-2"
      >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button
          type="button"
          onClick={handleClose}
          className="px-3 h-9 rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 inline-flex items-center gap-1.5"
          aria-label="Close editor"
          title="Back to all pages — changes are saved automatically (Esc)"
        >
          <BackIcon />
          Done
        </button>
        <div className="min-w-0 flex flex-col">
          <span className="text-sm font-medium text-neutral-900 dark:text-neutral-100 truncate">
            Page {pageNumber}
          </span>
          <span className="text-[11px] text-neutral-500 dark:text-neutral-400 truncate">
            Changes save automatically
          </span>
        </div>

        <div className="flex items-center gap-2 flex-wrap sm:ml-auto">
          <div
            role="group"
            aria-label="Editing tool"
            className="flex items-stretch h-9 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
          >
            <ToolButton
              active={tool === "select"}
              onClick={() => switchTool("select")}
              label="Select tool"
              title="Select — tap an edit to select it, then drag to move; drag the handles to resize a whiteout; double-click text to edit"
            >
              <CursorIcon />
            </ToolButton>
            <ToolButton
              active={tool === "pan"}
              onClick={() => switchTool("pan")}
              label="Pan tool"
              title="Pan — drag to move around the page while zoomed in"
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
            className="flex items-stretch h-9 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
          >
            <button
              type="button"
              onClick={localUndo}
              disabled={history.past.length === 0}
              className="px-2 inline-flex items-center justify-center text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed"
              aria-label="Undo edit"
              title="Undo edit (Cmd/Ctrl+Z)"
            >
              <UndoIcon />
            </button>
            <div className="w-px bg-neutral-200 dark:bg-neutral-700" />
            <button
              type="button"
              onClick={localRedo}
              disabled={history.future.length === 0}
              className="px-2 inline-flex items-center justify-center text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed"
              aria-label="Redo edit"
              title="Redo edit (Cmd/Ctrl+Shift+Z)"
            >
              <RedoIcon />
            </button>
          </div>

          <button
            type="button"
            onClick={clearAllEdits}
            disabled={annotations.length === 0 && !textDraft}
            className="px-3 h-9 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed"
            aria-label="Clear all edits on this page"
            title="Remove every edit from this page"
          >
            Clear edits
          </button>

          <button
            type="button"
            onClick={() => setShowHelp(true)}
            className="h-9 w-9 rounded-md text-sm font-semibold border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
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
      <div className="flex items-center gap-2 h-9 overflow-x-auto overflow-y-hidden whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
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
            value={selectedInkAnnotation?.width ?? inkWidth}
            onPreview={(w) => applyInkWidth(w, { commit: false })}
            onCommit={(w) => applyInkWidth(w, { commit: true })}
          />
        )}

        {tool === "draw" && savedSignature && (
          <button
            type="button"
            onClick={insertSignature}
            className="shrink-0 px-3 h-9 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            aria-label="Insert saved signature"
            title="Stamp your saved signature onto this page, then drag it into place"
          >
            Insert signature
          </button>
        )}

        {tool === "select" && selectedInkAnnotation && (
          <button
            type="button"
            onClick={saveSelectedAsSignature}
            className="shrink-0 px-3 h-9 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            aria-label="Save selected stroke as signature"
            title="Remember this stroke as your signature — reuse it on any page via the Draw tool"
          >
            {signatureJustSaved ? "Saved ✓" : "Save as signature"}
          </button>
        )}

        {tool === "select" && selectedTextAnnotation && !textDraft && (
          <button
            type="button"
            onClick={() => startTextEdit(selectedTextAnnotation)}
            className="shrink-0 px-3 h-9 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            aria-label="Edit selected text"
            title="Edit the selected text (or double-tap it)"
          >
            Edit text
          </button>
        )}

        {selectedId && (
          <button
            type="button"
            onClick={deleteSelected}
            className="shrink-0 px-3 h-9 rounded-md text-sm border border-red-200 dark:border-red-900/60 bg-white dark:bg-neutral-900 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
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
            Drag a box to cover content (hides it visually only).
          </span>
        )}
        {tool === "pan" && (
          <span className="shrink-0 text-xs text-neutral-500 dark:text-neutral-400">
            Drag to move around — pinch or ctrl+scroll to zoom.
          </span>
        )}
      </div>
      </div>

      {/* Stage area. `touch-none` + the capture handlers implement
          pinch-to-zoom for every finger inside the container, even ones
          that land outside the page itself. */}
      <div
        ref={containerRef}
        className="relative flex-1 min-h-0 flex items-center justify-center p-4 sm:p-6 overflow-hidden touch-none"
        onPointerDownCapture={onContainerPointerDownCapture}
        onPointerMoveCapture={onContainerPointerMoveCapture}
        onPointerUpCapture={onContainerPointerEndCapture}
        onPointerCancelCapture={onContainerPointerEndCapture}
      >
        {loadError && (
          <div role="alert" className="text-sm text-red-600 dark:text-red-400">
            {loadError}
          </div>
        )}
        {!loadError && (!image || !stage) && (
          <div
            role="status"
            aria-live="polite"
            className="text-sm text-neutral-500 dark:text-neutral-400"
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
            className="relative bg-white shadow-2xl touch-none select-none overflow-hidden"
            style={{ width: layout.w, height: layout.h, cursor: stageCursor }}
            onPointerDown={onStagePointerDown}
            onPointerMove={onStagePointerMove}
            onPointerUp={onStagePointerUp}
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

            {/* Whiteout + ink live in SVG; clickable only with Select. */}
            <svg
              className="absolute inset-0 h-full w-full"
              viewBox={`0 0 ${layout.w} ${layout.h}`}
              style={{
                pointerEvents: "none",
              }}
              aria-hidden
            >
              {annotations.map((a) => {
                if (a.kind === "whiteout") {
                  // Live rect: resize preview wins, then any move drag.
                  const base =
                    whiteoutResizeRect && selectedId === a.id
                      ? whiteoutResizeRect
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
                      onPointerMove={onMoveDragMove}
                      onPointerUp={() => onMoveDragUp(a)}
                    />
                  );
                }
                if (a.kind === "ink") {
                  const pts = a.points.map((p) =>
                    uprightPointToDisplay(p, rotation)
                  );
                  const strokePx = Math.max(1, a.width * layoutMinDim);
                  const drag =
                    moveDrag && moveDrag.id === a.id ? moveDrag : null;
                  return (
                    <g
                      key={a.id}
                      transform={
                        drag
                          ? `translate(${drag.dx * layout.w} ${drag.dy * layout.h})`
                          : undefined
                      }
                    >
                      {selectedId === a.id && (
                        <path
                          d={svgPath(pts)}
                          fill="none"
                          stroke="#60a5fa"
                          strokeOpacity={0.5}
                          strokeWidth={strokePx + 6}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      )}
                      <path
                        d={svgPath(pts)}
                        fill="none"
                        stroke={a.color}
                        strokeWidth={strokePx}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        style={{
                          pointerEvents:
                            tool === "select" && !eyedropper
                              ? "stroke"
                              : "none",
                          cursor:
                            tool === "select"
                              ? selectedId === a.id
                                ? "move"
                                : "pointer"
                              : undefined,
                        }}
                        onPointerDown={(e) => onAnnotationPointerDown(e, a)}
                        onPointerMove={onMoveDragMove}
                        onPointerUp={() => onMoveDragUp(a)}
                      />
                    </g>
                  );
                }
                return null;
              })}

              {/* In-progress gestures */}
              {draftStroke && (
                <path
                  d={svgPath(draftStroke)}
                  fill="none"
                  stroke={color}
                  strokeWidth={Math.max(1, inkWidth * layoutMinDim)}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              {draftRect && (
                <rect
                  x={draftRect.x * layout.w}
                  y={draftRect.y * layout.h}
                  width={draftRect.w * layout.w}
                  height={draftRect.h * layout.h}
                  fill={whiteoutColor}
                  stroke="#2563eb"
                  strokeDasharray="4 3"
                />
              )}
            </svg>

            {/* Resize handles around the selected whiteout box. Hidden
                while it is being moved — the box is following the finger
                and the dots would lag it. */}
            {tool === "select" &&
              !eyedropper &&
              selectedWhiteoutAnnotation &&
              !(moveDrag && moveDrag.id === selectedWhiteoutAnnotation.id) &&
              (() => {
                const r =
                  whiteoutResizeRect ??
                  uprightRectToDisplay(selectedWhiteoutAnnotation, rotation);
                return RESIZE_HANDLES.map((h) => (
                  <div
                    key={h.h}
                    aria-label={`Resize whiteout ${h.h}`}
                    className="absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-blue-600 bg-white shadow"
                    style={{
                      left: (r.x + h.x * r.w) * layout.w,
                      top: (r.y + h.y * r.h) * layout.h,
                      cursor: h.cursor,
                      touchAction: "none",
                    }}
                    onPointerDown={(e) =>
                      onWhiteoutHandleDown(e, selectedWhiteoutAnnotation, h.h)
                    }
                    onPointerMove={onWhiteoutHandleMove}
                    onPointerUp={onWhiteoutHandleUp}
                  />
                ));
              })()}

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
                        "ring-2 ring-blue-500 rounded-sm"
                      : "",
                  ].join(" ")}
                  style={textStyle(a)}
                  onPointerDown={(e) => onAnnotationPointerDown(e, a)}
                  onPointerMove={onMoveDragMove}
                  onPointerUp={() => onMoveDragUp(a)}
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
            {textDraft && (
              <div
                className="absolute"
                style={{
                  left:
                    uprightPointToDisplay(
                      { x: textDraft.x, y: textDraft.y },
                      rotation
                    ).x * layout.w,
                  top:
                    uprightPointToDisplay(
                      { x: textDraft.x, y: textDraft.y },
                      rotation
                    ).y * layout.h,
                  transform: `rotate(${displayTextAngle(textDraft.angle, rotation)}deg)`,
                  transformOrigin: "top left",
                }}
              >
                <textarea
                  ref={textareaRef}
                  autoFocus
                  value={textDraft.value}
                  aria-label="Text annotation content"
                  placeholder="Type here…"
                  onChange={(e) =>
                    setTextDraft((d) =>
                      d ? { ...d, value: e.target.value } : d
                    )
                  }
                  onBlur={(e) => {
                    // A resize-handle drag can steal focus mid-gesture —
                    // the handle's pointerup refocuses; don't commit.
                    if (draftResizeRef.current) return;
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
                    "block bg-white/80 dark:bg-white/80 border border-blue-500 rounded-sm px-0.5 focus:outline-none focus:ring-2 focus:ring-blue-400 resize-none",
                    // CSS mins apply until the handles set an explicit box.
                    textDraft.boxW == null ? "min-w-40 min-h-[2.5em]" : "",
                  ].join(" ")}
                  style={{
                    color: textDraft.color,
                    fontSize: Math.max(1, textDraft.size * layoutMinDim),
                    lineHeight: TEXT_LINE_HEIGHT,
                    fontFamily: ANNOTATION_FONT_FAMILY,
                    width:
                      textDraft.boxW != null
                        ? textDraft.boxW * layout.w
                        : undefined,
                    height:
                      textDraft.boxH != null
                        ? textDraft.boxH * layout.h
                        : undefined,
                  }}
                />
                {RESIZE_HANDLES.map((h) => (
                  <div
                    key={h.h}
                    aria-label={`Resize text box ${h.h}`}
                    className="absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-blue-600 bg-white shadow"
                    style={{
                      left: `${h.x * 100}%`,
                      top: `${h.y * 100}%`,
                      cursor: h.cursor,
                      touchAction: "none",
                    }}
                    // preventDefault keeps a mouse-drag from blurring the
                    // textarea (mousedown's default is the focus change).
                    onMouseDown={(e) => e.preventDefault()}
                    onPointerDown={(e) => onDraftHandleDown(e, h.h)}
                    onPointerMove={onDraftHandleMove}
                    onPointerUp={onDraftHandleUp}
                  />
                ))}
              </div>
            )}
          </div>
          </div>
        )}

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
            onClick={resetView}
            aria-label="Reset zoom"
            title="Back to 100%"
            className="absolute bottom-4 left-1/2 -translate-x-1/2 px-3 h-8 rounded-full text-xs font-medium bg-neutral-900/80 text-white dark:bg-white/90 dark:text-neutral-900 shadow-lg backdrop-blur tabular-nums"
          >
            {Math.round(view.zoom * 100)}% · Reset
          </button>
        )}
      </div>

      {showHelp && <EditorHelpOverlay onClose={() => setShowHelp(false)} />}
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
    body: "Tap any edit (text, ink, whiteout) to select it — its color and size controls appear in the toolbar. Drag the selected edit to move it. A selected whiteout (or a text box while typing) gets round handles to resize. To change existing text, select it and hit “Edit text”, or double-tap it.",
  },
  {
    name: "Pan",
    icon: <HandIcon />,
    body: "Drag to move around the page, useful while zoomed in. You can also pinch with two fingers (or ctrl+scroll on a trackpad) to zoom at any time, with any tool.",
  },
  {
    name: "Text",
    icon: <TextIcon />,
    body: "Tap anywhere on the page and start typing. Pick a color and size in the toolbar; drag the round handles to shape the box. Tapping elsewhere finishes the text — it does NOT edit other text; use Select for that.",
  },
  {
    name: "Draw",
    icon: <PenIcon />,
    body: "Freehand ink — sign your name or annotate. Pick pen color and width in the toolbar. To reuse a signature: draw it once, switch to Select, tap the stroke, “Save as signature”; after that, “Insert signature” here stamps it on any page.",
  },
  {
    name: "Whiteout",
    icon: <WhiteoutIcon />,
    body: "Drag a box to cover existing content — white to blend with paper, black for redaction-style blocks, or any custom color (the eyedropper matches the page). Covering is visual only; the underlying data stays in the file. Type replacement text on top with the Text tool.",
  },
];

function EditorHelpOverlay(props: { onClose: () => void }) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Editor help"
      className="absolute inset-0 z-10 flex items-center justify-center p-4"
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
            className="h-8 w-8 rounded-md text-neutral-500 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center justify-center"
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
        "px-2.5 inline-flex items-center justify-center",
        props.active
          ? "bg-blue-600 text-white"
          : "text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800",
      ].join(" ")}
    >
      {props.children}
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
      className="shrink-0 flex items-center gap-1 px-1.5 h-9 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900"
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
            "h-5 w-5 rounded-full border-2",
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
          "relative h-5 w-5 rounded-full border-2 cursor-pointer",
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
          "h-6 w-6 rounded inline-flex items-center justify-center",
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
  return (
    <div
      role="group"
      aria-label={props.label}
      className="shrink-0 flex items-center h-9 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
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
              "px-2.5 h-full text-xs font-medium",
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
        onChange={(e) =>
          props.onPreview(sliderValueToSize(Number(e.target.value)))
        }
        onPointerUp={(e) =>
          props.onCommit(
            sliderValueToSize(Number((e.target as HTMLInputElement).value))
          )
        }
        onBlur={(e) =>
          props.onCommit(sliderValueToSize(Number(e.target.value)))
        }
        onKeyUp={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            props.onCommit(
              sliderValueToSize(Number((e.target as HTMLInputElement).value))
            );
          }
        }}
        className="w-20 sm:w-24 mx-2 accent-blue-600"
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

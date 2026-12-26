/**
 * annotations — data model + geometry + canvas rendering for per-page
 * content edits (text boxes, freehand ink / signatures, whiteout rects).
 *
 * Place in the architecture: every `PageItem` carries `annotations:
 * PageAnnotation[]`. The fullscreen editor (`PageAnnotationEditor`) creates
 * and mutates them; `PdfEditor` composites them onto thumbnails and bakes
 * them into the exported PDF as a transparent PNG overlay drawn with the
 * exact same fit/rotation transform as the page content. One draw routine
 * (`drawAnnotationsUpright`) backs all three consumers, so preview, editor
 * and export always agree.
 *
 * Coordinate model (invariant — every consumer relies on it):
 *   - All positions are normalized to [0..1] in *upright content space*:
 *     the page content as rendered at rotation 0 (`baseThumbnail` space,
 *     which for PDFs is MediaBox orientation — the same space pdf-lib's
 *     PDFPageEmbedder measures).
 *   - Because a user rotation swaps the content's width/height wholesale,
 *     normalized-coordinate rotation between upright and display space is
 *     a rigid rotation in pixels — shapes do not distort.
 *   - Font size and stroke width are fractions of min(width, height) of
 *     the content box, which is rotation-invariant.
 */

import { takeDataUrl } from "./canvas";

export type Rotation90 = 0 | 90 | 180 | 270;

/** A point in normalized [0..1] coordinates. */
export type NormPoint = { x: number; y: number };

/** An axis-aligned rect in normalized [0..1] coordinates. */
export type NormRect = { x: number; y: number; w: number; h: number };

export type TextAnnotation = {
  id: string;
  kind: "text";
  /** Top-left anchor of the text block in upright content space. */
  x: number;
  y: number;
  /** Raw text; may contain newlines. */
  text: string;
  /** Font size as a fraction of min(contentW, contentH). */
  size: number;
  /** CSS hex color. */
  color: string;
  /**
   * CW rotation applied when drawing in upright space, chosen so the text
   * reads horizontally at the page rotation it was created under. Computed
   * via `textAngleForRotation` — do not set by hand.
   */
  angle: Rotation90;
};

export type InkAnnotation = {
  id: string;
  kind: "ink";
  /**
   * Samples in upright content space, all strokes in one list. A stroke of
   * a single point renders as a dot.
   */
  points: NormPoint[];
  /**
   * Indexes in `points` at which the pen was put down again, for a signature
   * of several strokes that is one edit. Missing: one stroke. Read it
   * through `inkStrokes`; code that maps all points alike can ignore it.
   */
  starts?: number[];
  /** Stroke width as a fraction of min(contentW, contentH). */
  width: number;
  color: string;
};

/**
 * Opaque rectangle used to cover ("erase") existing content. White by
 * default; `color` lets users black out content or match a non-white
 * page background.
 */
export type WhiteoutAnnotation = {
  id: string;
  kind: "whiteout";
  /** CSS hex fill; missing means the historical default, white. */
  color?: string;
} & NormRect;

export type PageAnnotation =
  | TextAnnotation
  | InkAnnotation
  | WhiteoutAnnotation;

/** Line height multiplier shared by canvas and DOM text rendering. */
export const TEXT_LINE_HEIGHT = 1.25;

/**
 * Distance from a text block's top edge to its first baseline, in ems.
 * Thumbnails and export draw on this baseline; the editor moves its text
 * there (`domTextShift` in `text-layout.ts`).
 */
export const TEXT_BASELINE_RATIO = 0.9;

/**
 * Font stack shared by canvas rendering and the editor's DOM overlay. The
 * download uses Helvetica, so the first two are as wide: "Page Text" is the
 * device's own (`globals.css`), Arimo comes with the app (`layout.tsx`). The
 * PDF never contains them.
 */
export const ANNOTATION_FONT_FAMILY =
  '"Page Text", Arimo, Helvetica, Arial, ui-sans-serif, sans-serif';

/** Longest wait (ms) for a font; after that, text is drawn with another one. */
const FONT_WAIT = 3000;
let isFontSlow = false;

/**
 * Wait for the font that `text` needs. A canvas doesn't: it draws with the next
 * font in the stack. Never fails; without the font all works as before.
 */
export async function loadTextFont(text = ""): Promise<void> {
  const fonts = typeof document === "undefined" ? undefined : document.fonts;
  if (!fonts?.load || isFontSlow) return;
  const load = async () => {
    const own = await fonts.load('16px "Page Text"').catch(() => []);
    // The device's font may lack other scripts.
    const hasOwn = own.some((face) => face.status === "loaded");
    const missing = hasOwn ? text.replace(/[\0-\u00ff]/g, "") : text || "x";
    if (missing) await fonts.load("16px Arimo", missing);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      isFontSlow = true; // don't wait again for every page
      resolve();
    }, FONT_WAIT);
  });
  await Promise.race([load().catch(() => {}), wait]);
  clearTimeout(timer);
}

const textOf = (annotations: PageAnnotation[]) =>
  annotations.map((a) => (a.kind === "text" ? a.text : "")).join("");

// ---------------------------------------------------------------------------
// Geometry: upright ⇄ display transforms
//
// "Display space" is the upright content rotated CW by the page's user
// rotation (what the grid card and the fullscreen editor show). Both spaces
// use normalized [0..1] coords; the rotation formulas below are their own
// inverses composed appropriately.
// ---------------------------------------------------------------------------

/** Map a point from display space back to upright content space. */
export function displayPointToUpright(
  p: NormPoint,
  rotation: Rotation90
): NormPoint {
  switch (rotation) {
    case 90:
      return { x: p.y, y: 1 - p.x };
    case 180:
      return { x: 1 - p.x, y: 1 - p.y };
    case 270:
      return { x: 1 - p.y, y: p.x };
    default:
      return { x: p.x, y: p.y };
  }
}

/** Map a point from upright content space to display space. */
export function uprightPointToDisplay(
  p: NormPoint,
  rotation: Rotation90
): NormPoint {
  switch (rotation) {
    case 90:
      return { x: 1 - p.y, y: p.x };
    case 180:
      return { x: 1 - p.x, y: 1 - p.y };
    case 270:
      return { x: p.y, y: 1 - p.x };
    default:
      return { x: p.x, y: p.y };
  }
}

/**
 * Map an axis-aligned rect between spaces. 90°-multiple rotations keep
 * rects axis-aligned, so transforming two opposite corners and
 * re-normalizing to min/max is exact.
 */
function mapRect(
  r: NormRect,
  f: (p: NormPoint) => NormPoint
): NormRect {
  const a = f({ x: r.x, y: r.y });
  const b = f({ x: r.x + r.w, y: r.y + r.h });
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

export function displayRectToUpright(
  r: NormRect,
  rotation: Rotation90
): NormRect {
  return mapRect(r, (p) => displayPointToUpright(p, rotation));
}

export function uprightRectToDisplay(
  r: NormRect,
  rotation: Rotation90
): NormRect {
  return mapRect(r, (p) => uprightPointToDisplay(p, rotation));
}

/** The box around `points`. */
export function pointsBox(points: NormPoint[]): NormRect {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// ---------------------------------------------------------------------------
// Scaling a box and keeping its shape (ink; whiteouts stretch freely)
// ---------------------------------------------------------------------------

/** What is left of a step at a limit because decimals are not exact. */
const ROUNDING = 1e-9;

/** The longer side of a box can't be made smaller than this. */
const MIN_SCALED_SIDE = 0.05;

/**
 * `scale` within what the page has `room` for. A box that already is
 * smaller or larger than allowed stays as it is, it must not jump.
 */
function limitScale(box: NormRect, scale: number, room: number): number {
  const min = Math.min(1, MIN_SCALED_SIDE / Math.max(box.w, box.h));
  return Math.min(Math.max(1, room), Math.max(min, scale));
}

/**
 * Drag the corner `corner` ("nw", "ne", "se" or "sw") of `box` by (dx, dy).
 * The opposite corner stays in place, and so does the shape.
 */
export function scaleBoxFromCorner(
  box: NormRect,
  corner: string,
  dx: number,
  dy: number
): NormRect {
  const west = corner.includes("w");
  const north = corner.includes("n");
  // How far the pointer went along the diagonal of the box.
  const along =
    ((west ? -dx : dx) * box.w + (north ? -dy : dy) * box.h) /
    (box.w ** 2 + box.h ** 2);
  const s = limitScale(
    box,
    1 + along,
    Math.min(
      (west ? box.x + box.w : 1 - box.x) / box.w,
      (north ? box.y + box.h : 1 - box.y) / box.h
    )
  );
  const w = box.w * s;
  const h = box.h * s;
  return {
    x: west ? box.x + box.w - w : box.x,
    y: north ? box.y + box.h - h : box.y,
    w,
    h,
  };
}

/**
 * Make a box larger or smaller, so that its longer side changes by `by`. The
 * top left corner and the shape stay. Null if the box stays.
 */
export function scaleBoxBy(box: NormRect, by: number): NormRect | null {
  const part = by / Math.max(box.w, box.h);
  const next = scaleBoxFromCorner(box, "se", box.w * part, box.h * part);
  return Math.abs(next.w - box.w) < ROUNDING ? null : next;
}

/**
 * Box around an ink edit in display space, the width of the pen included.
 * `w` / `h`: page size in px as displayed.
 */
export function inkDisplayBox(
  ink: InkAnnotation,
  rotation: Rotation90,
  w: number,
  h: number
): NormRect {
  const box = pointsBox(
    ink.points.map((p) => uprightPointToDisplay(p, rotation))
  );
  const pen = ink.width * Math.min(w, h);
  return {
    x: box.x - pen / 2 / w,
    y: box.y - pen / 2 / h,
    w: box.w + pen / w,
    h: box.h + pen / h,
  };
}

/** Scale an ink edit, the pen too, as its box goes from `from` to `to`. */
export function scaleInk(
  ink: InkAnnotation,
  rotation: Rotation90,
  from: NormRect,
  to: NormRect
): InkAnnotation {
  const s = to.w / from.w;
  return {
    ...ink,
    width: ink.width * s,
    points: ink.points.map((point) => {
      const p = uprightPointToDisplay(point, rotation);
      return displayPointToUpright(
        { x: to.x + (p.x - from.x) * s, y: to.y + (p.y - from.y) * s },
        rotation
      );
    }),
  };
}

/**
 * The `angle` to store on a text annotation created while the page is
 * displayed at `rotation`, so the glyphs run horizontally in that view.
 */
export function textAngleForRotation(rotation: Rotation90): Rotation90 {
  return ((360 - rotation) % 360) as Rotation90;
}

/** CW angle at which a stored text annotation appears in display space. */
export function displayTextAngle(
  angle: Rotation90,
  rotation: Rotation90
): Rotation90 {
  return ((angle + rotation) % 360) as Rotation90;
}

/** `ann` moved by a distance in display space. */
export function moveAnnotation(
  ann: PageAnnotation,
  dx: number,
  dy: number,
  rotation: Rotation90
): PageAnnotation {
  const shift = (p: NormPoint): NormPoint => {
    const disp = uprightPointToDisplay(p, rotation);
    return displayPointToUpright({ x: disp.x + dx, y: disp.y + dy }, rotation);
  };
  if (ann.kind === "text") return { ...ann, ...shift({ x: ann.x, y: ann.y }) };
  if (ann.kind === "ink") return { ...ann, points: ann.points.map(shift) };
  const disp = uprightRectToDisplay(ann, rotation);
  return {
    ...ann,
    ...displayRectToUpright(
      { ...disp, x: disp.x + dx, y: disp.y + dy },
      rotation
    ),
  };
}

/** Where an edit is in display space: the start of a text, else the middle. */
export function annotationPosition(
  ann: PageAnnotation,
  rotation: Rotation90
): NormPoint {
  if (ann.kind === "text") return uprightPointToDisplay(ann, rotation);
  if (ann.kind === "whiteout") {
    return uprightPointToDisplay(
      { x: ann.x + ann.w / 2, y: ann.y + ann.h / 2 },
      rotation
    );
  }
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of ann.points) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return uprightPointToDisplay({ x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, rotation);
}

/** What an edit is called in messages. */
export function annotationName(ann: PageAnnotation): string {
  if (ann.kind === "ink") return "Drawing";
  if (ann.kind === "whiteout") return "Whiteout";
  const letters = Array.from(ann.text.replace(/\s+/g, " ").trim());
  const start = letters.slice(0, 30).join("");
  return `Text "${letters.length > 30 ? `${start}…` : start}"`;
}

const percent = (part: number) => `${Math.round(part * 100)}%`;

/** Where an edit is, for people who don't see it. */
export function placeMessage(ann: PageAnnotation, rotation: Rotation90): string {
  const { x, y } = annotationPosition(ann, rotation);
  return `${percent(x)} from the left, ${percent(y)} from the top`;
}

export function sizeMessage(rect: NormRect, rotation: Rotation90): string {
  const { w, h } = uprightRectToDisplay(rect, rotation);
  return `${percent(w)} wide, ${percent(h)} high`;
}

/** The number and the place tell edits with the same name apart. */
export function selectionMessage(
  annotations: PageAnnotation[],
  index: number,
  rotation: Rotation90
): string {
  const ann = annotations[index];
  const number = `${index + 1} of ${annotations.length}`;
  return `${annotationName(ann)}, ${number}, is selected, ${placeMessage(ann, rotation)}.`;
}

/** Closest the arrow keys take an edit to the border, so some stays visible. */
const BORDER = 0.03;

/**
 * How far an edit at `at` really goes when it should go by `by`. Only going
 * further out is stopped: one that is outside already can always come back,
 * and does not jump.
 */
export function stepInsidePage(at: number, by: number): number {
  let step = 0;
  if (by > 0) step = Math.max(0, Math.min(by, 1 - BORDER - at));
  if (by < 0) step = Math.min(0, Math.max(by, BORDER - at));
  return Math.abs(step) < ROUNDING ? 0 : step;
}

/** Smallest a whiteout can be made by resizing it. */
export const MIN_WHITEOUT_RESIZE = 0.01;

/**
 * A whiteout with its right and bottom side moved by `by`, both in display
 * space. The page stops a side that grows, but never makes one shorter that
 * is outside already: it would no longer cover the same. Null if it stays.
 */
export function resizeInsidePage(rect: NormRect, by: NormPoint): NormRect | null {
  const side = (start: number, length: number, step: number) => {
    let next = length;
    if (step > 0) next = Math.max(length, Math.min(length + step, 1 - start));
    if (step < 0) {
      next = Math.min(length, Math.max(length + step, MIN_WHITEOUT_RESIZE));
    }
    return Math.abs(next - length) < ROUNDING ? length : next;
  };
  const w = side(rect.x, rect.w, by.x);
  const h = side(rect.y, rect.h, by.y);
  return w === rect.w && h === rect.h ? null : { ...rect, w, h };
}

/** Narrowest the box for typing text gets, in px. */
const MIN_TEXT_BOX_WIDTH = 80;

/**
 * Width (px) a text box has from its anchor to the edge of the page, along
 * the direction it reads in. `p` is the anchor in display space, `angle`
 * the angle the box is shown at, `w` / `h` the page size in px.
 */
export function textBoxRoom(
  p: NormPoint,
  angle: Rotation90,
  w: number,
  h: number
): number {
  const room =
    angle === 90
      ? (1 - p.y) * h
      : angle === 180
        ? p.x * w
        : angle === 270
          ? p.y * h
          : (1 - p.x) * w;
  return Math.max(MIN_TEXT_BOX_WIDTH, Math.floor(room));
}

// ---------------------------------------------------------------------------
// Ink stroke geometry
//
// Raw pointer samples form a polyline that looks jagged, especially at
// fat widths and under zoom. Every renderer (editor SVG, canvas
// composite, PDF export) smooths the same way: Catmull-Rom through the
// samples, converted to cubic Béziers. One geometry source keeps the
// three outputs identical.
// ---------------------------------------------------------------------------

/**
 * No line is drawn thinner, or it could get lost in print: 0.5 pt on A4. As
 * `InkAnnotation.width`, and less than the slider allows.
 */
const MIN_LINE_WIDTH = 0.0008;

/**
 * How thick ink of this `width` is drawn on a page of `w × h`. The edit keeps
 * its own width: a signature made small and large again looks as before.
 */
export function inkLineWidth(width: number, w: number, h: number): number {
  return Math.max(MIN_LINE_WIDTH, width) * Math.min(w, h);
}

/** The strokes of an ink edit, each with at least one point. */
export function inkStrokes(
  points: NormPoint[],
  starts: number[] = []
): NormPoint[][] {
  return [0, ...starts]
    .map((from, i) => points.slice(from, starts[i] ?? points.length))
    .filter((stroke) => stroke.length > 0);
}

/** The reverse of `inkStrokes`. */
export function joinStrokes(strokes: NormPoint[][]): {
  points: NormPoint[];
  starts: number[];
} {
  const starts: number[] = [];
  let count = 0;
  for (const stroke of strokes.slice(0, -1)) starts.push((count += stroke.length));
  return { points: strokes.flat(), starts };
}

type InkBezier = {
  c1x: number;
  c1y: number;
  c2x: number;
  c2y: number;
  x: number;
  y: number;
};

/**
 * Scale normalized points by (sx, sy) and produce Catmull-Rom-derived
 * Bézier segments. Fewer than 3 points yields no curves — callers draw
 * the polyline (or a dot) instead.
 */
function inkGeometry(
  points: NormPoint[],
  sx: number,
  sy: number
): { pts: { x: number; y: number }[]; curves: InkBezier[] } {
  const pts = points.map((p) => ({ x: p.x * sx, y: p.y * sy }));
  const curves: InkBezier[] = [];
  if (pts.length >= 3) {
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] ?? pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] ?? p2;
      curves.push({
        c1x: p1.x + (p2.x - p0.x) / 6,
        c1y: p1.y + (p2.y - p0.y) / 6,
        c2x: p2.x - (p3.x - p1.x) / 6,
        c2y: p2.y - (p3.y - p1.y) / 6,
        x: p2.x,
        y: p2.y,
      });
    }
  }
  return { pts, curves };
}

/**
 * Smoothed SVG path (`M`/`C`, or `M`/`L` when too short to curve). A single
 * point becomes a line to itself: with round caps SVG draws that as a dot,
 * a lone `M` draws nothing.
 */
export function inkSvgPath(
  points: NormPoint[],
  sx: number,
  sy: number
): string {
  const { pts, curves } = inkGeometry(points, sx, sy);
  if (pts.length === 0) return "";
  const f = (n: number) => n.toFixed(2);
  let d = `M${f(pts[0].x)} ${f(pts[0].y)}`;
  if (pts.length === 1) return `${d} L${f(pts[0].x)} ${f(pts[0].y)}`;
  if (curves.length === 0) {
    for (let i = 1; i < pts.length; i++) {
      d += ` L${f(pts[i].x)} ${f(pts[i].y)}`;
    }
    return d;
  }
  for (const c of curves) {
    d += ` C${f(c.c1x)} ${f(c.c1y)} ${f(c.c2x)} ${f(c.c2y)} ${f(c.x)} ${f(c.y)}`;
  }
  return d;
}

/** Trace the same smoothed stroke onto a canvas path (no stroke() call). */
export function traceInkPath(
  ctx: CanvasRenderingContext2D,
  points: NormPoint[],
  sx: number,
  sy: number
): void {
  const { pts, curves } = inkGeometry(points, sx, sy);
  if (pts.length === 0) return;
  ctx.moveTo(pts[0].x, pts[0].y);
  if (curves.length === 0) {
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
    return;
  }
  for (const c of curves) {
    ctx.bezierCurveTo(c.c1x, c.c1y, c.c2x, c.c2y, c.x, c.y);
  }
}

// ---------------------------------------------------------------------------
// Canvas rendering (browser-only — needs a 2D context)
// ---------------------------------------------------------------------------

/**
 * Draw every annotation onto a canvas of `w × h` pixels representing the
 * upright content box. Whiteouts are drawn first so ink and text placed on
 * top of a whiteout stay visible regardless of array order.
 */
export function drawAnnotationsUpright(
  ctx: CanvasRenderingContext2D,
  annotations: PageAnnotation[],
  w: number,
  h: number
): void {
  const minDim = Math.min(w, h);

  for (const a of annotations) {
    if (a.kind !== "whiteout") continue;
    ctx.fillStyle = a.color ?? "#ffffff";
    // Up to whole pixels: one that is only covered in part would let a faint
    // line of what is underneath shine through.
    // 0.01: not one more only because a number was rounded.
    const [left, top] = [Math.floor(a.x * w + 0.01), Math.floor(a.y * h + 0.01)];
    const right = Math.ceil((a.x + a.w) * w - 0.01);
    const bottom = Math.ceil((a.y + a.h) * h - 0.01);
    ctx.fillRect(left, top, right - left, bottom - top);
  }

  for (const a of annotations) {
    if (a.kind === "ink") {
      ctx.strokeStyle = a.color;
      ctx.fillStyle = a.color;
      ctx.lineWidth = Math.max(1, inkLineWidth(a.width, w, h));
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (const stroke of inkStrokes(a.points, a.starts)) {
        ctx.beginPath();
        if (stroke.length === 1) {
          const p = stroke[0];
          ctx.arc(p.x * w, p.y * h, ctx.lineWidth / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          traceInkPath(ctx, stroke, w, h);
          ctx.stroke();
        }
      }
    } else if (a.kind === "text") {
      const fontPx = Math.max(1, a.size * minDim);
      ctx.save();
      ctx.translate(a.x * w, a.y * h);
      ctx.rotate((a.angle * Math.PI) / 180);
      ctx.fillStyle = a.color;
      ctx.font = `${fontPx}px ${ANNOTATION_FONT_FAMILY}`;
      ctx.textBaseline = "alphabetic";
      ctx.fontKerning = "none"; // pdf-lib doesn't move letters closer either
      const lines = a.text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const down = TEXT_BASELINE_RATIO + i * TEXT_LINE_HEIGHT;
        ctx.fillText(lines[i], 0, down * fontPx);
      }
      ctx.restore();
    }
  }
}

/**
 * Composite `annotations` on top of an upright base bitmap (data URL) and
 * return a new PNG data URL of the same pixel size. No-op passthrough when
 * there are no annotations.
 */
export async function compositeAnnotationsOnDataUrl(
  baseDataUrl: string,
  annotations: PageAnnotation[]
): Promise<string> {
  if (annotations.length === 0) return baseDataUrl;
  const text = textOf(annotations);
  if (text) await loadTextFont(text);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () =>
      reject(new Error("Failed to load base image for annotation overlay"));
    el.src = baseDataUrl;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create 2D canvas context");
  ctx.drawImage(img, 0, 0);
  drawAnnotationsUpright(ctx, annotations, canvas.width, canvas.height);
  return takeDataUrl(canvas);
}

/**
 * Render annotations alone onto a transparent canvas sized to the upright
 * content box and return PNG bytes for pdf-lib's `embedPng`. `contentW/H`
 * are the content's natural dimensions (points for PDFs, px for images);
 * the bitmap is scaled so its long edge is at most 4000px (phones can't
 * handle much more), ink stays smooth
 * even zoomed in a viewer, and the mostly-transparent PNG compresses
 * well enough that file size stays reasonable.
 */
export async function renderAnnotationOverlayPng(
  annotations: PageAnnotation[],
  contentW: number,
  contentH: number
): Promise<Uint8Array> {
  const text = textOf(annotations);
  if (text) await loadTextFont(text);
  const scale = Math.min(6, 4000 / Math.max(contentW, contentH));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(contentW * scale));
  canvas.height = Math.max(1, Math.round(contentH * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create 2D canvas context");
  drawAnnotationsUpright(ctx, annotations, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png")
  );
  canvas.width = canvas.height = 0; // Safari frees its memory only late
  if (!blob) throw new Error("Failed to encode annotation overlay");
  return new Uint8Array(await blob.arrayBuffer());
}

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
  /** Polyline in upright content space. A single point renders as a dot. */
  points: NormPoint[];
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
 * Canvas `textBaseline: "top"` puts the em-box top at the draw point;
 * for Helvetica/Arial the baseline sits ~0.9 em below that. The native
 * PDF text exporter uses this to line its `drawText` baseline up with
 * what the editor and thumbnails show.
 */
export const TEXT_BASELINE_RATIO = 0.9;

/** Font stack shared by canvas rendering and the editor's DOM overlay. */
export const ANNOTATION_FONT_FAMILY =
  "Helvetica, Arial, ui-sans-serif, sans-serif";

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

// ---------------------------------------------------------------------------
// Ink stroke geometry
//
// Raw pointer samples form a polyline that looks jagged, especially at
// fat widths and under zoom. Every renderer (editor SVG, canvas
// composite, PDF export) smooths the same way: Catmull-Rom through the
// samples, converted to cubic Béziers. One geometry source keeps the
// three outputs identical.
// ---------------------------------------------------------------------------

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

/** Smoothed SVG path (`M`/`C`, or `M`/`L` when too short to curve). */
export function inkSvgPath(
  points: NormPoint[],
  sx: number,
  sy: number
): string {
  const { pts, curves } = inkGeometry(points, sx, sy);
  if (pts.length === 0) return "";
  const f = (n: number) => n.toFixed(2);
  let d = `M${f(pts[0].x)} ${f(pts[0].y)}`;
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
    ctx.fillRect(a.x * w, a.y * h, a.w * w, a.h * h);
  }

  for (const a of annotations) {
    if (a.kind === "ink") {
      ctx.strokeStyle = a.color;
      ctx.fillStyle = a.color;
      ctx.lineWidth = Math.max(1, a.width * minDim);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (a.points.length === 1) {
        const p = a.points[0];
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, ctx.lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else if (a.points.length > 1) {
        ctx.beginPath();
        traceInkPath(ctx, a.points, w, h);
        ctx.stroke();
      }
    } else if (a.kind === "text") {
      const fontPx = Math.max(1, a.size * minDim);
      ctx.save();
      ctx.translate(a.x * w, a.y * h);
      ctx.rotate((a.angle * Math.PI) / 180);
      ctx.fillStyle = a.color;
      ctx.font = `${fontPx}px ${ANNOTATION_FONT_FAMILY}`;
      ctx.textBaseline = "top";
      const lines = a.text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], 0, i * fontPx * TEXT_LINE_HEIGHT);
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
  return canvas.toDataURL("image/png");
}

/**
 * Render annotations alone onto a transparent canvas sized to the upright
 * content box and return PNG bytes for pdf-lib's `embedPng`. `contentW/H`
 * are the content's natural dimensions (points for PDFs, px for images);
 * the bitmap is scaled so its long edge is ~4000px — ink stays smooth
 * even zoomed in a viewer, and the mostly-transparent PNG compresses
 * well enough that file size stays reasonable.
 */
export async function renderAnnotationOverlayPng(
  annotations: PageAnnotation[],
  contentW: number,
  contentH: number
): Promise<Uint8Array> {
  const scale = Math.min(6, Math.max(2, 4000 / Math.max(contentW, contentH)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(contentW * scale));
  canvas.height = Math.max(1, Math.round(contentH * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create 2D canvas context");
  drawAnnotationsUpright(ctx, annotations, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png")
  );
  if (!blob) throw new Error("Failed to encode annotation overlay");
  return new Uint8Array(await blob.arrayBuffer());
}

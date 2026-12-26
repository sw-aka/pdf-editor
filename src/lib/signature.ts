/**
 * Signature: the shape drawn on the signature pad (or taken from ink on a
 * page), its place on a page, and the one copy the user can save.
 *
 * Place in the architecture: `SignaturePad` makes one from its strokes, the
 * fullscreen editor (`PageAnnotationEditor`) from a selected ink edit ("Save
 * as signature"). The editor puts it on the page as one ink edit. The shape
 * is normalized (points relative to its own bounding box) so it can be
 * placed on pages of any size or aspect ratio without distortion.
 *
 * Invariants:
 *   - `points` are normalized to the stroke's bounding box ([0..1] both
 *     axes); `aspect` preserves the box's real width/height ratio.
 *   - `widthRel` is the stroke width as a fraction of the bounding-box
 *     width, so the pen scales with the signature when re-stamped.
 *   - `starts` came later and is missing in older copies: one stroke.
 *   - Persistence is localStorage (browser-only) — works identically on
 *     the web and inside the Capacitor webview. All storage access is
 *     guarded: quota/blocked storage must never break the editor.
 */

import { pointsBox, type NormPoint, type NormRect } from "@/lib/annotations";

export type SavedSignature = {
  /** Stroke points normalized to the signature's own bounding box. */
  points: NormPoint[];
  /** Where each further stroke starts, see `InkAnnotation.starts`. */
  starts?: number[];
  /** Bounding-box width / height, measured in on-page pixels. */
  aspect: number;
  /** Stroke width as a fraction of the bounding-box width. */
  widthRel: number;
  color: string;
};

/** Bump on breaking shape changes; old entries are dropped on load. */
export const SIGNATURE_STORAGE_KEY = "pdf-editor.signature.v1";

/**
 * Convert an ink stroke (page-normalized upright points + width as a
 * fraction of the page's min dimension) into a shape-normalized saved
 * signature. `pageW`/`pageH` are the page's upright pixel dimensions —
 * needed because normalized x and y are in different units when the page
 * isn't square. For points and a width that already are in px both are 1.
 * Returns null for degenerate strokes (a single dot).
 */
export function signatureFromInk(
  points: NormPoint[],
  widthFrac: number,
  color: string,
  pageW: number,
  pageH: number,
  starts?: number[]
): SavedSignature | null {
  if (points.length < 2 || pageW <= 0 || pageH <= 0) return null;
  const px = points.map((p) => ({ x: p.x * pageW, y: p.y * pageH }));
  const box = pointsBox(px);
  // A perfectly straight horizontal/vertical stroke still has one usable
  // axis; clamp the other to 1px so the aspect stays finite.
  const w = Math.max(1, box.w);
  const h = Math.max(1, box.h);
  if (box.w < 2 && box.h < 2) return null;
  return {
    points: px.map((p) => ({
      x: (p.x - box.x) / w,
      y: (p.y - box.y) / h,
    })),
    ...(starts?.length ? { starts } : {}),
    aspect: w / h,
    widthRel: (widthFrac * Math.min(pageW, pageH)) / w,
    color,
  };
}

/**
 * Place a signature in the middle of what is `visible` of a `stageW ×
 * stageH` stage (display pixels): ~35% of the visible width, shrunk if the
 * aspect would make it taller than 30% of the visible height. Returns
 * display-normalized points and the stroke width as a fraction of the
 * stage's min dimension (the editor's ink-width unit).
 */
export function placeSignature(
  sig: SavedSignature,
  stageW: number,
  stageH: number,
  visible: NormRect = { x: 0, y: 0, w: 1, h: 1 }
): { points: NormPoint[]; widthFrac: number } {
  const aspect = sig.aspect > 0 ? sig.aspect : 1;
  let w = stageW * visible.w * 0.35;
  let h = w / aspect;
  const maxH = stageH * visible.h * 0.3;
  if (h > maxH) {
    h = maxH;
    w = h * aspect;
  }
  const x0 = stageW * (visible.x + visible.w / 2) - w / 2;
  const y0 = stageH * (visible.y + visible.h / 2) - h / 2;
  return {
    points: sig.points.map((p) => ({
      x: (x0 + p.x * w) / stageW,
      y: (y0 + p.y * h) / stageH,
    })),
    widthFrac: (sig.widthRel * w) / Math.min(stageW, stageH),
  };
}

/** How strokes (px) are shown on the pad: scaled, then moved. */
export type PadView = { x: number; y: number; scale: number };

/**
 * Show strokes on a pad that now measures `w × h`, after the phone was turned:
 * moved, and smaller only if they are too large. The strokes themselves stay
 * as they were drawn, so turning the phone back brings back the old view.
 */
export function fitStrokes(strokes: NormPoint[][], w: number, h: number): PadView {
  if (strokes.length === 0 || w <= 0 || h <= 0) return { x: 0, y: 0, scale: 1 };
  const box = pointsBox(strokes.flat());
  const scale = Math.min(1, w / (box.w || 1), h / (box.h || 1));
  const shift = (from: number, length: number, room: number) =>
    Math.min(Math.max(0, from), room - length * scale) - from * scale;
  return { x: shift(box.x, box.w, w), y: shift(box.y, box.h, h), scale };
}

/**
 * What `storeSavedSignature` could not write, so the signature still works
 * (or stays forgotten) until the page is closed. Undefined: use storage.
 */
let unsavedSignature: SavedSignature | null | undefined;

/**
 * Whether what was stored can be drawn. It may be damaged or from another
 * version, and a single number that is none would break the page it is put on
 * and its download.
 */
function isSavedSignature(value: unknown): value is SavedSignature {
  const sig = value as SavedSignature;
  const isLength = (n: unknown) => Number.isFinite(n) && (n as number) > 0;
  return (
    Array.isArray(sig.points) &&
    sig.points.length > 1 &&
    // A little room for rounding.
    sig.points.every((p) => [p.x, p.y].every((n) => Number.isFinite(n) && n >= -0.01 && n <= 1.01)) &&
    (sig.starts === undefined ||
      (Array.isArray(sig.starts) &&
        sig.starts.every(
          (at, i, all) =>
            Number.isInteger(at) && at > (all[i - 1] ?? 0) && at < sig.points.length
        ))) &&
    isLength(sig.aspect) &&
    isLength(sig.widthRel) &&
    /^#[0-9a-f]{6}$/i.test(sig.color)
  );
}

/** Read the saved signature; null when absent, corrupt, or blocked. */
export function loadSavedSignature(): SavedSignature | null {
  if (unsavedSignature !== undefined) return unsavedSignature;
  try {
    const raw = window.localStorage.getItem(SIGNATURE_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isSavedSignature(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Persist (or clear, with null) the saved signature. Returns false when the
 * browser refused; the change then only lasts until the page is closed.
 */
export function storeSavedSignature(sig: SavedSignature | null): boolean {
  try {
    if (sig) {
      window.localStorage.setItem(SIGNATURE_STORAGE_KEY, JSON.stringify(sig));
    } else {
      window.localStorage.removeItem(SIGNATURE_STORAGE_KEY);
    }
    unsavedSignature = undefined;
    return true;
  } catch {
    unsavedSignature = sig;
    return false;
  }
}

/**
 * Saved signature — persist one freehand ink stroke (typically a
 * signature drawn in the page editor) and re-stamp it onto any page.
 *
 * Place in the architecture: the fullscreen editor
 * (`PageAnnotationEditor`) offers "Save as signature" for a selected ink
 * stroke and "Insert signature" in the Draw tool. The stroke is stored
 * shape-normalized (points relative to its own bounding box) so it can be
 * placed on pages of any size or aspect ratio without distortion.
 *
 * Invariants:
 *   - `points` are normalized to the stroke's bounding box ([0..1] both
 *     axes); `aspect` preserves the box's real width/height ratio.
 *   - `widthRel` is the stroke width as a fraction of the bounding-box
 *     width, so the pen scales with the signature when re-stamped.
 *   - Persistence is localStorage (browser-only) — works identically on
 *     the web and inside the Capacitor webview. All storage access is
 *     guarded: quota/blocked storage must never break the editor.
 */

import type { NormPoint } from "@/lib/annotations";

export type SavedSignature = {
  /** Stroke points normalized to the signature's own bounding box. */
  points: NormPoint[];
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
 * isn't square. Returns null for degenerate strokes (a single dot).
 */
export function signatureFromInk(
  points: NormPoint[],
  widthFrac: number,
  color: string,
  pageW: number,
  pageH: number
): SavedSignature | null {
  if (points.length < 2 || pageW <= 0 || pageH <= 0) return null;
  const px = points.map((p) => ({ x: p.x * pageW, y: p.y * pageH }));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of px) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  // A perfectly straight horizontal/vertical stroke still has one usable
  // axis; clamp the other to 1px so the aspect stays finite.
  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  if (maxX - minX < 2 && maxY - minY < 2) return null;
  return {
    points: px.map((p) => ({
      x: (p.x - minX) / w,
      y: (p.y - minY) / h,
    })),
    aspect: w / h,
    widthRel: (widthFrac * Math.min(pageW, pageH)) / w,
    color,
  };
}

/**
 * Place a saved signature centered on a `stageW × stageH` stage (display
 * pixels): ~35% of the stage width, shrunk if the aspect would make it
 * taller than 30% of the stage. Returns display-normalized points and the
 * stroke width as a fraction of the stage's min dimension (the editor's
 * ink-width unit).
 */
export function placeSignature(
  sig: SavedSignature,
  stageW: number,
  stageH: number
): { points: NormPoint[]; widthFrac: number } {
  const aspect = sig.aspect > 0 ? sig.aspect : 1;
  let w = stageW * 0.35;
  let h = w / aspect;
  const maxH = stageH * 0.3;
  if (h > maxH) {
    h = maxH;
    w = h * aspect;
  }
  const x0 = (stageW - w) / 2;
  const y0 = (stageH - h) / 2;
  return {
    points: sig.points.map((p) => ({
      x: (x0 + p.x * w) / stageW,
      y: (y0 + p.y * h) / stageH,
    })),
    widthFrac: (sig.widthRel * w) / Math.min(stageW, stageH),
  };
}

/** Read the saved signature; null when absent, corrupt, or blocked. */
export function loadSavedSignature(): SavedSignature | null {
  try {
    const raw = window.localStorage.getItem(SIGNATURE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedSignature;
    if (
      !Array.isArray(parsed.points) ||
      parsed.points.length < 2 ||
      typeof parsed.aspect !== "number" ||
      typeof parsed.widthRel !== "number" ||
      typeof parsed.color !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Persist (or clear, with null) the saved signature. Failures are silent. */
export function storeSavedSignature(sig: SavedSignature | null): void {
  try {
    if (sig) {
      window.localStorage.setItem(SIGNATURE_STORAGE_KEY, JSON.stringify(sig));
    } else {
      window.localStorage.removeItem(SIGNATURE_STORAGE_KEY);
    }
  } catch {
    /* storage blocked/full — the in-memory copy still works this session */
  }
}

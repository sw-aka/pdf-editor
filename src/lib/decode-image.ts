import { drawAndRead, scaleWithinLimit, takeDataUrl } from "./canvas";

/** Decode image bytes the way the browser shows them. */
export async function decodeImage(
  bytes: Uint8Array,
  type: string,
  name: string
): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  try {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () =>
        reject(new Error(`Could not decode ${name} as an image`));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** A preview at most `targetWidth` pixels wide, never larger than the picture. */
export function pictureThumbnail(
  img: HTMLImageElement,
  targetWidth: number
): string {
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  const wanted = Math.min(1, targetWidth / width);
  // Tall screenshots get narrower.
  const scale = wanted * scaleWithinLimit(width * wanted, height * wanted);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create 2D canvas context");
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return takeDataUrl(canvas);
}

/** The picture as a plain PNG that pdf-lib can always embed. */
export function reencodeAsPng(img: HTMLImageElement): Promise<Uint8Array> {
  return reencode(img, "image/png");
}

/** The same for photos: much smaller, but nothing can be see-through. */
export function reencodeAsJpeg(img: HTMLImageElement): Promise<Uint8Array> {
  return reencode(img, "image/jpeg", 0.92);
}

async function reencode(
  img: HTMLImageElement,
  type: string,
  quality?: number
): Promise<Uint8Array> {
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  const blob = await drawAndRead(
    width,
    height,
    (ctx) => ctx.drawImage(img, 0, 0, width, height),
    (canvas) => canvasToBlob(canvas, type, quality)
  );
  return new Uint8Array(await blob.arrayBuffer());
}

/** Much smaller than a PNG for scans; nothing can be see-through. */
export async function canvasToJpeg(
  canvas: HTMLCanvasElement
): Promise<Uint8Array> {
  const blob = await canvasToBlob(canvas, "image/jpeg", 0.92);
  if (!blob) throw new Error("Could not convert the image to image/jpeg");
  return new Uint8Array(await blob.arrayBuffer());
}

/** Null if the canvas is larger than the device allows. */
function canvasToBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality?: number
): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/** So long after a stroke with a pen (ms), a touch is the hand next to it. */
const RESTING_HAND_MS = 3000;

/** No fingertip covers that many px, but the side of a hand does. */
const HAND_PX = 100;

/**
 * Whether a touch is the hand of somebody who draws with a pen, and not a
 * finger that should draw. `penEnd` is when the last stroke ended (as
 * `performance.now()`) if it was one of a pen, else -Infinity.
 */
export function isRestingHand(
  touch: { pointerType: string; width: number; height: number },
  penEnd: number
): boolean {
  if (touch.pointerType !== "touch" || penEnd === -Infinity) return false;
  return (
    performance.now() - penEnd < RESTING_HAND_MS ||
    Math.max(touch.width, touch.height) > HAND_PX
  );
}

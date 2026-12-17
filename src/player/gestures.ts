/** Pure math for player touch gestures (MX-Player style), kept testable. */

export type GestureMode = 'none' | 'seek' | 'volume' | 'brightness';

export const GESTURE_THRESHOLD = 24;

/** Decide what a drag is once it passes the threshold. Horizontal wins ties (seek is primary). */
export function gestureMode(dx: number, dy: number, startX: number, width: number): GestureMode {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < GESTURE_THRESHOLD) return 'none';
  if (Math.abs(dx) >= Math.abs(dy)) return 'seek';
  return startX >= width / 2 ? 'volume' : 'brightness';
}

/** Seconds a full screen-width horizontal drag moves, MX-Player style. Fixed,
 *  NOT proportional to duration: on a 2-hour film the old half-duration mapping
 *  jumped ~1 minute per centimetre, which Ali reported as unusable. */
export const SEEK_FULL_WIDTH_SECONDS = 100;

/**
 * Horizontal drag target: full width ≈ 100s, so a quarter-screen drag ≈ 25s
 * and small drags stay fine-grained. The gesture threshold is subtracted so
 * the jump starts from ~0 instead of leaping when the mode locks in.
 * Clamped inside the film.
 */
export function seekTarget(startPosition: number, dx: number, width: number, duration: number): number {
  if (!duration || !width) return startPosition;
  const effective = Math.sign(dx) * Math.max(0, Math.abs(dx) - GESTURE_THRESHOLD);
  const delta = (effective / width) * SEEK_FULL_WIDTH_SECONDS;
  return Math.max(0, Math.min(duration - 1, startPosition + delta));
}

/** Vertical drag value 0..1: up increases, ~300px covers the full range. */
export function verticalValue(startValue: number, dy: number): number {
  return Math.max(0, Math.min(1, startValue - dy / 300));
}

/** Pure math for player touch gestures (MX-Player style), kept testable. */

export type GestureMode = 'none' | 'seek' | 'volume' | 'brightness';

export const GESTURE_THRESHOLD = 24;

/** Decide what a drag is once it passes the threshold. Horizontal wins ties (seek is primary). */
export function gestureMode(dx: number, dy: number, startX: number, width: number): GestureMode {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < GESTURE_THRESHOLD) return 'none';
  if (Math.abs(dx) >= Math.abs(dy)) return 'seek';
  return startX >= width / 2 ? 'volume' : 'brightness';
}

/**
 * Horizontal drag target: dragging across the full width scrubs half the film,
 * so short drags stay precise on long titles. Clamped inside the film.
 */
export function seekTarget(startPosition: number, dx: number, width: number, duration: number): number {
  if (!duration || !width) return startPosition;
  const delta = (dx / width) * duration * 0.5;
  return Math.max(0, Math.min(duration - 1, startPosition + delta));
}

/** Vertical drag value 0..1: up increases, ~300px covers the full range. */
export function verticalValue(startValue: number, dy: number): number {
  return Math.max(0, Math.min(1, startValue - dy / 300));
}

/** Skip-intro button rules, kept pure for tests. */
export const SKIP_INTRO_SECONDS = 60;
/** Intros live at the start; past this the button would only be clutter. */
export const SKIP_INTRO_WINDOW = 180;

export function shouldShowSkipIntro(position: number, duration: number, skipSeconds: number = SKIP_INTRO_SECONDS): boolean {
  if (!duration || duration < 600) return false; // clips and trailers have no intro to skip
  return position >= 3 && position < SKIP_INTRO_WINDOW && position + skipSeconds < duration - 30;
}

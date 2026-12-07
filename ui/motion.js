// One place for the reduced-motion preference: read at call time, so a change in the OS setting applies at once.
export function prefersReducedMotion() {
  try {
    return !!(typeof window !== 'undefined' && window.matchMedia
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

export const DEFAULT_MIN_CONTENT_LENGTH = 15;
export const DEFAULT_MAX_CONTENT_LENGTH = 80;
export const MAX_CONTENT_LENGTH = 200;

function normalizeLength(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

export function normalizeContentLengthRange(minLength: number, maxLength: number): {
  minLength: number;
  maxLength: number;
} {
  const min = Math.min(Math.max(normalizeLength(minLength, DEFAULT_MIN_CONTENT_LENGTH), 1), MAX_CONTENT_LENGTH);
  const max = Math.min(Math.max(normalizeLength(maxLength, DEFAULT_MAX_CONTENT_LENGTH), min), MAX_CONTENT_LENGTH);
  return { minLength: min, maxLength: max };
}

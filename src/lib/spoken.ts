/**
 * The next text of a live region. Screen readers only speak changes, so the
 * same message again gets a space that is neither seen nor heard.
 */
export function nextSpoken(shown: string, message: string): string {
  return shown === message ? `${message}\u00a0` : message;
}

/**
 * Before `gone` disappears, for example a message with its own button to
 * close it: the focus goes on to the next button. (Not to a field: phones would open their
 * keyboard.) Otherwise it would
 * be on nothing, and some browsers start again at the top of the page.
 */
export function focusNext(gone: Element) {
  const all = document.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled], [tabindex="-1"]), [tabindex="0"]'
  );
  const next = [...all].find(
    (el) =>
      !gone.contains(el) &&
      gone.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING &&
      el.getClientRects().length > 0
  );
  next?.focus({ preventScroll: true });
}

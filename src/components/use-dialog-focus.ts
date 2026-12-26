import { useEffect, type RefObject } from "react";

/**
 * Keyboard and screen reader stay inside an open dialog: it gets the focus,
 * everything around it is switched off, and the focus returns to where it was
 * when the dialog closes. The dialog element needs `tabIndex={-1}`.
 */
export function useDialogFocus(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const before = document.activeElement;
    const switchedOff: Element[] = [];
    for (
      let node: Element = dialog;
      node !== document.body && node.parentElement;
      node = node.parentElement
    ) {
      for (const sibling of node.parentElement.children) {
        if (sibling === node || sibling.hasAttribute("inert")) continue;
        sibling.setAttribute("inert", "");
        switchedOff.push(sibling);
      }
    }
    // Messages can appear next to the dialog while it is open. What is added
    // to the body itself is not ours, a password manager for example.
    const observer = new MutationObserver((changes) => {
      for (const node of changes.flatMap((change) => [...change.addedNodes])) {
        if (!(node instanceof Element) || node.contains(dialog)) continue;
        if (node.matches('[role="dialog"], [inert]')) continue;
        node.setAttribute("inert", "");
        switchedOff.push(node);
      }
    });
    for (
      let node = dialog.parentElement;
      node && node !== document.body;
      node = node.parentElement
    ) {
      observer.observe(node, { childList: true });
    }
    if (!dialog.contains(document.activeElement)) {
      dialog.focus({ preventScroll: true });
    }
    return () => {
      observer.disconnect();
      for (const element of switchedOff) element.removeAttribute("inert");
      if (before instanceof HTMLElement && before.isConnected) {
        before.focus({ preventScroll: true });
      }
    };
  }, [ref]);
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isElementHidden(el: HTMLElement): boolean {
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (el.style?.display === "none" || el.style?.visibility === "hidden") return true;
  if (typeof el.closest === "function" && el.closest('[aria-hidden="true"], [hidden]')) {
    return true;
  }
  return false;
}

/** Return keyboard-focusable, non-disabled, non-hidden elements within `container`. */
export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => !isElementHidden(el));
}

/**
 * Handle Escape and Tab/Shift+Tab focus trapping within an open modal container.
 */
export function handleModalKeyDown(
  container: HTMLElement | null,
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "preventDefault">,
  onEscape: () => void,
  activeElement: Element | null = typeof document !== "undefined" ? document.activeElement : null,
): void {
  if (event.key === "Escape") {
    event.preventDefault();
    onEscape();
    return;
  }

  if (event.key !== "Tab" || !container) return;

  const focusable = getFocusableElements(container);
  if (focusable.length === 0) {
    event.preventDefault();
    return;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const isInside = activeElement ? container.contains(activeElement) : false;

  if (event.shiftKey) {
    if (!isInside || activeElement === first) {
      event.preventDefault();
      last.focus();
    }
  } else if (!isInside || activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

export interface ModalFocusOptions {
  container: HTMLElement | null;
  getOnEscape: () => () => void;
  initialFocus?: HTMLElement | null;
}

/**
 * Attach Escape + Tab focus trap on `document`, focus inside the modal if focus
 * is not already inside it, and restore focus to the trigger element on cleanup.
 */
export function setupModalDialog({
  container,
  getOnEscape,
  initialFocus,
}: ModalFocusOptions): () => void {
  if (typeof document === "undefined" || !container) {
    return () => {};
  }

  const previousActive = document.activeElement as HTMLElement | null;

  if (!container.contains(document.activeElement)) {
    const target =
      initialFocus && !isElementHidden(initialFocus)
        ? initialFocus
        : getFocusableElements(container)[0];
    if (target && typeof target.focus === "function") {
      target.focus();
    } else if (typeof container.focus === "function") {
      if (!container.hasAttribute("tabindex")) {
        container.setAttribute("tabindex", "-1");
      }
      container.focus();
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    handleModalKeyDown(container, event, getOnEscape());
  };

  document.addEventListener("keydown", onKeyDown);

  return () => {
    document.removeEventListener("keydown", onKeyDown);
    if (
      previousActive &&
      previousActive.isConnected !== false &&
      typeof previousActive.focus === "function"
    ) {
      previousActive.focus();
    }
  };
}

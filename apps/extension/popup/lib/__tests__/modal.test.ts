import { afterEach, describe, expect, it, vi } from "vitest";
import { handleModalKeyDown, setupModalDialog } from "@shared";

type FakeElement = HTMLElement & {
  disabled?: boolean;
};

function makeFakeElement(tag: string, initialAttrs: Record<string, string> = {}): FakeElement {
  const attrs: Record<string, string> = { ...initialAttrs };
  const el = {
    tagName: tag.toUpperCase(),
    isConnected: true,
    style: {} as CSSStyleDeclaration,
    disabled: "disabled" in initialAttrs,
    getAttribute(name: string) {
      return name in attrs ? attrs[name] : null;
    },
    setAttribute(name: string, value: string) {
      attrs[name] = value;
    },
    hasAttribute(name: string) {
      return name in attrs;
    },
    closest() {
      return null;
    },
    focus: vi.fn(),
  } as unknown as FakeElement;
  return el;
}

describe("@shared modal keyboard & focus management", () => {
  const origDocument = globalThis.document;

  afterEach(() => {
    globalThis.document = origDocument;
  });

  it("closes on Escape and traps Tab / Shift+Tab between first and last enabled elements", () => {
    const first = makeFakeElement("button");
    const middleDisabled = makeFakeElement("button", { disabled: "" });
    const middleHidden = makeFakeElement("button");
    middleHidden.style.display = "none";
    const last = makeFakeElement("button");

    const elements = [first, last];
    const container = {
      contains: (node: unknown) => elements.includes(node as FakeElement),
      querySelectorAll: () => [first, middleDisabled, middleHidden, last],
    } as unknown as HTMLElement;

    const onEscape = vi.fn();

    // Tab on last wraps to first
    const tabLastEvent = { key: "Tab", shiftKey: false, preventDefault: vi.fn() };
    handleModalKeyDown(container, tabLastEvent, onEscape, last);
    expect(tabLastEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(first.focus).toHaveBeenCalledTimes(1);

    // Shift+Tab on first wraps to last
    const shiftTabFirstEvent = { key: "Tab", shiftKey: true, preventDefault: vi.fn() };
    handleModalKeyDown(container, shiftTabFirstEvent, onEscape, first);
    expect(shiftTabFirstEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(last.focus).toHaveBeenCalledTimes(1);

    // Escape calls onEscape
    const escEvent = { key: "Escape", shiftKey: false, preventDefault: vi.fn() };
    handleModalKeyDown(container, escEvent, onEscape, first);
    expect(escEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("focuses initial target on setup and restores previous active element on cleanup", () => {
    const trigger = makeFakeElement("button");
    const firstBtn = makeFakeElement("button");
    const listeners: Record<string, (e: KeyboardEvent) => void> = {};

    (globalThis as unknown as { document: unknown }).document = {
      activeElement: trigger,
      addEventListener: (type: string, cb: (e: KeyboardEvent) => void) => {
        listeners[type] = cb;
      },
      removeEventListener: (type: string) => {
        delete listeners[type];
      },
    };

    const container = {
      contains: (node: unknown) => node === firstBtn,
      querySelectorAll: () => [firstBtn],
    } as unknown as HTMLElement;

    const onEscape = vi.fn();
    const cleanup = setupModalDialog({
      container,
      getOnEscape: () => onEscape,
      initialFocus: firstBtn,
    });

    expect(firstBtn.focus).toHaveBeenCalledTimes(1);
    expect(listeners.keydown).toBeTypeOf("function");

    listeners.keydown({ key: "Escape", shiftKey: false, preventDefault: vi.fn() } as unknown as KeyboardEvent);
    expect(onEscape).toHaveBeenCalledTimes(1);

    cleanup();
    expect(listeners.keydown).toBeUndefined();
    expect(trigger.focus).toHaveBeenCalledTimes(1);
  });
});

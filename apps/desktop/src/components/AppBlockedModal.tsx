import { useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { ShieldSlash } from "@phosphor-icons/react/ShieldSlash";
import { X } from "@phosphor-icons/react/X";
import { ArrowLeft } from "@phosphor-icons/react/ArrowLeft";
import type { BlockedAppEvent } from "../lib/ipc";

interface Props {
  event: BlockedAppEvent | null;
  isOpen: boolean;
  onDismiss: () => void;
  onBackToFocus: () => void;
}

export function AppBlockedModal({
  event,
  isOpen,
  onDismiss,
  onBackToFocus,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (isOpen) {
      previousActiveElement.current = document.activeElement as HTMLElement | null;
      const timer = setTimeout(() => {
        primaryButtonRef.current?.focus();
      }, 0);

      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onDismissRef.current();
          return;
        }

        if (e.key === "Tab") {
          if (!dialogRef.current) return;
          const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
            'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
          );
          if (focusable.length === 0) return;

          const first = focusable[0];
          const last = focusable[focusable.length - 1];

          if (e.shiftKey) {
            if (document.activeElement === first) {
              e.preventDefault();
              last.focus();
            }
          } else {
            if (document.activeElement === last) {
              e.preventDefault();
              first.focus();
            }
          }
        }
      };

      document.addEventListener("keydown", handleKeyDown);
      return () => {
        clearTimeout(timer);
        document.removeEventListener("keydown", handleKeyDown);
        if (previousActiveElement.current && typeof previousActiveElement.current.focus === "function") {
          previousActiveElement.current.focus();
        }
      };
    }
  }, [isOpen]);

  const appName = event?.app_name || "Application";
  const count = event?.count || 1;

  return (
    <AnimatePresence>
      {isOpen && event && (
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="blocked-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-sm"
          style={{
            background: "rgba(26, 26, 26, 0.48)",
            fontFamily: "var(--font-sans)",
          }}
        >
          <motion.div
            key={appName}
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            className="relative w-full max-w-md rounded-[var(--radius-card)] p-7 flex flex-col items-center text-center overflow-hidden"
            style={{
              backgroundColor: "var(--color-lumen)",
              border: "1px solid var(--color-border)",
              boxShadow: "0 20px 50px rgba(26, 26, 26, 0.2)",
            }}
          >
            {/* Top Close Button */}
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Close alert"
              className="btn-icon absolute top-4 right-4 p-2 rounded-[var(--radius-pill)] cursor-pointer transition-colors bg-[var(--color-neutral-50)] hover:bg-[var(--color-lumen-dark)] text-[var(--color-neutral-600)] hover:text-[var(--color-vast)] border border-[var(--color-border)]"
            >
              <X size={18} weight="bold" />
            </button>

            {/* Icon Header */}
            <div
              className="w-16 h-16 rounded-[var(--radius-card)] flex items-center justify-center mb-5"
              style={{
                backgroundColor: "var(--color-accent-50)",
                border: "1px solid var(--color-accent-100)",
              }}
            >
              <ShieldSlash size={32} weight="bold" color="var(--color-fathom)" />
            </div>

            {/* Title & App Name */}
            <h2
              id="blocked-modal-title"
              className="text-2xl font-bold tracking-tight mb-2"
              style={{ color: "var(--color-vast)", fontFamily: "var(--font-serif)" }}
            >
              {appName} Blocked
            </h2>

            <p
              className="text-sm leading-relaxed mb-6 max-w-xs"
              style={{ color: "var(--color-neutral-500)" }}
            >
              FocusBlock closed{" "}
              <span className="font-semibold" style={{ color: "var(--color-vast)" }}>
                {appName}
              </span>{" "}
              to protect your focus session. Stay in your flow!
            </p>

            {/* Debounce / Attempt badge if user launched multiple times */}
            {count > 1 && (
              <div
                className="mb-6 px-3 py-1 rounded-full text-xs font-medium"
                style={{
                  backgroundColor: "var(--color-dawn)",
                  color: "var(--color-vast)",
                  border: "1px solid var(--color-border)",
                }}
              >
                Blocked {count} launch attempts
              </div>
            )}

            {/* Actions: Primary "Back to Focus" button */}
            <div className="w-full flex flex-col gap-3">
              <button
                ref={primaryButtonRef}
                type="button"
                onClick={onBackToFocus}
                className="btn-primary w-full py-3 px-5 rounded-[var(--radius-pill)] font-semibold text-sm flex items-center justify-center gap-2 cursor-pointer transition-colors bg-[var(--color-fathom)] hover:bg-[var(--color-accent-700)] text-[var(--color-lumen)]"
                style={{
                  boxShadow: "0 2px 8px rgba(26, 26, 26, 0.12)",
                }}
              >
                <ArrowLeft size={16} weight="bold" />
                Back to Focus
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}

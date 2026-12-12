import { useCallback, useEffect, useRef, useState } from "react";
import { SpinnerGap } from "@phosphor-icons/react/SpinnerGap";

export type LoadPhase = "loading" | "error" | "ready";

function toErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return fallback;
}

/** Shared async load state machine: loading -> ready/error with Retry and stale-call guards. */
export function useLoadState(onRefreshError?: (message: string) => void) {
  const [phase, setPhase] = useState<LoadPhase>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadedOnceRef = useRef(false);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
    };
  }, []);

  const runLoad = useCallback(
    async <T,>(fetcher: () => Promise<T>, onSuccess: (data: T) => void, fallbackMessage: string) => {
      const seq = ++seqRef.current;
      try {
        const data = await fetcher();
        if (!mountedRef.current || seq !== seqRef.current) return;
        loadedOnceRef.current = true;
        onSuccess(data);
        setLoadError(null);
        setPhase("ready");
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return;
        const message = toErrorMessage(err, fallbackMessage);
        if (!loadedOnceRef.current) {
          setLoadError(message);
          setPhase("error");
        } else {
          onRefreshError?.(message);
        }
      }
    },
    [onRefreshError],
  );

  const retryLoad = useCallback(
    <T,>(fetcher: () => Promise<T>, onSuccess: (data: T) => void, fallbackMessage: string) => {
      setLoadError(null);
      setPhase("loading");
      void runLoad(fetcher, onSuccess, fallbackMessage);
    },
    [runLoad],
  );

  return { phase, loadError, runLoad, retryLoad };
}

/** Consistent inline loading indicator for desktop list and settings views. */
export function ListLoading({ label = "Loading…" }: { label?: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: "8px",
        padding: "36px 0",
        color: "var(--color-neutral-400)",
        fontSize: "13px",
      }}
    >
      <SpinnerGap size={16} weight="bold" className="animate-spin" />
      <span>{label}</span>
    </div>
  );
}

/** Honest load-failure state with a Retry button so failures never masquerade as empty lists. */
export function ListLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      style={{
        padding: "12px 14px",
        background: "var(--color-error-bg)",
        border: "1px solid var(--color-error-border)",
        borderRadius: "var(--radius-control)",
        fontSize: "12px",
        color: "var(--color-error-text)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "12px",
      }}
    >
      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{message}</span>
      <button
        type="button"
        className="btn-primary"
        onClick={onRetry}
        style={{
          padding: "6px 14px",
          minHeight: "32px",
          fontSize: "12px",
          fontWeight: 600,
          fontFamily: "var(--font-sans)",
          background: "var(--color-vast)",
          color: "var(--color-lumen)",
          border: "none",
          borderRadius: "var(--radius-pill)",
          cursor: "pointer",
          whiteSpace: "nowrap",
          flexShrink: 0,
        }}
      >
        Retry
      </button>
    </div>
  );
}

/** Empty-list placeholder shown only after loading has succeeded with zero items. */
export function ListEmpty({ message, padding = "36px 0", fontSize = "13px" }: { message: string; padding?: string; fontSize?: string }) {
  return (
    <div
      style={{
        textAlign: "center",
        padding,
        color: "var(--color-neutral-400)",
        fontSize,
      }}
    >
      {message}
    </div>
  );
}

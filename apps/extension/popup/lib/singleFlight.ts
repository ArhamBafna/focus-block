import { useCallback, useEffect, useRef, useState } from "react";

export interface SingleFlightController {
  isInFlight: () => boolean;
  run: <T>(fn: () => Promise<T>) => Promise<T | undefined>;
}

/**
 * Synchronous re-entrancy guard for async UI actions so rapid double-clicks
 * before React re-renders cannot dispatch duplicate requests.
 */
export function createSingleFlight(onChange?: (inFlight: boolean) => void): SingleFlightController {
  let active = false;
  return {
    isInFlight: () => active,
    async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
      if (active) return undefined;
      active = true;
      onChange?.(true);
      try {
        return await fn();
      } finally {
        active = false;
        onChange?.(false);
      }
    },
  };
}

/**
 * React wrapper over `createSingleFlight` that exposes `inFlight` state for
 * disabling buttons while an async request is pending.
 */
export function useSingleFlight() {
  const [inFlight, setInFlight] = useState(false);
  const mountedRef = useRef(true);
  const controllerRef = useRef<SingleFlightController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (!controllerRef.current) {
    controllerRef.current = createSingleFlight((next) => {
      if (mountedRef.current) setInFlight(next);
    });
  }

  const run = useCallback(<T,>(fn: () => Promise<T>) => controllerRef.current!.run(fn), []);
  return { inFlight, run };
}

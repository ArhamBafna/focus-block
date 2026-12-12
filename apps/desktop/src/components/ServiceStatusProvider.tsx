import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BridgeEnvelope, ipc, ServiceStatus } from "../lib/ipc";

const DEFAULT_POLL_INTERVAL_MS = 1000;

export interface ServiceStatusContextValue {
  status: ServiceStatus | null;
  loading: boolean;
  error: string | null;
  unreachable: boolean;
  degraded: boolean;
  refresh: () => Promise<void>;
  retry: () => Promise<void>;
}

const ServiceStatusContext = createContext<ServiceStatusContextValue | null>(null);

interface ServiceStatusProviderProps {
  children: React.ReactNode;
  pollIntervalMs?: number;
}

/**
 * Single desktop-wide status poller. Owns the interval, exposes status, loading,
 * error, unreachable/degraded flags, and refresh/retry actions without ever
 * faking an active session when the service cannot be reached.
 */
export function ServiceStatusProvider({
  children,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}: ServiceStatusProviderProps) {
  // Last-known-good status. Kept during transient failures only when an active
  // session was already confirmed so Home does not snap to a fake idle state.
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const statusRef = useRef<ServiceStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unreachable, setUnreachable] = useState(false);
  const [degraded, setDegraded] = useState(false);

  const mountedRef = useRef(true);
  const inFlightCountRef = useRef(0);
  const nextSeqRef = useRef(0);
  const lastCompletedSeqRef = useRef(0);

  const applyEnvelope = useCallback((envelope: BridgeEnvelope<ServiceStatus>) => {
    if (envelope.ok) {
      statusRef.current = envelope.data;
      setStatus(envelope.data);
      setLoading(false);
      setError(null);
      setUnreachable(false);
      setDegraded(false);
      return;
    }

    setLoading(false);
    setError(envelope.message);

    if (envelope.kind === "app") {
      console.error("[service]", envelope.message);
    }

    if (statusRef.current?.active_session) {
      // Mid-session transport or poll failure: keep the confirmed active session
      // visible with an honest degraded indicator while polling continues.
      setDegraded(true);
      setUnreachable(false);
      return;
    }

    statusRef.current = null;
    setStatus(null);
    setUnreachable(true);
    setDegraded(false);
  }, []);

  const fetchStatus = useCallback(async () => {
    const seq = ++nextSeqRef.current;
    inFlightCountRef.current += 1;
    try {
      let envelope: BridgeEnvelope<ServiceStatus>;
      try {
        envelope = await ipc.getStatusSafe();
      } catch (err) {
        envelope = {
          ok: false,
          kind: "unavailable",
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (!mountedRef.current || seq < lastCompletedSeqRef.current) {
        return;
      }
      lastCompletedSeqRef.current = seq;
      applyEnvelope(envelope);
    } finally {
      inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
    }
  }, [applyEnvelope]);

  useEffect(() => {
    mountedRef.current = true;
    void fetchStatus();
    const timer = window.setInterval(() => {
      if (inFlightCountRef.current === 0) {
        void fetchStatus();
      }
    }, pollIntervalMs);

    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
    };
  }, [fetchStatus, pollIntervalMs]);

  const value = useMemo<ServiceStatusContextValue>(
    () => ({
      status,
      loading,
      error,
      unreachable,
      degraded,
      refresh: fetchStatus,
      retry: fetchStatus,
    }),
    [status, loading, error, unreachable, degraded, fetchStatus],
  );

  return (
    <ServiceStatusContext.Provider value={value}>
      {children}
    </ServiceStatusContext.Provider>
  );
}

/** Reads the shared service status managed by ServiceStatusProvider. */
export function useServiceStatus(): ServiceStatusContextValue {
  const ctx = useContext(ServiceStatusContext);
  if (!ctx) {
    throw new Error("useServiceStatus must be used within a ServiceStatusProvider");
  }
  return ctx;
}

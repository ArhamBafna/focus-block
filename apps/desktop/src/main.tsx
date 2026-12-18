import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

class ErrorBoundary extends React.Component<{children: React.ReactNode}, {hasError: boolean, error: unknown}> {
  constructor(props: {children: React.ReactNode}) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: unknown) {
    return { hasError: true, error };
  }

  render() {
    if (this.state.hasError) {
      const detail =
        this.state.error instanceof Error
          ? this.state.error.stack ?? this.state.error.message
          : String(this.state.error);
      return (
        <div style={{ padding: 24, color: "var(--color-error-text)", background: "var(--color-background)", height: "100vh", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: 12, fontFamily: "var(--font-sans)" }}>
          <h2 style={{ margin: 0, color: "var(--color-vast)", fontFamily: "var(--font-serif)" }}>Something Went Wrong</h2>
          <p style={{ color: "var(--color-neutral-500)", margin: 0 }}>An unexpected error occurred in the desktop UI.</p>
          <pre style={{ padding: 12, background: "var(--color-surface)", border: "1px solid var(--color-lumen-dark)", borderRadius: "var(--radius-control)", overflow: "auto", fontSize: 12, flex: 1 }}>{detail}</pre>
          <button type="button" className="btn-primary" onClick={() => window.location.reload()} style={{ padding: "8px 18px", background: "var(--color-vast)", color: "var(--color-lumen)", border: "none", borderRadius: "var(--radius-pill)", cursor: "pointer", alignSelf: "flex-start", fontWeight: 600 }}>Reload App</button>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);

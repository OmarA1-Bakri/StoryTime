import "./calls.css";

export default function LoadingCalls() {
  return (
    <main className="calls-page">
      <header className="calls-header">
        <span className="calls-brand">
          <span aria-hidden="true">ST</span>
          Adult workspace
        </span>
      </header>
      <div className="calls-shell">
        <section className="calls-panel calls-loading" aria-busy="true">
          <h1>Foreground calls</h1>
          <p role="status">Loading call registration and inbox…</p>
        </section>
      </div>
    </main>
  );
}

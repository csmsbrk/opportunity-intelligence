const stats = [
  { label: "Verified opportunities", value: "0", note: "Awaiting source verification" },
  { label: "Free to enter", value: "0", note: "No additional wagering" },
  { label: "Philippines eligible", value: "0", note: "Eligibility must be evidenced" },
  { label: "Closing soon", value: "0", note: "Deadline monitoring" }
];

export default function App() {
  return (
    <main className="shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Opportunity Intelligence home">
          <span className="brand-mark">OI</span>
          <span>Opportunity Intelligence</span>
        </a>
        <span className="environment">PRIVATE BETA</span>
      </header>

      <section className="hero">
        <p className="eyebrow">YOUR OPPORTUNITY RADAR</p>
        <h1>Find opportunities.<br /><span>Make every entry count.</span></h1>
        <p className="intro">
          Discover legitimate online competitions and prize opportunities.
          Every recommendation must be remote, Philippines-accessible, and evidence-backed.
        </p>
        <div className="guardrails">
          <span>✓ Fully remote</span>
          <span>✓ Philippines eligible</span>
          <span>✓ No wagering</span>
        </div>
      </section>

      <section className="stats" aria-label="Opportunity statistics">
        {stats.map((stat) => (
          <article className="stat-card" key={stat.label}>
            <p>{stat.label}</p>
            <strong>{stat.value}</strong>
            <span>{stat.note}</span>
          </article>
        ))}
      </section>

      <section className="workspace">
        <div className="section-heading">
          <div>
            <p className="eyebrow">DISCOVERY FEED</p>
            <h2>Opportunity explorer</h2>
          </div>
          <span className="status-pill">Discovery engine not connected</span>
        </div>
        <div className="empty-state">
          <div className="empty-icon">⌕</div>
          <h3>Your opportunity feed is being prepared</h3>
          <p>
            The next step is connecting the database and building source discovery.
            No opportunity will appear here until its eligibility and evidence have been reviewed.
          </p>
        </div>
      </section>

      <footer>
        <span>Opportunity Intelligence</span>
        <span>Evidence first. No wagering. Remote participation only.</span>
      </footer>
    </main>
  );
}

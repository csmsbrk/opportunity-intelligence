import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "./client/api";
import OpportunityDrawer from "./client/OpportunityDrawer";
import {
  LEGITIMACY_STATUSES,
  OPPORTUNITY_CATEGORIES,
  REWARD_TYPES,
  type DiscoveryRunSummary,
  type DiscoverySource,
  type EnrichedOpportunity,
  type GlobalHistoryItem,
  type HealthStatus,
  type LegitimacyStatus,
  type Organiser,
  type RewardType,
  type StatsSummary
} from "./shared/types";
import { SUPPORTED_REGIONS, type RegionOption } from "./shared/regions";

type NavSection =
  | "overview"
  | "explorer"
  | "confirmed"
  | "conditional"
  | "excluded"
  | "deadlines"
  | "saved"
  | "organisers"
  | "sources"
  | "history"
  | "settings";

const SAVED_STORAGE_KEY = "oi_saved_opportunity_ids_v1";

const NAV_ITEMS: Array<{ id: NavSection; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "explorer", label: "Explorer" },
  { id: "confirmed", label: "Confirmed" },
  { id: "conditional", label: "Conditional" },
  { id: "excluded", label: "Excluded" },
  { id: "deadlines", label: "Deadlines" },
  { id: "saved", label: "Saved" },
  { id: "organisers", label: "Organisers" },
  { id: "sources", label: "Sources" },
  { id: "history", label: "History" },
  { id: "settings", label: "Settings" }
];

function formatDeadline(iso: string | null): string {
  if (!iso) return "No deadline listed";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const days = Math.ceil((ms - Date.now()) / (1000 * 60 * 60 * 24));
  const dateStr = new Date(ms).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric"
  });
  if (days < 0) return `${dateStr} (ended)`;
  if (days === 0) return `${dateStr} (today)`;
  return `${dateStr} (${days}d left)`;
}

export default function App() {
  const [section, setSection] = useState<NavSection>("overview");
  const [loading, setLoading] = useState(true);
  const [runningDiscovery, setRunningDiscovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<DiscoveryRunSummary | null>(null);

  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [stats, setStats] = useState<StatsSummary | null>(null);
  const [opportunities, setOpportunities] = useState<EnrichedOpportunity[]>([]);
  const [organisers, setOrganisers] = useState<Organiser[]>([]);
  const [sources, setSources] = useState<DiscoverySource[]>([]);
  const [history, setHistory] = useState<GlobalHistoryItem[]>([]);
  const [targetCountries, setTargetCountries] = useState<string[]>(["PH"]);
  const [supportedRegions, setSupportedRegions] = useState<RegionOption[]>(SUPPORTED_REGIONS);
  const [savingRegions, setSavingRegions] = useState(false);

  // Explorer filters
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [freeOnly, setFreeOnly] = useState(true);
  const [sortBy, setSortBy] = useState<"score" | "deadline">("score");

  // Selection & modals
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showAddOpp, setShowAddOpp] = useState(false);

  // Saved IDs in localStorage
  const [savedIds, setSavedIds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(SAVED_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });

  // Add Source form
  const [srcName, setSrcName] = useState("");
  const [srcUrl, setSrcUrl] = useState("");
  const [srcType, setSrcType] = useState("rss");

  // Add Opportunity form
  const [newTitle, setNewTitle] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [newRulesUrl, setNewRulesUrl] = useState("");
  const [newCategory, setNewCategory] = useState<string>("hackathon");
  const [newPrize, setNewPrize] = useState("");
  const [newCurrency, setNewCurrency] = useState("USD");
  const [newRewardType, setNewRewardType] = useState<RewardType>("cash");
  const [newDeadline, setNewDeadline] = useState("");
  const [newDesc, setNewDesc] = useState("");

  const toggleSave = (id: string) => {
    setSavedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      try {
        localStorage.setItem(SAVED_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [h, st, opps, orgs, srcs, hist, prefsRes] = await Promise.all([
        api.getDiagnostics(),
        api.getStats(),
        api.getOpportunities({ sort: "score", limit: 200 }),
        api.getOrganisers(),
        api.getSources(),
        api.getHistory(),
        api.getPreferences()
      ]);
      setHealth(h);
      setStats(st.stats);
      setOpportunities(opps.items);
      setOrganisers(orgs.items);
      setSources(srcs.items);
      setHistory(hist.items);
      setTargetCountries(prefsRes.preferences.targetCountries);
      setSupportedRegions(prefsRes.supportedRegions);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load dashboard data");
    } finally {
      setLoading(false);
    }
  }, []);

  const handleToggleCountry = async (code: string) => {
    const exists = targetCountries.includes(code);
    if (exists && targetCountries.length === 1) return;
    const next = exists
      ? targetCountries.filter((c) => c !== code)
      : [...targetCountries, code];
    setSavingRegions(true);
    setError(null);
    try {
      const res = await api.updatePreferences({ targetCountries: next });
      setTargetCountries(res.preferences.targetCountries);
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update regions");
    } finally {
      setSavingRegions(false);
    }
  };

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const handleRunDiscovery = async () => {
    setRunningDiscovery(true);
    setError(null);
    try {
      const { run } = await api.runDiscovery();
      setLastRun(run);
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Discovery run failed");
    } finally {
      setRunningDiscovery(false);
    }
  };

  const handleAddSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!srcName.trim() || !srcUrl.trim()) return;
    setError(null);
    try {
      await api.createSource({
        name: srcName.trim(),
        source_url: srcUrl.trim(),
        source_type: srcType
      });
      setSrcName("");
      setSrcUrl("");
      await refreshAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add source");
    }
  };

  const handleAddOpportunity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newUrl.trim()) return;
    setError(null);
    try {
      const created = await api.createOpportunity({
        title: newTitle.trim(),
        official_url: newUrl.trim(),
        rules_url: newRulesUrl.trim() || null,
        category: newCategory,
        prize_pool_amount: newPrize ? Number(newPrize) : null,
        prize_currency: newPrize ? newCurrency : null,
        reward_type: newRewardType,
        registration_deadline: newDeadline ? new Date(newDeadline).toISOString() : null,
        description: newDesc.trim() || null
      });
      setNewTitle("");
      setNewUrl("");
      setNewRulesUrl("");
      setNewPrize("");
      setNewDeadline("");
      setNewDesc("");
      setShowAddOpp(false);
      await refreshAll();
      setSelectedId(created.item.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create opportunity");
    }
  };

  const filteredOpportunities = useMemo(() => {
    let list = [...opportunities];

    if (section === "confirmed") {
      list = list.filter((o) => o.verification_status === "confirmed");
    } else if (section === "conditional") {
      list = list.filter(
        (o) => o.verification_status === "conditional" || o.verification_status === "unverified"
      );
    } else if (section === "excluded") {
      list = list.filter(
        (o) => o.verification_status === "excluded" || o.verification_status === "expired"
      );
    } else if (section === "saved") {
      const set = new Set(savedIds);
      list = list.filter((o) => set.has(o.id));
    } else if (section === "deadlines") {
      list = list
        .filter(
          (o) =>
            o.registration_deadline &&
            o.verification_status !== "excluded" &&
            o.verification_status !== "expired"
        )
        .sort(
          (a, b) =>
            Date.parse(a.registration_deadline ?? "") - Date.parse(b.registration_deadline ?? "")
        );
      return list;
    } else if (section === "explorer") {
      if (statusFilter) list = list.filter((o) => o.verification_status === statusFilter);
      if (categoryFilter) list = list.filter((o) => o.category === categoryFilter);
      if (freeOnly) {
        list = list.filter(
          (o) => o.entry_cost_amount === 0 && o.additional_wagering_required === 0
        );
      }
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        list = list.filter(
          (o) =>
            o.title.toLowerCase().includes(q) ||
            (o.description ?? "").toLowerCase().includes(q) ||
            (o.skill_alignment ?? "").toLowerCase().includes(q)
        );
      }
    }

    if (sortBy === "score") {
      list.sort((a, b) => b.score.total - a.score.total);
    } else {
      list.sort((a, b) => {
        if (!a.registration_deadline && !b.registration_deadline) return 0;
        if (!a.registration_deadline) return 1;
        if (!b.registration_deadline) return -1;
        return Date.parse(a.registration_deadline) - Date.parse(b.registration_deadline);
      });
    }

    return list;
  }, [opportunities, section, statusFilter, categoryFilter, freeOnly, search, sortBy, savedIds]);

  const renderOpportunityCards = (list: EnrichedOpportunity[], emptyText: string) => {
    if (loading) return <p className="muted">Loading opportunities...</p>;
    if (list.length === 0) {
      return (
        <div className="empty-state">
          <div className="empty-icon">⌕</div>
          <h3>No matching opportunities</h3>
          <p>{emptyText}</p>
        </div>
      );
    }

    return (
      <div className="opp-grid">
        {list.map((opp) => {
          const isSaved = savedIds.includes(opp.id);
          return (
            <article
              key={opp.id}
              className="opp-card"
              onClick={() => setSelectedId(opp.id)}
            >
              <div className="opp-card-top">
                <div className="badge-row">
                  <span className={`badge badge-${opp.verification_status}`}>
                    {opp.verification_status.toUpperCase()}
                  </span>
                  <span className="badge badge-neutral">
                    {opp.category.replace(/_/g, " ")}
                  </span>
                </div>
                <div className="score-pill" title={opp.score.explanation}>
                  {opp.score.total}<span>/100</span>
                </div>
              </div>

              <h3 className="opp-title">{opp.title}</h3>
              {opp.description && (
                <p className="opp-desc">
                  {opp.description.length > 150
                    ? `${opp.description.slice(0, 150)}...`
                    : opp.description}
                </p>
              )}

              <div className="opp-meta">
                <span>PH: <strong>{opp.philippines_eligibility}</strong></span>
                <span>Remote: <strong>{opp.remote_status.replace(/_/g, " ")}</strong></span>
                <span>
                  Entry:{" "}
                  <strong>
                    {opp.entry_cost_amount === null
                      ? "Unknown"
                      : opp.entry_cost_amount === 0
                        ? "₱0"
                        : `${opp.entry_cost_currency} ${opp.entry_cost_amount}`}
                  </strong>
                </span>
                {opp.prize_pool_amount !== null && (
                  <span>
                    Prize: <strong>{opp.prize_currency ?? ""} {opp.prize_pool_amount.toLocaleString()}</strong>
                  </span>
                )}
              </div>

              {opp.score.matchedSkills.length > 0 && (
                <div className="skill-tags">
                  {opp.score.matchedSkills.map((s) => (
                    <span className="skill-tag" key={s}>{s}</span>
                  ))}
                </div>
              )}

              {opp.exclusion_reason && (
                <p className="exclusion-note">Excluded: {opp.exclusion_reason}</p>
              )}

              <div className="opp-footer">
                <small className="muted">{formatDeadline(opp.registration_deadline)}</small>
                <div className="opp-footer-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className={`icon-btn ${isSaved ? "saved" : ""}`}
                    onClick={() => toggleSave(opp.id)}
                    title={isSaved ? "Remove from Saved" : "Save opportunity"}
                  >
                    {isSaved ? "★" : "☆"}
                  </button>
                  <button
                    type="button"
                    className="btn-link"
                    onClick={() => setSelectedId(opp.id)}
                  >
                    Review & Verify →
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    );
  };

  return (
    <main className="shell">
      <header className="topbar">
        <a
          className="brand"
          href="#overview"
          onClick={(e) => {
            e.preventDefault();
            setSection("overview");
          }}
        >
          <span className="brand-mark">OI</span>
          <span>Opportunity Intelligence</span>
        </a>
        <div className="topbar-actions">
          <span className={`status-pill ${health?.schemaReady ? "pill-ok" : ""}`}>
            {health?.schemaReady ? "● D1 Connected" : "○ Checking DB"}
          </span>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setShowAddOpp(true)}
          >
            + Add Opportunity
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={runningDiscovery}
            onClick={handleRunDiscovery}
          >
            {runningDiscovery ? "Discovering..." : "Run Discovery"}
          </button>
        </div>
      </header>

      <nav className="nav-tabs" aria-label="Dashboard sections">
        {NAV_ITEMS.map((item) => {
          let count: number | null = null;
          if (item.id === "confirmed" && stats) count = stats.confirmed;
          if (item.id === "conditional" && stats) count = stats.conditional + stats.unverified;
          if (item.id === "excluded" && stats) count = stats.excluded + stats.expired;
          if (item.id === "saved") count = savedIds.length;
          if (item.id === "sources" && stats) count = stats.active_sources;

          return (
            <button
              key={item.id}
              type="button"
              className={`nav-tab ${section === item.id ? "active" : ""}`}
              onClick={() => setSection(item.id)}
            >
              {item.label}
              {count !== null && <span className="tab-count">{count}</span>}
            </button>
          );
        })}
      </nav>

      {error && <div className="alert alert-error">{error}</div>}

      {lastRun && (
        <div className="alert alert-ok">
          <strong>Discovery run completed:</strong> checked {lastRun.sourcesChecked} sources,
          fetched {lastRun.totalFetched} items ({lastRun.totalCreated} new, {lastRun.totalUpdated} updated,{" "}
          {lastRun.totalExcluded} excluded, {lastRun.expiredFlagged} expired).
          <button type="button" className="btn-link" onClick={() => setLastRun(null)}>
            Dismiss
          </button>
        </div>
      )}

      {section === "overview" && (
        <>
          <section className="hero compact-hero">
            <p className="eyebrow">REMOTE OPPORTUNITY RADAR — PHILIPPINES</p>
            <h1>
              Find legitimate opportunities. <span>Make every entry count.</span>
            </h1>
            <div className="guardrails">
              <span>✓ Philippines eligible</span>
              <span>✓ Fully remote</span>
              <span>✓ ₱0 entry budget</span>
              <span>✓ No wagering</span>
              <span>✓ Manual approval only</span>
            </div>
          </section>

          <section className="stats" aria-label="Opportunity statistics">
            <article className="stat-card" onClick={() => setSection("confirmed")}>
              <p>Confirmed opportunities</p>
              <strong>{stats?.confirmed ?? 0}</strong>
              <span>Official rules & PH eligibility verified</span>
            </article>
            <article className="stat-card" onClick={() => setSection("conditional")}>
              <p>Awaiting verification</p>
              <strong>{(stats?.conditional ?? 0) + (stats?.unverified ?? 0)}</strong>
              <span>Conditional ({stats?.conditional ?? 0}) · Unverified ({stats?.unverified ?? 0})</span>
            </article>
            <article className="stat-card" onClick={() => setSection("explorer")}>
              <p>Free to enter</p>
              <strong>{stats?.free_to_enter ?? 0}</strong>
              <span>₱0 entry cost · no wagering</span>
            </article>
            <article className="stat-card" onClick={() => setSection("deadlines")}>
              <p>Closing within 7 days</p>
              <strong>{stats?.closing_soon ?? 0}</strong>
              <span>Active sources: {stats?.active_sources ?? 0}</span>
            </article>
          </section>

          <section className="workspace">
            <div className="section-heading">
              <div>
                <p className="eyebrow">TOP RANKED BY SKILL & EVIDENCE SCORE</p>
                <h2>Priority opportunities</h2>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setSection("explorer")}>
                Open full explorer →
              </button>
            </div>
            {renderOpportunityCards(
              opportunities
                .filter((o) => o.verification_status !== "excluded" && o.verification_status !== "expired")
                .slice(0, 6),
              "Click 'Run Discovery' above or add an opportunity manually to begin."
            )}
          </section>
        </>
      )}

      {(section === "explorer" ||
        section === "confirmed" ||
        section === "conditional" ||
        section === "excluded" ||
        section === "deadlines" ||
        section === "saved") && (
        <section className="workspace">
          <div className="section-heading">
            <div>
              <p className="eyebrow">{section.toUpperCase()}</p>
              <h2>
                {section === "explorer" && "Opportunity explorer"}
                {section === "confirmed" && "Confirmed opportunities"}
                {section === "conditional" && "Conditional & unverified queue"}
                {section === "excluded" && "Excluded & expired opportunities"}
                {section === "deadlines" && "Upcoming deadlines"}
                {section === "saved" && "Saved shortlist"}
              </h2>
            </div>
            <span className="status-pill">{filteredOpportunities.length} shown</span>
          </div>

          {section === "explorer" && (
            <div className="filter-bar">
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search titles, descriptions, or skills (AI, AWS, TypeScript...)"
              />
              <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
                <option value="">All categories</option>
                {OPPORTUNITY_CATEGORIES.map((c) => (
                  <option key={c} value={c}>{c.replace(/_/g, " ")}</option>
                ))}
              </select>
              <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                <option value="">All statuses</option>
                <option value="confirmed">Confirmed</option>
                <option value="conditional">Conditional</option>
                <option value="unverified">Unverified</option>
                <option value="excluded">Excluded</option>
                <option value="expired">Expired</option>
              </select>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as "score" | "deadline")}
              >
                <option value="score">Sort: Highest score</option>
                <option value="deadline">Sort: Soonest deadline</option>
              </select>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={freeOnly}
                  onChange={(e) => setFreeOnly(e.target.checked)}
                />
                Free only
              </label>
            </div>
          )}

          {renderOpportunityCards(
            filteredOpportunities,
            section === "confirmed"
              ? "No opportunities have passed every confirmation gate yet. Review items in Conditional and attach official rules evidence to promote them."
              : section === "saved"
                ? "Click the star (☆) on any opportunity to shortlist it for manual entry."
                : "No opportunities match this view."
          )}
        </section>
      )}

      {section === "organisers" && (
        <section className="workspace">
          <div className="section-heading">
            <div>
              <p className="eyebrow">LEGITIMACY TRACKING</p>
              <h2>Organisers ({organisers.length})</h2>
            </div>
          </div>
          {organisers.length === 0 ? (
            <div className="empty-state">
              <h3>No organisers tracked yet</h3>
              <p>Organisers are created automatically during discovery or when adding opportunities.</p>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Website</th>
                    <th>Legitimacy</th>
                    <th>Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {organisers.map((org) => (
                    <tr key={org.id}>
                      <td><strong>{org.name}</strong></td>
                      <td>
                        {org.website_url ? (
                          <a href={org.website_url} target="_blank" rel="noreferrer">
                            {org.website_url}
                          </a>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        <select
                          value={org.legitimacy_status}
                          onChange={async (e) => {
                            await api.updateOrganiser(org.id, {
                              legitimacy_status: e.target.value as LegitimacyStatus
                            });
                            await refreshAll();
                          }}
                        >
                          {LEGITIMACY_STATUSES.map((st) => (
                            <option key={st} value={st}>{st}</option>
                          ))}
                        </select>
                      </td>
                      <td className="muted">{org.notes ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {section === "sources" && (
        <section className="workspace">
          <div className="section-heading">
            <div>
              <p className="eyebrow">AUTOMATED DISCOVERY FEEDS</p>
              <h2>Discovery sources ({sources.length})</h2>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={runningDiscovery}
              onClick={handleRunDiscovery}
            >
              {runningDiscovery ? "Running..." : "Run Discovery Now"}
            </button>
          </div>

          <form className="panel form-grid" onSubmit={handleAddSource}>
            <label>
              Source Name
              <input
                required
                value={srcName}
                onChange={(e) => setSrcName(e.target.value)}
                placeholder="e.g. Kaggle Competitions RSS"
              />
            </label>
            <label>
              Type
              <select value={srcType} onChange={(e) => setSrcType(e.target.value)}>
                <option value="rss">RSS / Atom Feed</option>
                <option value="github_api">GitHub Search API</option>
                <option value="devpost_api">Devpost JSON API</option>
              </select>
            </label>
            <label className="span-2">
              Source URL
              <input
                required
                value={srcUrl}
                onChange={(e) => setSrcUrl(e.target.value)}
                placeholder="https://..."
              />
            </label>
            <div className="span-2">
              <button type="submit" className="btn btn-secondary">+ Add Discovery Source</button>
            </div>
          </form>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Type</th>
                  <th>Last Status</th>
                  <th>Enabled</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {sources.map((src) => (
                  <tr key={src.id}>
                    <td>
                      <strong>{src.name}</strong>
                      <div className="micro-note">{src.source_url}</div>
                    </td>
                    <td><span className="badge badge-neutral">{src.source_type}</span></td>
                    <td>
                      <span className={src.last_status?.startsWith("error") ? "text-warn" : "muted"}>
                        {src.last_status ?? "Never checked"}
                      </span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={async () => {
                          await api.updateSource(src.id, { enabled: src.enabled === 1 ? 0 : 1 });
                          await refreshAll();
                        }}
                      >
                        {src.enabled === 1 ? "Enabled" : "Paused"}
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="link-danger"
                        onClick={async () => {
                          await api.deleteSource(src.id);
                          await refreshAll();
                        }}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {section === "history" && (
        <section className="workspace">
          <div className="section-heading">
            <div>
              <p className="eyebrow">AUDIT TRAIL</p>
              <h2>Monitoring history ({history.length})</h2>
            </div>
          </div>
          {history.length === 0 ? (
            <div className="empty-state">
              <h3>No monitoring events yet</h3>
              <p>Status changes from discovery runs and manual verification appear here.</p>
            </div>
          ) : (
            <ul className="panel history-list">
              {history.map((h) => (
                <li key={h.id}>
                  <div>
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() => setSelectedId(h.opportunity_id)}
                    >
                      {h.opportunity_title}
                    </button>{" "}
                    —{" "}
                    <strong>
                      {h.previous_status ? `${h.previous_status} → ` : ""}
                      {h.new_status}
                    </strong>
                    {h.change_reason && <span className="muted"> ({h.change_reason})</span>}
                  </div>
                  <small className="muted">{new Date(h.changed_at).toLocaleString()}</small>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {section === "settings" && (
        <section className="workspace">
          <div className="section-heading">
            <div>
              <p className="eyebrow">GUARDRAILS & SYSTEM HEALTH</p>
              <h2>Platform settings</h2>
            </div>
          </div>

          <div className="panel">
            <div className="panel-head">
              <h3>Target Countries / Regions ({targetCountries.join(", ")})</h3>
              <span className="muted">
                {savingRegions ? "Saving..." : "Click to toggle one or more countries"}
              </span>
            </div>
            <p className="muted">
              Opportunities are verified and scored against your selected regions. Keep at least one region active.
            </p>
            <div className="region-chips">
              {supportedRegions.map((region) => {
                const active = targetCountries.includes(region.code);
                return (
                  <button
                    key={region.code}
                    type="button"
                    disabled={savingRegions}
                    className={`region-chip ${active ? "active" : ""}`}
                    onClick={() => void handleToggleCountry(region.code)}
                  >
                    {active ? "✓ " : ""}{region.name} ({region.code})
                  </button>
                );
              })}
            </div>
          </div>

          <div className="settings-grid">
            <div className="panel">
              <h3>Non-Negotiable Eligibility Constraints</h3>
              <ul className="settings-list">
                <li><strong>Target Regions:</strong> {targetCountries.join(", ")}</li>
                <li><strong>Currency & Budget:</strong> PHP (₱0 entry budget)</li>
                <li><strong>Participation:</strong> Fully remote / online at every stage</li>
                <li><strong>Hard Exclusions:</strong> Physical attendance, travel, deposits, wagering, subscriptions</li>
                <li><strong>Automation Boundary:</strong> Automated discovery & verification only — manual approval required for participation</li>
                <li><strong>Daily Cron Schedule:</strong> 01:00 UTC (09:00 PHT) via Cloudflare Cron Triggers</li>
              </ul>
            </div>
            <div className="panel">
              <h3>Cloudflare D1 & Worker Diagnostics</h3>
              <ul className="settings-list">
                <li><strong>Status:</strong> {health?.status ?? "unknown"}</li>
                <li><strong>Database Configured:</strong> {String(health?.databaseConfigured ?? false)}</li>
                <li><strong>Database Reachable:</strong> {String(health?.databaseReachable ?? false)}</li>
                <li><strong>Schema Ready:</strong> {String(health?.schemaReady ?? false)}</li>
                <li><strong>Total Opportunities:</strong> {stats?.total_opportunities ?? 0}</li>
                <li><strong>Total Evidence Records:</strong> {stats?.total_evidence ?? 0}</li>
              </ul>
            </div>
          </div>
        </section>
      )}

      {showAddOpp && (
        <div className="drawer-backdrop" onClick={() => setShowAddOpp(false)}>
          <aside className="drawer modal-compact" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-header">
              <div>
                <p className="eyebrow">MANUAL TRACKING</p>
                <h2>Add opportunity</h2>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setShowAddOpp(false)}>
                Close
              </button>
            </div>
            <form className="form-grid" onSubmit={handleAddOpportunity}>
              <label className="span-2">
                Title
                <input required value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
              </label>
              <label className="span-2">
                Official URL
                <input
                  required
                  value={newUrl}
                  onChange={(e) => setNewUrl(e.target.value)}
                  placeholder="https://..."
                />
              </label>
              <label className="span-2">
                Official Rules URL (optional)
                <input
                  value={newRulesUrl}
                  onChange={(e) => setNewRulesUrl(e.target.value)}
                  placeholder="https://..."
                />
              </label>
              <label>
                Category
                <select value={newCategory} onChange={(e) => setNewCategory(e.target.value)}>
                  {OPPORTUNITY_CATEGORIES.map((c) => (
                    <option key={c} value={c}>{c.replace(/_/g, " ")}</option>
                  ))}
                </select>
              </label>
              <label>
                Reward Type
                <select
                  value={newRewardType}
                  onChange={(e) => setNewRewardType(e.target.value as RewardType)}
                >
                  {REWARD_TYPES.map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
              </label>
              <label>
                Prize Pool Amount (optional)
                <input
                  type="number"
                  min="0"
                  value={newPrize}
                  onChange={(e) => setNewPrize(e.target.value)}
                  placeholder="e.g. 5000"
                />
              </label>
              <label>
                Prize Currency
                <input value={newCurrency} onChange={(e) => setNewCurrency(e.target.value)} />
              </label>
              <label className="span-2">
                Registration Deadline (optional)
                <input
                  type="date"
                  value={newDeadline}
                  onChange={(e) => setNewDeadline(e.target.value)}
                />
              </label>
              <label className="span-2">
                Description
                <textarea
                  rows={3}
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="Summary of rules, skills, and payout details..."
                />
              </label>
              <div className="span-2">
                <button type="submit" className="btn btn-primary">Create Opportunity</button>
              </div>
            </form>
          </aside>
        </div>
      )}

      {selectedId && (
        <OpportunityDrawer
          opportunityId={selectedId}
          isSaved={savedIds.includes(selectedId)}
          onToggleSave={toggleSave}
          onClose={() => setSelectedId(null)}
          onUpdated={() => void refreshAll()}
        />
      )}

      <footer>
        <span>Opportunity Intelligence</span>
        <span>Evidence first. ₱0 budget. No wagering. Remote Philippines participation only.</span>
      </footer>
    </main>
  );
}

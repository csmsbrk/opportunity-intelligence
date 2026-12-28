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
  type StatsSummary,
  type VerificationStatus
} from "./shared/types";
import { SUPPORTED_REGIONS, type RegionOption } from "./shared/regions";

type NavSection =
  | "overview"
  | "explore"
  | "deadlines"
  | "saved"
  | "settings"
  | "organisers"
  | "sources"
  | "history";

type ExploreStatusTab = "all" | "confirmed" | "review" | "excluded";

const SAVED_STORAGE_KEY = "oi_saved_opportunity_ids_v1";
const DEV_MODE_STORAGE_KEY = "oi_developer_mode_v1";

const PRIMARY_NAV: Array<{ id: NavSection; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "explore", label: "Explore" },
  { id: "deadlines", label: "Deadlines" },
  { id: "saved", label: "Saved" },
  { id: "settings", label: "Settings" }
];

const DEV_NAV: Array<{ id: NavSection; label: string }> = [
  { id: "organisers", label: "Organisers" },
  { id: "sources", label: "Sources" },
  { id: "history", label: "History" }
];

const STATUS_LABELS: Record<VerificationStatus, string> = {
  confirmed: "Confirmed",
  conditional: "Needs review",
  unverified: "Unverified",
  excluded: "Excluded",
  expired: "Expired"
};

function statusDotClass(status: VerificationStatus): string {
  if (status === "confirmed") return "ok";
  if (status === "conditional") return "warn";
  if (status === "excluded" || status === "expired") return "danger";
  return "";
}

function formatDeadline(iso: string | null): string {
  if (!iso) return "Open / unlisted";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const days = Math.ceil((ms - Date.now()) / (1000 * 60 * 60 * 24));
  const dateStr = new Date(ms).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric"
  });
  if (days < 0) return `${dateStr} · ended`;
  if (days === 0) return `${dateStr} · today`;
  return `${dateStr} · ${days}d left`;
}

function formatEntryCost(opp: EnrichedOpportunity): string {
  if (opp.entry_cost_amount === null) return "Unverified";
  if (opp.entry_cost_amount === 0) return "Free";
  return `${opp.entry_cost_currency} ${opp.entry_cost_amount}`;
}

function formatPrize(opp: EnrichedOpportunity): string {
  if (opp.prize_pool_amount === null) return "Not listed";
  const cur = opp.prize_currency ? `${opp.prize_currency} ` : "";
  return `${cur}${opp.prize_pool_amount.toLocaleString()}`;
}

export default function App() {
  const [section, setSection] = useState<NavSection>("overview");
  const [devMode, setDevMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem(DEV_MODE_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });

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

  // Explore filters
  const [exploreTab, setExploreTab] = useState<ExploreStatusTab>("all");
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [freeOnly, setFreeOnly] = useState(false);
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

  // Add Source form (Dev Mode)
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

  const toggleDevMode = () => {
    setDevMode((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(DEV_MODE_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // ignore storage errors
      }
      if (!next && (section === "organisers" || section === "sources" || section === "history")) {
        setSection("overview");
      }
      return next;
    });
  };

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
      setError(err instanceof Error ? err.message : "Scan failed");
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

    if (section === "saved") {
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
    } else if (section === "explore") {
      if (exploreTab === "confirmed") {
        list = list.filter((o) => o.verification_status === "confirmed");
      } else if (exploreTab === "review") {
        list = list.filter(
          (o) => o.verification_status === "conditional" || o.verification_status === "unverified"
        );
      } else if (exploreTab === "excluded") {
        list = list.filter(
          (o) => o.verification_status === "excluded" || o.verification_status === "expired"
        );
      }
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
  }, [opportunities, section, exploreTab, categoryFilter, freeOnly, search, sortBy, savedIds]);

  const jumpToExplore = (tab: ExploreStatusTab, onlyFree = false) => {
    setExploreTab(tab);
    setFreeOnly(onlyFree);
    setSection("explore");
  };

  const renderOpportunityCards = (list: EnrichedOpportunity[], emptyText: string) => {
    if (loading) return <p className="muted">Loading opportunities...</p>;
    if (list.length === 0) {
      return (
        <div className="empty-state">
          <h3>Nothing here yet</h3>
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
                <div className="opp-status-line">
                  <span className={`status-dot ${statusDotClass(opp.verification_status)}`} />
                  <span>{STATUS_LABELS[opp.verification_status]}</span>
                  <span className="opp-category">· {opp.category.replace(/_/g, " ")}</span>
                </div>
                <span className="opp-score" title={devMode ? opp.score.explanation : undefined}>
                  {opp.score.total}
                </span>
              </div>

              <h3 className="opp-title">{opp.title}</h3>
              {opp.description && <p className="opp-desc">{opp.description}</p>}

              <div className="opp-facts">
                <div className="fact-item">
                  <span className="fact-label">Prize</span>
                  <span className="fact-value">{formatPrize(opp)}</span>
                </div>
                <div className="fact-item">
                  <span className="fact-label">Entry</span>
                  <span className="fact-value">{formatEntryCost(opp)}</span>
                </div>
              </div>

              {devMode && (
                <div className="dev-meta-strip">
                  <span>PH: <strong>{opp.philippines_eligibility}</strong></span>
                  <span>Remote: <strong>{opp.remote_status}</strong></span>
                  <span>Evidence: <strong>{opp.evidence_count}</strong></span>
                </div>
              )}

              {opp.exclusion_reason && (
                <p className="exclusion-note">
                  {devMode ? `Excluded: ${opp.exclusion_reason}` : opp.exclusion_reason}
                </p>
              )}

              <div className="opp-footer">
                <small className="muted tabular">{formatDeadline(opp.registration_deadline)}</small>
                <div className="opp-footer-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className={`icon-btn ${isSaved ? "saved" : ""}`}
                    onClick={() => toggleSave(opp.id)}
                    title={isSaved ? "Remove from Saved" : "Save opportunity"}
                    aria-label={isSaved ? "Remove from Saved" : "Save opportunity"}
                  >
                    {isSaved ? "★" : "☆"}
                  </button>
                  <button
                    type="button"
                    className="btn-link"
                    onClick={() => setSelectedId(opp.id)}
                  >
                    {devMode ? "Inspect →" : "Details →"}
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
          {devMode && (
            <span className="status-pill">
              <span className={`status-dot ${health?.schemaReady ? "ok" : ""}`} />
              {health?.schemaReady ? "D1 Connected" : "Checking DB"}
            </span>
          )}

          <button
            type="button"
            className={`dev-toggle ${devMode ? "active" : ""}`}
            onClick={toggleDevMode}
            role="switch"
            aria-checked={devMode}
            title="Show technical diagnostics, sources, and verification internals"
          >
            <span>Dev Mode</span>
            <span className="toggle-track">
              <span className="toggle-thumb" />
            </span>
          </button>

          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setShowAddOpp(true)}
          >
            + Add
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={runningDiscovery}
            onClick={handleRunDiscovery}
          >
            {runningDiscovery ? "Scanning..." : devMode ? "Run Discovery" : "Scan"}
          </button>
        </div>
      </header>

      <nav className="nav-bar" aria-label="Dashboard sections">
        {PRIMARY_NAV.map((item) => {
          let count: number | null = null;
          if (item.id === "saved" && savedIds.length > 0) count = savedIds.length;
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

        {devMode && (
          <>
            <span className="nav-divider" aria-hidden="true" />
            <span className="nav-dev-tag">Dev</span>
            {DEV_NAV.map((item) => {
              let count: number | null = null;
              if (item.id === "sources" && stats) count = stats.active_sources;
              if (item.id === "organisers") count = organisers.length;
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
          </>
        )}
      </nav>

      {error && <div className="alert alert-error">{error}</div>}

      {lastRun && (
        <div className="alert alert-ok">
          {devMode ? (
            <span>
              <strong>Discovery complete:</strong> {lastRun.sourcesChecked} sources ·{" "}
              {lastRun.totalFetched} fetched ({lastRun.totalCreated} new, {lastRun.totalUpdated}{" "}
              updated, {lastRun.totalExcluded} excluded, {lastRun.expiredFlagged} expired).
            </span>
          ) : (
            <span>
              {lastRun.totalCreated > 0
                ? `Scan complete — ${lastRun.totalCreated} new opportunities found.`
                : "Scan complete — everything is up to date."}
            </span>
          )}
          <button type="button" className="btn-link" onClick={() => setLastRun(null)}>
            Dismiss
          </button>
        </div>
      )}

      {section === "overview" && (
        <>
          <section className="hero">
            <h1>Curated opportunities.</h1>
            <p className="hero-sub">
              Free, fully remote competitions verified for{" "}
              <strong style={{ color: "var(--text)", fontWeight: 500 }}>
                {targetCountries.join(", ")}
              </strong>
              . Manual participation only.
            </p>
          </section>

          <section className="metric-strip" aria-label="Opportunity summary">
            <button
              type="button"
              className="metric-cell"
              onClick={() => jumpToExplore("confirmed")}
            >
              <span className="metric-label">Confirmed</span>
              <span className="metric-value">{stats?.confirmed ?? 0}</span>
              <span className="metric-hint">Verified eligible & remote</span>
            </button>
            <button
              type="button"
              className="metric-cell"
              onClick={() => jumpToExplore("review")}
            >
              <span className="metric-label">Needs review</span>
              <span className="metric-value">
                {(stats?.conditional ?? 0) + (stats?.unverified ?? 0)}
              </span>
              <span className="metric-hint">Awaiting rules confirmation</span>
            </button>
            <button
              type="button"
              className="metric-cell"
              onClick={() => jumpToExplore("all", true)}
            >
              <span className="metric-label">Verified free</span>
              <span className="metric-value">{stats?.free_to_enter ?? 0}</span>
              <span className="metric-hint">₱0 entry · no wagering</span>
            </button>
            <button
              type="button"
              className="metric-cell"
              onClick={() => setSection("deadlines")}
            >
              <span className="metric-label">Closing soon</span>
              <span className="metric-value">{stats?.closing_soon ?? 0}</span>
              <span className="metric-hint">Within the next 7 days</span>
            </button>
          </section>

          <section className="workspace">
            <div className="section-heading">
              <div>
                <h2>Priority opportunities</h2>
                <p className="section-sub">Ranked by skill alignment, prize quality, and verification.</p>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => jumpToExplore("all")}
              >
                View all →
              </button>
            </div>
            {renderOpportunityCards(
              opportunities
                .filter((o) => o.verification_status !== "excluded" && o.verification_status !== "expired")
                .slice(0, 6),
              "Click Scan above or add an opportunity manually to begin."
            )}
          </section>
        </>
      )}

      {(section === "explore" || section === "deadlines" || section === "saved") && (
        <section className="workspace">
          <div className="section-heading">
            <div>
              <h2>
                {section === "explore" && "Explore"}
                {section === "deadlines" && "Upcoming deadlines"}
                {section === "saved" && "Saved shortlist"}
              </h2>
              <p className="section-sub tabular">
                {filteredOpportunities.length}{" "}
                {filteredOpportunities.length === 1 ? "opportunity" : "opportunities"}
              </p>
            </div>
          </div>

          {section === "explore" && (
            <div className="controls-stack">
              <div className="segmented" role="tablist" aria-label="Verification status filter">
                <button
                  type="button"
                  className={`segmented-btn ${exploreTab === "all" ? "active" : ""}`}
                  onClick={() => setExploreTab("all")}
                >
                  All
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${exploreTab === "confirmed" ? "active" : ""}`}
                  onClick={() => setExploreTab("confirmed")}
                >
                  Confirmed {stats ? <span className="tab-count">{stats.confirmed}</span> : null}
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${exploreTab === "review" ? "active" : ""}`}
                  onClick={() => setExploreTab("review")}
                >
                  Needs review{" "}
                  {stats ? (
                    <span className="tab-count">{stats.conditional + stats.unverified}</span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${exploreTab === "excluded" ? "active" : ""}`}
                  onClick={() => setExploreTab("excluded")}
                >
                  Excluded{" "}
                  {stats ? (
                    <span className="tab-count">{stats.excluded + stats.expired}</span>
                  ) : null}
                </button>
              </div>

              <div className="filter-bar">
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search competitions or skills..."
                />
                <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
                  <option value="">All categories</option>
                  {OPPORTUNITY_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c.replace(/_/g, " ")}
                    </option>
                  ))}
                </select>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as "score" | "deadline")}
                >
                  <option value="score">Highest score</option>
                  <option value="deadline">Soonest deadline</option>
                </select>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={freeOnly}
                    onChange={(e) => setFreeOnly(e.target.checked)}
                  />
                  Verified free
                </label>
              </div>
            </div>
          )}

          {renderOpportunityCards(
            filteredOpportunities,
            section === "saved"
              ? "Click the star on any opportunity to keep a personal shortlist."
              : exploreTab === "confirmed"
                ? "No opportunities have passed every verification gate yet."
                : "No opportunities match your current filters."
          )}
        </section>
      )}

      {devMode && section === "organisers" && (
        <section className="workspace">
          <div className="section-heading">
            <div>
              <h2>Organisers</h2>
              <p className="section-sub">Legitimacy tracking and manual overrides ({organisers.length})</p>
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
                          <a href={org.website_url} target="_blank" rel="noreferrer" className="muted">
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

      {devMode && section === "sources" && (
        <section className="workspace">
          <div className="section-heading">
            <div>
              <h2>Discovery sources</h2>
              <p className="section-sub">Automated RSS, GitHub API, and Devpost feeds ({sources.length})</p>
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
              <button type="submit" className="btn btn-secondary">+ Add Source</button>
            </div>
          </form>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Type</th>
                  <th>Last Status</th>
                  <th>State</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {sources.map((src) => (
                  <tr key={src.id}>
                    <td>
                      <strong>{src.name}</strong>
                      <div className="micro-note mono">{src.source_url}</div>
                    </td>
                    <td><span className="badge mono">{src.source_type}</span></td>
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

      {devMode && section === "history" && (
        <section className="workspace">
          <div className="section-heading">
            <div>
              <h2>Monitoring history</h2>
              <p className="section-sub">Audit log of automated and manual status changes ({history.length})</p>
            </div>
          </div>
          {history.length === 0 ? (
            <div className="empty-state">
              <h3>No events yet</h3>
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
                    <span className="muted">—</span>{" "}
                    <strong>
                      {h.previous_status ? `${h.previous_status} → ` : ""}
                      {h.new_status}
                    </strong>
                    {h.change_reason && <span className="muted"> ({h.change_reason})</span>}
                  </div>
                  <small className="micro-note mono">{new Date(h.changed_at).toLocaleString()}</small>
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
              <h2>Settings</h2>
              <p className="section-sub">Eligibility regions and workspace preferences.</p>
            </div>
          </div>

          <div className="settings-stack">
            <div className="panel">
              <div className="panel-head">
                <h3>Target regions</h3>
                <span className="muted">
                  {savingRegions ? "Saving..." : targetCountries.join(", ")}
                </span>
              </div>
              <p className="muted" style={{ margin: 0 }}>
                Opportunities are verified and ranked against your selected countries.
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
                      {region.name} ({region.code})
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="panel">
              <div className="settings-row">
                <div>
                  <h3>Developer Mode</h3>
                  <p className="micro-note">
                    Show Cloudflare D1 diagnostics, discovery sources, organisers, audit history, and manual verification controls.
                  </p>
                </div>
                <button
                  type="button"
                  className={`switch-btn ${devMode ? "active" : ""}`}
                  onClick={toggleDevMode}
                  role="switch"
                  aria-checked={devMode}
                  aria-label="Toggle Developer Mode"
                >
                  <span className="toggle-track">
                    <span className="toggle-thumb" />
                  </span>
                </button>
              </div>
            </div>

            <div className="panel">
              <h3 style={{ marginBottom: 12 }}>Eligibility guardrails</h3>
              <ul className="settings-list">
                <li><span>Target regions</span><strong>{targetCountries.join(", ")}</strong></li>
                <li><span>Entry budget</span><strong>₱0 (free entry only)</strong></li>
                <li><span>Participation</span><strong>Fully remote at every stage</strong></li>
                <li><span>Exclusions</span><strong>Physical travel, deposits, wagering</strong></li>
                <li><span>Participation mode</span><strong>Manual approval only</strong></li>
              </ul>
            </div>

            {devMode && (
              <div className="panel">
                <h3 style={{ marginBottom: 12 }}>System & D1 diagnostics</h3>
                <ul className="settings-list mono">
                  <li><span>Worker status</span><strong>{health?.status ?? "unknown"}</strong></li>
                  <li><span>Database configured</span><strong>{String(health?.databaseConfigured ?? false)}</strong></li>
                  <li><span>Database reachable</span><strong>{String(health?.databaseReachable ?? false)}</strong></li>
                  <li><span>Schema ready</span><strong>{String(health?.schemaReady ?? false)}</strong></li>
                  <li><span>Opportunities stored</span><strong>{stats?.total_opportunities ?? 0}</strong></li>
                  <li><span>Evidence records</span><strong>{stats?.total_evidence ?? 0}</strong></li>
                  <li><span>Daily cron</span><strong>01:00 UTC (09:00 PHT)</strong></li>
                </ul>
              </div>
            )}
          </div>
        </section>
      )}

      {showAddOpp && (
        <div className="drawer-backdrop" onClick={() => setShowAddOpp(false)}>
          <aside className="drawer modal-compact" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-header">
              <div>
                <h2>Add opportunity</h2>
                <p className="section-sub">Track an opportunity manually for verification.</p>
              </div>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setShowAddOpp(false)}
                aria-label="Close"
              >
                ✕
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
          devMode={devMode}
          onToggleSave={toggleSave}
          onClose={() => setSelectedId(null)}
          onUpdated={() => void refreshAll()}
        />
      )}

      <footer>
        <span>Opportunity Intelligence</span>
        <nav className="footer-socials" aria-label="Social links">
          <a href="https://x.com/csmsbrk" target="_blank" rel="noreferrer">
            X
          </a>
          <a href="https://www.youtube.com/@csmsbrk" target="_blank" rel="noreferrer">
            YouTube
          </a>
          <a href="https://github.com/csmsbrk" target="_blank" rel="noreferrer">
            GitHub
          </a>
        </nav>
        <span>Free · Remote · Manual approval only</span>
      </footer>
    </main>
  );
}

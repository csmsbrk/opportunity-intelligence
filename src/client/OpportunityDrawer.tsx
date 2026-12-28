import { useEffect, useState } from "react";
import {
  EVIDENCE_CONFIDENCE_VALUES,
  PHILIPPINES_ELIGIBILITY_VALUES,
  REMOTE_STATUS_VALUES,
  VERIFICATION_STATUSES,
  type Evidence,
  type EvidenceConfidence,
  type Opportunity,
  type OpportunityHistory,
  type Organiser,
  type PhilippinesEligibility,
  type RemoteStatus,
  type ScoreBreakdown,
  type VerificationStatus
} from "../shared/types";
import { api } from "./api";

interface Props {
  opportunityId: string;
  isSaved: boolean;
  onToggleSave: (id: string) => void;
  onClose: () => void;
  onUpdated: () => void;
}

export default function OpportunityDrawer({
  opportunityId,
  isSaved,
  onToggleSave,
  onClose,
  onUpdated
}: Props) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [item, setItem] = useState<Opportunity | null>(null);
  const [organiser, setOrganiser] = useState<Organiser | null>(null);
  const [evidence, setEvidence] = useState<Evidence[]>([]);
  const [history, setHistory] = useState<OpportunityHistory[]>([]);
  const [score, setScore] = useState<ScoreBreakdown | null>(null);

  // Editable verification fields
  const [entryCostInput, setEntryCostInput] = useState("");
  const [wageringState, setWageringState] = useState<"unknown" | "0" | "1">("unknown");
  const [phEligibility, setPhEligibility] = useState<PhilippinesEligibility>("unknown");
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus>("unknown");
  const [allStagesRemote, setAllStagesRemote] = useState(false);
  const [remotePayout, setRemotePayout] = useState(false);
  const [status, setStatus] = useState<VerificationStatus>("unverified");
  const [rulesUrl, setRulesUrl] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("");
  const [exclusionReason, setExclusionReason] = useState("");
  const [changeReason, setChangeReason] = useState("");

  // Add evidence form
  const [evUrl, setEvUrl] = useState("");
  const evType = "official_rules";
  const [evClaim, setEvClaim] = useState("");
  const [evText, setEvText] = useState("");
  const [evConfidence, setEvConfidence] = useState<EvidenceConfidence>("high");

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getOpportunityDetail(opportunityId);
      setItem(data.item);
      setOrganiser(data.organiser);
      setEvidence(data.evidence);
      setHistory(data.history);
      setScore(data.score);

      setEntryCostInput(
        data.item.entry_cost_amount === null ? "" : String(data.item.entry_cost_amount)
      );
      setWageringState(
        data.item.additional_wagering_required === null
          ? "unknown"
          : data.item.additional_wagering_required === 1
            ? "1"
            : "0"
      );
      setPhEligibility(data.item.philippines_eligibility);
      setRemoteStatus(data.item.remote_status);
      setAllStagesRemote(data.item.all_stages_remote_verified === 1);
      setRemotePayout(data.item.remote_payout_verified === 1);
      setStatus(data.item.verification_status);
      setRulesUrl(data.item.rules_url ?? "");
      setPaymentMethod(data.item.payment_method ?? "");
      setExclusionReason(data.item.exclusion_reason ?? "");
      setEvUrl(data.item.rules_url ?? data.item.official_url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load opportunity");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [opportunityId]);

  const handleSaveVerification = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const parsedEntryCost =
        entryCostInput.trim() === "" ? null : Number(entryCostInput.trim());
      await api.updateOpportunity(opportunityId, {
        entry_cost_amount: parsedEntryCost,
        additional_wagering_required:
          wageringState === "unknown" ? null : wageringState === "1" ? 1 : 0,
        philippines_eligibility: phEligibility,
        remote_status: remoteStatus,
        all_stages_remote_verified: allStagesRemote ? 1 : 0,
        remote_payout_verified: remotePayout ? 1 : 0,
        verification_status: status,
        rules_url: rulesUrl.trim() || null,
        payment_method: paymentMethod.trim() || null,
        exclusion_reason: exclusionReason.trim() || null,
        change_reason: changeReason.trim() || "Manual verification review"
      });
      setChangeReason("");
      setMessage("Verification updated.");
      await load();
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update failed");
    } finally {
      setSaving(false);
    }
  };

  const handleAutoVerify = async () => {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      await api.verifyOpportunity(opportunityId);
      setMessage("Automated verification & scoring re-evaluated.");
      await load();
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Auto-verify failed");
    } finally {
      setSaving(false);
    }
  };

  const handleAddEvidence = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!evUrl.trim() || !evClaim.trim()) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      await api.addEvidence(opportunityId, {
        source_url: evUrl.trim(),
        source_type: evType,
        claim: evClaim.trim(),
        evidence_text: evText.trim() || null,
        confidence: evConfidence
      });
      setEvClaim("");
      setEvText("");
      setMessage("Evidence recorded.");
      await load();
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add evidence");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteEvidence = async (id: string) => {
    setSaving(true);
    setError(null);
    try {
      await api.deleteEvidence(id);
      await load();
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete evidence");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={onClose} role="dialog" aria-modal="true">
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-header">
          <div>
            <p className="eyebrow">OPPORTUNITY DETAIL & VERIFICATION</p>
            <h2>{item?.title ?? "Loading..."}</h2>
          </div>
          <div className="drawer-actions">
            <button
              type="button"
              className={`btn btn-secondary ${isSaved ? "btn-saved" : ""}`}
              onClick={() => onToggleSave(opportunityId)}
            >
              {isSaved ? "★ Saved" : "☆ Save"}
            </button>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        {error && <div className="alert alert-error">{error}</div>}
        {message && <div className="alert alert-ok">{message}</div>}

        {loading || !item || !score ? (
          <p className="muted">Loading opportunity details...</p>
        ) : (
          <div className="drawer-body">
            <div className="badge-row">
              <span className={`badge badge-${item.verification_status}`}>
                {item.verification_status.toUpperCase()}
              </span>
              <span className="badge badge-neutral">{item.category.replace(/_/g, " ")}</span>
              <span className="badge badge-neutral">
                Entry:{" "}
                {item.entry_cost_amount === null
                  ? "Unknown"
                  : item.entry_cost_amount === 0
                    ? "FREE (₱0)"
                    : `${item.entry_cost_currency} ${item.entry_cost_amount}`}
              </span>
              {item.prize_pool_amount !== null && (
                <span className="badge badge-accent">
                  Prize: {item.prize_currency ?? ""} {item.prize_pool_amount.toLocaleString()} ({item.reward_type})
                </span>
              )}
            </div>

            {item.description && <p className="detail-desc">{item.description}</p>}

            <div className="link-row">
              <a className="btn btn-primary" href={item.official_url} target="_blank" rel="noreferrer">
                Open Official Page ↗
              </a>
              {item.rules_url && (
                <a className="btn btn-secondary" href={item.rules_url} target="_blank" rel="noreferrer">
                  Official Rules ↗
                </a>
              )}
              {organiser && (
                <span className="muted">
                  Organiser: <strong>{organiser.name}</strong> ({organiser.legitimacy_status})
                </span>
              )}
            </div>
            <p className="micro-note">
              Manual participation only — Opportunity Intelligence never registers, submits, or accepts legal terms on your behalf.
            </p>

            {/* Score breakdown */}
            <section className="panel">
              <div className="panel-head">
                <h3>Score Breakdown</h3>
                <strong className="score-big">{score.total} / 100</strong>
              </div>
              <p className="muted">{score.explanation}</p>
              <div className="score-grid">
                <div><span>Verification</span><strong>{score.verificationScore}/25</strong></div>
                <div><span>Prize Quality</span><strong>{score.prizeScore}/25</strong></div>
                <div><span>Skill Match</span><strong>{score.skillScore}/25</strong></div>
                <div><span>Practicality</span><strong>{score.practicalityScore}/15</strong></div>
                <div><span>Organiser</span><strong>{score.organiserScore}/10</strong></div>
              </div>
              {score.matchedSkills.length > 0 && (
                <div className="skill-tags">
                  {score.matchedSkills.map((s) => (
                    <span className="skill-tag" key={s}>{s}</span>
                  ))}
                </div>
              )}
              <p className="micro-note">
                Win probability: {score.estimatedWinProbability === null ? "Not estimated (insufficient competitor evidence — never fabricated)" : `${score.estimatedWinProbability}%`}
              </p>
              {score.missingRequirements.length > 0 && (
                <div className="missing-box">
                  <strong>Remaining checks before Confirmed:</strong>
                  <ul>
                    {score.missingRequirements.map((req) => (
                      <li key={req}>{req}</li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            {/* Verification editor */}
            <section className="panel">
              <div className="panel-head">
                <h3>Verification & Eligibility Review</h3>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={saving}
                  onClick={handleAutoVerify}
                >
                  Re-run Auto Verify
                </button>
              </div>
              <form className="form-grid" onSubmit={handleSaveVerification}>
                <label>
                  Entry Cost (blank = unknown, 0 = verified free)
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={entryCostInput}
                    onChange={(e) => setEntryCostInput(e.target.value)}
                    placeholder="Unknown"
                  />
                </label>
                <label>
                  Wagering / Deposit Required
                  <select
                    value={wageringState}
                    onChange={(e) => setWageringState(e.target.value as "unknown" | "0" | "1")}
                  >
                    <option value="unknown">unknown</option>
                    <option value="0">no (verified)</option>
                    <option value="1">yes (excluded)</option>
                  </select>
                </label>
                <label>
                  Philippines Eligibility
                  <select
                    value={phEligibility}
                    onChange={(e) => setPhEligibility(e.target.value as PhilippinesEligibility)}
                  >
                    {PHILIPPINES_ELIGIBILITY_VALUES.map((v) => (
                      <option key={v} value={v}>{v}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Remote Status
                  <select
                    value={remoteStatus}
                    onChange={(e) => setRemoteStatus(e.target.value as RemoteStatus)}
                  >
                    {REMOTE_STATUS_VALUES.map((v) => (
                      <option key={v} value={v}>{v}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Verification Status
                  <select
                    value={status}
                    onChange={(e) => setStatus(e.target.value as VerificationStatus)}
                  >
                    {VERIFICATION_STATUSES.map((v) => (
                      <option key={v} value={v}>{v}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Payment Method
                  <input
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value)}
                    placeholder="e.g. Wire transfer, PayPal, Wise"
                  />
                </label>
                <label className="span-2">
                  Official Rules URL
                  <input
                    value={rulesUrl}
                    onChange={(e) => setRulesUrl(e.target.value)}
                    placeholder="https://..."
                  />
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={allStagesRemote}
                    onChange={(e) => setAllStagesRemote(e.target.checked)}
                  />
                  All stages verified remote (no travel)
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={remotePayout}
                    onChange={(e) => setRemotePayout(e.target.checked)}
                  />
                  Remote payout / delivery to PH verified
                </label>
                {status === "excluded" && (
                  <label className="span-2">
                    Exclusion Reason
                    <input
                      value={exclusionReason}
                      onChange={(e) => setExclusionReason(e.target.value)}
                      placeholder="Why this opportunity was excluded"
                    />
                  </label>
                )}
                <label className="span-2">
                  Change Note (logged to history)
                  <input
                    value={changeReason}
                    onChange={(e) => setChangeReason(e.target.value)}
                    placeholder="e.g. Verified PH eligibility in Section 3 of official rules"
                  />
                </label>
                <div className="span-2">
                  <button type="submit" className="btn btn-primary" disabled={saving}>
                    {saving ? "Saving..." : "Save Verification"}
                  </button>
                </div>
              </form>
            </section>

            {/* Evidence */}
            <section className="panel">
              <h3>Evidence ({evidence.length})</h3>
              {evidence.length === 0 ? (
                <p className="muted">No evidence records yet.</p>
              ) : (
                <ul className="evidence-list">
                  {evidence.map((ev) => (
                    <li key={ev.id}>
                      <div className="ev-top">
                        <strong>{ev.claim}</strong>
                        <span className="badge badge-neutral">{ev.confidence}</span>
                      </div>
                      {ev.evidence_text && <p className="muted">{ev.evidence_text}</p>}
                      <div className="ev-meta">
                        <a href={ev.source_url} target="_blank" rel="noreferrer">{ev.source_url}</a>
                        <button
                          type="button"
                          className="link-danger"
                          onClick={() => void handleDeleteEvidence(ev.id)}
                        >
                          Remove
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              <form className="form-grid compact-form" onSubmit={handleAddEvidence}>
                <label className="span-2">
                  Add Evidence Claim
                  <input
                    required
                    value={evClaim}
                    onChange={(e) => setEvClaim(e.target.value)}
                    placeholder="e.g. Official rules state open worldwide with no entry fee"
                  />
                </label>
                <label>
                  Source URL
                  <input
                    required
                    value={evUrl}
                    onChange={(e) => setEvUrl(e.target.value)}
                    placeholder="https://..."
                  />
                </label>
                <label>
                  Confidence
                  <select
                    value={evConfidence}
                    onChange={(e) => setEvConfidence(e.target.value as EvidenceConfidence)}
                  >
                    {EVIDENCE_CONFIDENCE_VALUES.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </label>
                <label className="span-2">
                  Quote / Excerpt (optional)
                  <input
                    value={evText}
                    onChange={(e) => setEvText(e.target.value)}
                    placeholder="Relevant excerpt from rules..."
                  />
                </label>
                <div className="span-2">
                  <button type="submit" className="btn btn-secondary" disabled={saving}>
                    + Attach Evidence
                  </button>
                </div>
              </form>
            </section>

            {/* History */}
            <section className="panel">
              <h3>Monitoring History ({history.length})</h3>
              <ul className="history-list">
                {history.map((h) => (
                  <li key={h.id}>
                    <div>
                      <strong>
                        {h.previous_status ? `${h.previous_status} → ` : ""}
                        {h.new_status}
                      </strong>
                      {h.change_reason && <span> — {h.change_reason}</span>}
                    </div>
                    <small className="muted">{new Date(h.changed_at).toLocaleString()}</small>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        )}
      </aside>
    </div>
  );
}

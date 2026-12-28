import type {
  DiscoveryRunSummary,
  DiscoverySource,
  EnrichedOpportunity,
  Evidence,
  EvidenceConfidence,
  GlobalHistoryItem,
  HealthStatus,
  LegitimacyStatus,
  Opportunity,
  OpportunityHistory,
  Organiser,
  PhilippinesEligibility,
  RemoteStatus,
  RewardType,
  ScoreBreakdown,
  StatsSummary,
  UserPreferences,
  VerificationStatus
} from "../shared/types";
import type { RegionOption } from "../shared/regions";

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {})
    }
  });

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const isJson = contentType.includes("application/json");
  const isAccessRedirect =
    res.type === "opaqueredirect" ||
    (res.redirected &&
      (res.url.includes("/cdn-cgi/access/login") ||
        res.url.includes("cloudflareaccess.com") ||
        !isJson));

  if (isAccessRedirect) {
    throw new Error(
      "Your Cloudflare Access session has expired. Please reload the page to sign in again."
    );
  }

  if (res.status === 401 || (res.status === 403 && !isJson)) {
    throw new Error(
      "Authentication required. Please reload the page to sign in through Cloudflare Access."
    );
  }

  if (!isJson) {
    throw new Error(
      res.ok
        ? "Unexpected non-JSON response from API (possible expired Cloudflare Access session). Please reload the page."
        : `Unexpected response from API (HTTP ${res.status}).`
    );
  }

  const data = (await res.json().catch(() => null)) as
    | (T & { error?: string; details?: { violations?: string[] } })
    | null;

  if (data === null) {
    throw new Error(`Invalid JSON response from API (HTTP ${res.status}).`);
  }

  if (!res.ok) {
    const violations = data.details?.violations?.join("; ");
    throw new Error(violations ? `${data.error}: ${violations}` : data.error ?? `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getDiagnostics: () => requestJson<HealthStatus>("/api/diagnostics"),

  getStats: () => requestJson<{ stats: StatsSummary }>("/api/stats"),

  getOpportunities: (params?: {
    status?: string;
    category?: string;
    search?: string;
    free_only?: boolean;
    sort?: "score" | "deadline";
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.category) qs.set("category", params.category);
    if (params?.search) qs.set("search", params.search);
    if (params?.free_only) qs.set("free_only", "1");
    if (params?.sort === "score") qs.set("sort", "score");
    qs.set("limit", String(params?.limit ?? 100));
    return requestJson<{ items: EnrichedOpportunity[]; total: number }>(
      `/api/opportunities?${qs.toString()}`
    );
  },

  getOpportunityDetail: (id: string) =>
    requestJson<{
      item: Opportunity;
      organiser: Organiser | null;
      evidence: Evidence[];
      history: OpportunityHistory[];
      score: ScoreBreakdown;
    }>(`/api/opportunities/${encodeURIComponent(id)}`),

  createOpportunity: (payload: {
    title: string;
    category: string;
    official_url: string;
    rules_url?: string | null;
    description?: string | null;
    prize_pool_amount?: number | null;
    prize_currency?: string | null;
    reward_type?: RewardType;
    registration_deadline?: string | null;
    philippines_eligibility?: PhilippinesEligibility;
    remote_status?: RemoteStatus;
  }) =>
    requestJson<{ item: Opportunity }>("/api/opportunities", {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  updateOpportunity: (
    id: string,
    payload: Partial<{
      entry_cost_amount: number | null;
      additional_wagering_required: number | null;
      philippines_eligibility: PhilippinesEligibility;
      remote_status: RemoteStatus;
      all_stages_remote_verified: number;
      remote_payout_verified: number;
      verification_status: VerificationStatus;
      exclusion_reason: string | null;
      rules_url: string | null;
      payment_method: string | null;
      withdrawal_conditions: string | null;
      change_reason: string;
    }>
  ) =>
    requestJson<{ item: Opportunity; statusChanged: boolean }>(
      `/api/opportunities/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(payload)
      }
    ),

  verifyOpportunity: (id: string) =>
    requestJson<{
      item: Opportunity;
      statusChanged: boolean;
      score: ScoreBreakdown;
    }>(`/api/opportunities/${encodeURIComponent(id)}/verify`, {
      method: "POST"
    }),

  deleteOpportunity: (id: string) =>
    requestJson<{ deleted: boolean }>(`/api/opportunities/${encodeURIComponent(id)}`, {
      method: "DELETE"
    }),

  addEvidence: (
    opportunityId: string,
    payload: {
      source_url: string;
      source_type: string;
      claim: string;
      evidence_text?: string | null;
      confidence: EvidenceConfidence;
    }
  ) =>
    requestJson<{ item: Evidence }>(
      `/api/opportunities/${encodeURIComponent(opportunityId)}/evidence`,
      {
        method: "POST",
        body: JSON.stringify(payload)
      }
    ),

  deleteEvidence: (id: string) =>
    requestJson<{ deleted: boolean }>(`/api/evidence/${encodeURIComponent(id)}`, {
      method: "DELETE"
    }),

  getOrganisers: () => requestJson<{ items: Organiser[]; total: number }>("/api/organisers?limit=100"),

  updateOrganiser: (id: string, payload: { legitimacy_status?: LegitimacyStatus; notes?: string | null }) =>
    requestJson<{ item: Organiser }>(`/api/organisers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),

  getSources: () =>
    requestJson<{ items: DiscoverySource[]; total: number }>("/api/sources?limit=100"),

  createSource: (payload: { name: string; source_url: string; source_type: string }) =>
    requestJson<{ item: DiscoverySource }>("/api/sources", {
      method: "POST",
      body: JSON.stringify(payload)
    }),

  updateSource: (id: string, payload: { enabled?: number }) =>
    requestJson<{ item: DiscoverySource }>(`/api/sources/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    }),

  deleteSource: (id: string) =>
    requestJson<{ deleted: boolean }>(`/api/sources/${encodeURIComponent(id)}`, {
      method: "DELETE"
    }),

  runDiscovery: () =>
    requestJson<{ run: DiscoveryRunSummary }>("/api/discovery/run", {
      method: "POST"
    }),

  getHistory: () =>
    requestJson<{ items: GlobalHistoryItem[] }>("/api/history?limit=60"),

  getPreferences: () =>
    requestJson<{ preferences: UserPreferences; supportedRegions: RegionOption[] }>(
      "/api/preferences"
    ),

  updatePreferences: (payload: Partial<UserPreferences>) =>
    requestJson<{ preferences: UserPreferences; supportedRegions: RegionOption[] }>(
      "/api/preferences",
      {
        method: "PUT",
        body: JSON.stringify(payload)
      }
    )
};

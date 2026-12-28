# Opportunity Intelligence

An AI-powered, remote-first opportunity research, verification, scoring, and monitoring platform that discovers legitimate, free (₱0), fully online competitions, hackathons, and prize opportunities across user-selected countries and regions (default: **Philippines**).

Live deployment: `https://opportunity-intelligence.ptechnology.workers.dev`

## Non-Negotiable Eligibility Gates

Every recommended opportunity must satisfy all hard gates before it can be marked `confirmed`:

- **Region eligibility:** Open to participants in at least one user-selected country/region (default `PH` — Philippines; configurable via `/api/preferences` or Dashboard Settings).
- **Fully online / remote:** Every required stage (registration, build, judging, finals, and prize delivery/payout) must be remote with no mandatory travel or physical attendance.
- **₱0 entry budget:** Free to enter — no deposits, wagering, buy-ins, mandatory purchases, or paid subscriptions.
- **Real, evidenced prize value:** Genuine cash, withdrawable cryptocurrency, or valuable prizes with clear payout/delivery conditions (actual cash is distinguished from credits/advertised value).
- **Evidence-first verification:** `conditional` and `unverified` items are never presented as `confirmed`, and winning probabilities are never fabricated.
- **Manual participation only:** Automated discovery, research, verification, and monitoring only — the platform never registers, enters, submits, pays, or accepts legal terms on a user's behalf.

## Architecture (₱0 Free-Tier Cloud Stack)

| Component | Technology |
|---|---|
| Frontend | React 19 + TypeScript + Vite 7 |
| Backend & API | Cloudflare Workers + Static Assets |
| Database | Cloudflare D1 (`opportunity-intelligence-db`) |
| AI Engine | Cloudflare Workers AI (`@cf/meta/llama-3.1-8b-instruct`, free tier) |
| Scheduling | Cloudflare Cron Triggers (`0 1 * * *` — daily at 01:00 UTC / 09:00 PHT) |
| Verification & Scoring | Deterministic hard-gate verifier + 0–100 skill & evidence scorer |

## Verification Statuses

- `confirmed` — Official rules verify region eligibility, fully remote stages, ₱0 entry, no wagering, and prize/payout conditions.
- `conditional` — Passes all hard gates, but one or more requirements still need verification.
- `unverified` — Newly discovered or insufficient evidence.
- `excluded` — Fails a hard eligibility gate (e.g., wagering, entry cost > 0, in-person required, or selected countries excluded).
- `expired` — Registration deadline has passed (automatically flagged during discovery/cron sweeps).

## Project Structure

```text
opportunity-intelligence/
├── migrations/
│   └── 0001_initial_schema.sql
├── src/
│   ├── shared/
│   │   ├── regions.ts                 # Multi-country/region catalog & normalization
│   │   └── types.ts                   # Shared API & domain TypeScript interfaces
│   ├── server/
│   │   ├── http.ts                    # JSON helpers, HttpError, strict validators
│   │   ├── engine/
│   │   │   ├── discovery.ts           # Multi-source discovery & deadline expiry
│   │   │   ├── verifier.ts            # Deterministic hard-gate & multi-region verifier
│   │   │   ├── scorer.ts              # 0–100 scoring & skill-alignment engine
│   │   │   └── ai-agent.ts            # Cloudflare Workers AI page research & briefing
│   │   └── routes/
│   │       ├── agent.ts               # /api/agent/research & /api/agent/briefing
│   │       ├── discovery.ts           # /api/discovery/run & /api/sources/seed
│   │       ├── opportunities.ts       # Opportunity, evidence & history CRUD + verify
│   │       ├── organisers.ts          # Organiser legitimacy CRUD
│   │       ├── preferences.ts         # Multi-country preferences & region metadata
│   │       ├── sources.ts             # Discovery source management CRUD
│   │       └── stats.ts               # Live dashboard metrics
│   ├── client/
│   │   ├── api.ts                     # Typed frontend API client
│   │   └── OpportunityDrawer.tsx      # Detail, scoring, evidence & verification drawer
│   ├── App.tsx                        # Multi-section interactive dashboard
│   ├── main.tsx
│   ├── styles.css
│   └── worker.ts                      # Cloudflare Worker entrypoint & Cron handler
├── package.json
├── package-lock.json
├── tsconfig.json
├── vite.config.ts
└── wrangler.jsonc
```

## API Reference

### Health, Metrics & Preferences
- `GET /api/health` — Verifies D1 connectivity, schema tables, row counts, and Workers AI binding (`aiConfigured`).
- `GET /api/stats` — Summary counts across verification statuses, free-to-enter items, upcoming deadlines, and active sources.
- `GET /api/preferences` — Returns active `targetCountries`, `currency`, `maxEntryBudget`, and supported regions.
- `PUT /api/preferences` — Updates `targetCountries` (e.g. `{"targetCountries": ["PH", "SG", "US"]}`).

### AI Research & Briefing Agent
- `POST /api/agent/research` — Fetches an official URL (`{"url": "..."}` or `{"opportunityId": "..."}`), analyzes rules with Cloudflare Workers AI, enforces deterministic hard gates, stores evidence in D1, and returns the verdict & score breakdown.
- `GET /api/agent/briefing` — Returns ranked eligible opportunities and a Markdown briefing (supports `?limit=10&countries=PH,SG`).
- `POST /api/agent/briefing` — Optionally runs discovery (`{"runDiscovery": true, "maxAnalyze": 3}`) and returns an updated AI-analyzed briefing.

### Opportunities, Evidence, Organisers, Sources & History
- `GET / POST /api/opportunities` — List/filter (`?status=`, `?category=`, `?search=`, `?free_only=1`, `?sort=score`, `?countries=PH,US`) or create opportunities.
- `GET / PATCH / DELETE /api/opportunities/:id` — Fetch detail (with organiser, evidence, history, and score), update with hard-gate enforcement, or delete.
- `POST /api/opportunities/:id/verify` — Re-run deterministic verification and scoring.
- `GET / POST /api/opportunities/:id/evidence` & `DELETE /api/evidence/:id` — Manage official source evidence.
- `GET /api/opportunities/:id/history` & `GET /api/history` — Audit trail of status transitions.
- `GET / POST /api/organisers` & `GET / PATCH / DELETE /api/organisers/:id` — Track organiser legitimacy.
- `GET / POST /api/sources`, `GET / PATCH / DELETE /api/sources/:id`, `POST /api/sources/seed` — Manage discovery feeds.
- `POST /api/discovery/run` — Trigger a discovery and deadline-expiry sweep on demand.

## Local Development & Deployment

Requirements: Node.js 20.19+ or 22.12+ and npm.

```bash
npm ci
npm run dev
```

Type-check and build:

```bash
npm run build
```

Apply initial D1 schema migration (already applied on production `opportunity-intelligence-db`; multi-region preference tables auto-bootstrap on first request):

```bash
npx wrangler d1 migrations apply opportunity-intelligence-db --remote
```

Deploy manually (Cloudflare GitHub integration auto-deploys pushes to `master`):

```bash
npm run deploy
```

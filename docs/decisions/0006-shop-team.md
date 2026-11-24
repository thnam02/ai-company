# ADR 0006 · Shop team: five workers for a Shopee / TikTok Shop store

Status: proposed · 2026-11-24

## Context

The CEO wants the company to run a real store: DongCheng power tools and accessories on Shopee and TikTok Shop Vietnam. A design for five AI workers was supplied (coordinator, data and operations, growth, content and KOC, customer care), written as system prompts. Those prompts assume things this system does not allow:

- workers call shop APIs directly and change prices "within the approved band";
- workers create tasks for each other (`create_task`) and ask for approval themselves (`request_approval`);
- the coordinator reads metrics and decides thresholds with a model;
- hard rules ("never below the floor price", "never mention Makita", "never ask the customer to move to Zalo") are enforced by the prompt alone.

Here LLMs propose and deterministic code decides (ADR 0001). Anything that must hold has to be checked by code.

Decisions for the first phase, made by the CEO on 2026-11-24:

- **No shop API access yet.** Phase 1 works from files the CEO exports from Seller Center and MISA (CSV), plus a product knowledge base (KB).
- **Read and propose only.** Nothing is written to the store. Every proposed change (listing, price, reply, content) waits in the CEO's inbox.
- **Customer chat: the agent drafts, a person sends.**

## Decision

### The prompts' tools map onto engine concepts

| In the supplied prompts | Here |
|---|---|
| `kb_lookup`, `metrics_query`, `breakeven_table`, `competitor_data` | Tier-0 gateway tools that read `DATA_DIR/shop.db`. Numbers such as real profit, ROAS and break-even are computed by code (`packages/gateway/src/shop/numbers.ts`), never by a model. |
| `request_approval` | A task's `finalAction` (a tier-3 `shop.*` proposal tool), approved or rejected in the inbox (invariant 3). |
| `create_task` between workers | Not allowed: only the orchestrator plans. Monitors (below) open goals, and the coordinator plans them. A worker that finds a problem for another worker says so in its submission summary. |
| `log_action` | The event log already records every step, tool call, approval and result. |
| Hourly anomaly scan (J0.2) | Deterministic monitor rules over the imported metrics, with thresholds in the CEO's config. A rule that fires opens a goal, unless an unfinished goal with the same rule and subject (SKU and channel, review, competitor) exists. |
| Daily report at 8:00, weekly review on Monday | Schedules in the CEO's config that open a goal at a set time (Asia/Ho_Chi_Minh). |
| Worker 1's sync and order scripts | Phase 1: CSV importers run by the CEO. Phase 2: read-only connectors that poll the shop APIs (the server is local, so it cannot receive webhooks). |
| "Hard rules" 1–7 | Gate-3 checks in the gateway on every proposal (see below), plus the tool tiers. The prompts keep them as guidance. |

### Roster (`apps/server/config/shop-team.json`)

| Supplied worker | Agent kind | Role | Tools |
|---|---|---|---|
| 0 Coordinator | orchestrator | `shop-coordinator` | none: plans goals (invariant 5) |
| 1 Data & operations | worker | `shop-analyst` | KB, metrics, break-even, competitors, `files.write` (reports) |
| 2 Growth | worker | `shop-growth` | KB, metrics, break-even, competitors, `shop.propose_listing`, `shop.propose_price` |
| 3 Content & KOC | worker | `shop-content` | KB, metrics, `files.write` (scripts), `shop.propose_content` |
| 4 Customer | worker | `shop-support` | KB, reviews, chat inbox, `shop.draft_reply`, `shop.propose_review_reply` |
| (new) Reviewer | reviewer | `shop-reviewer` | none. An agent never reviews its own work (invariant 5), so the team needs one. |

The supplied prompts become role notes, in Vietnamese, trimmed to what the agent decides. Tool names are replaced by the real ones, and rules that code enforces are kept short.

### Proposal tools are tier 3 and change nothing in phase 1

`shop.propose_listing`, `shop.propose_price`, `shop.propose_content`, `shop.draft_reply` and `shop.propose_review_reply` are tier-3 final actions. When the CEO approves one, the gateway writes it to `outbox/shop/<kind>/<key>.json` and records the result. The CEO then applies it by hand in Seller Center. Phase 3 replaces these executors with real API calls, behind the same approval.

### Shop checks (gate 3) turn the hard rules into code

These run before the reviewer, on every submission with a shop proposal:

- **Brands:** no other tool brand (Makita, Bosch, DeWalt, …) unless the KB marks the product as officially compatible.
- **Specs:** every number with a unit (V, Nm, mm, W, Ah, months of warranty) must match the KB row of that SKU.
- **Promises:** no discount, gift, refund or warranty beyond the KB policy.
- **Contact:** no phone numbers, Zalo or links off the platform in customer replies.
- **Titles:** at most 120 characters, no repeated word.
- **Prices:** never below the floor price (`gia_san`). A price outside the week's band, or more than ±5% from the current price, is still a proposal; the check's detail says so, and the CEO sees it in the inbox.
- **AI labels:** content drafts state whether they need the platform's AI label.

### Customer data

Chat and review imports keep only known columns (so a buyer-name column is dropped) and remove phone numbers, e-mail addresses and "địa chỉ: …" lines from the text before anything is stored. An order id and a SKU are kept. A name typed inside a message is not detected; the support notes tell agents never to repeat customer details.

### Model

Phase 1 runs on `qwen3:8b`, like the test team. Vietnamese quality is unproven on it, so the phase ends with golden tasks in Vietnamese (a report, a title, a reply) and an eval. If the 8B model fails them, the CEO can switch individual agents to a `claude:` model in the config.

### Implementation notes (S1)

- Shop data: `apps/server/src/shop/` (CSV parser, importers, `ShopStore` over `DATA_DIR/shop.db`) and `npm run shop:import`. Tools, numbers and checks: `packages/gateway/src/shop/`. Sample data, marked as such: `apps/server/config/shop-sample/`.
- The `shop` section of the company config holds fees, margins, other brands, promise phrases, the time zone, schedules and monitor thresholds. Shop tools need it, and a shop proposal tool must be tier 3, or boot fails.
- Schedules and monitors (`apps/server/src/shop/scheduler.ts`) keep no state of their own. Each goal they open ends with a tag line (`[shop-schedule bao-cao-sang 2026-11-24]`, `[shop-alert ctr_drop SKU/shopee 2026-11-23]`), and a tag already in the event log is never opened again, so a crash between opening a goal and remembering it cannot open it twice. At most `maxOpen` alert goals are unfinished at once; the rest wait. Nothing opens while the kill switch is on, and data older than `maxDataAgeDays` raises no alerts.
- The CSV parser refuses a row with more fields than the header (an unquoted comma in text) instead of cutting the text.

## Phases

1. **Read and propose** (this ADR): imports, KB, computed numbers, read tools, proposal tools, shop checks, schedules, monitors, the shop team and a Vietnamese eval.
2. **Read-only connectors** to Shopee Open Platform, TikTok Shop and MISA (OAuth tokens in the credential store, polling), replacing the CSV imports.
3. **Approved writes:** apply approved listing changes and send approved replies through the APIs. Price changes inside the weekly band without approval need an input-aware policy rule (the policy engine today decides by tool only). Ads budgets and KOC messages come last.

## Consequences

- The team is slower than the supplied design: model turns take tens of seconds to minutes on the reference Mac, and every reply waits for a person. Real-time chat is not a goal of phase 1.
- Worker-to-worker hand-offs go through goals and the coordinator. That is slower than direct `create_task`, but each hand-off is planned, budgeted and visible.
- Scraping competitor data from the platforms may break their terms. Phase 1 takes competitor data only from files the CEO provides.

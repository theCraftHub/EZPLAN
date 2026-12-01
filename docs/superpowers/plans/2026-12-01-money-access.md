# Money Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Money (costs, budgets) reaches only people allowed to see it, per plan; individual wages reach only Finance Admins; company wages are set in bulk (CSV, selected people, departments) by Finance Admins.

**Architecture:** A per-plan budget-grant list plus one `canSeeBudget` check on the server; one redaction helper applied on every path that sends plan data (detail, live room per connection, history, export, shares, masters, reports, AI); company wages on `org_members` and `org_departments`, resolved into plan people as default rates.

**Tech Stack:** Hono server core (`server/`), Cloudflare Worker + Durable Objects and Node self-host, React app, Vitest contract tests on both hosts, Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-12-01-money-access-design.md`

## Global Constraints
- Budget viewers: the plan's own managers (its maker, people made manager of that plan; for personal workspaces the owner); company Owner and Finance Admin of the plan's company; granted users; members of granted departments (company plans). Company Admins are NOT automatic, even though they are synced as workspace managers.
- New plans: no extra grants (restricted by default).
- People without access never receive money from the server and cannot write it (403 with a plain message).
- Wages (individual rates, department rates, per-plan rate overrides): Finance Admin only, see and set; not the Owner, not Admins. The Owner can grant the Finance Admin role (audited).
- Wage-based cost: budget viewers who are not Finance Admins get it only as plan and phase totals (no per-task or per-person wage-based amounts, no rates); costs set directly on tasks stay per task for budget viewers. Hourly 0 to 100,000; annual salary converted with the company's standard week hours x 52, rounded to cents.
- Audit entries never contain wage or cost amounts.
- Contract tests run on both hosts (register in `selfhost/test/api.test.ts` and `worker/test/api.test.ts`).
- Never use em dashes in UI copy or docs prose; brand name only in `shared/src/brand.ts`.
- Commit only when `npm run check` and `npm run e2e -- --trace off` are both clean.

## Review Focus
- A sentinel cost (e.g. `cost: 987654`) and a sentinel rate (`123457`) never appear in any response or live message to a viewer or editor without access, across every endpoint listed in the spec. (Task 2 contract test.)
- An editor without access edits titles, statuses, dates, restores a version, and runs "Update with my AI": the plan's costs are unchanged afterwards. (Task 2 contract test.)
- A person moved out of a granted department, or a grant removed, loses access immediately, including on an open live connection (next message, or reconnect). (Task 1 and 2 tests.)
- 1,000-row CSV with a wage column: preview, invite and join keep every rate; a bad wage cell is a row problem, not a crash. (Task 3 test.)
- Bulk "Set hourly rate" on 999 selected people previews, applies and undoes within the existing People-table speed budget. (Task 3 test; `SPEED=1` People spec.)

---

### Task 1: Finance Admin role and budget grants

**Files:** `server/src/orgs.ts` (role, permissions, workspace sync), `shared/src/people.ts` (role words), a new `server/src/budgetAccess.ts` (grants, `canSeeBudget`, routes), `server/src/migrations.ts`, `server/src/app.ts` (register; `access()` exposes `budget: boolean`), tests `server/test/budgetAccess.contract.ts` (both hosts), `shared/test/people.test.ts`.

**Interfaces:**
- Produces: org role `"finance_admin"` (word "Finance admin"); `can.manageWages(r)` = finance_admin only; Finance Admins are viewers on every company workspace (synced where Admins are synced as managers).
- `canSeeBudget(db, planId, userId): Promise<boolean>`; `budgetGrants(db, planId)`; routes `GET /api/plans/:id/budget-access` → `{ canManage, grants: { users: {id,name}[], departments: string[] }, always: string[] }` and `PUT` same shape (the plan's own managers, Owner, Finance Admin). Plan detail (`GET /api/plans/:id`) gains `canSeeBudget: boolean`.

- [ ] Contract test first: roles (owner/finance_admin and the plan's maker see; admin (synced workspace manager) does not; member/editor/helpdesk/auditor don't; an admin granted on the plan does; grant a user → sees; grant a department → member of it sees; remove → doesn't); finance_admin can read a company plan; PUT refused for people who are not the plan's own managers, Owner or Finance Admin; audit line for company plans has no amounts. Unit: "Finance admin", "Finance", "Payroll" parse to `finance_admin`.
- [ ] Implement; both hosts green; commit "Money: Finance Admin role and budget access".

### Task 2: Redaction everywhere

**Files:** a new `shared/src/redact.ts` (`withoutMoney(plan)`, `peopleWithoutRates(people)`), `server/src/live.ts` and the Worker room (per-connection `budget` flag; broadcasts send redacted variants), `server/src/app.ts` (detail, versions, export, restore, people, update), `server/src/shares.ts`, `server/src/masters.ts`, `server/src/ai/*` (facts and prompts per requester), `server/src/timeLogs.ts`, `server/src/activity.ts` / `shared/src/activity.ts` (no amounts), tests `server/test/redaction.contract.ts` (both hosts), `shared/test/redact.test.ts`.

**Interfaces:**
- Consumes: `canSeeBudget` from Task 1.
- Produces: `withoutMoney(plan: Plan): Plan` (removes every task `cost`; keeps everything else identical), `peopleWithoutRates(p: Record<string, PersonAvailability>)`.

- [ ] Contract test first (Review Focus 1 and 2): a plan with `cost: 987654` and a person rate `123457`; for a viewer and an editor without access, fetch detail, versions, export, share link page data, master data, status report (template and AI-faked), time list and CSV, people, and every live message (welcome, applied cost edit by a manager); assert neither sentinel appears; the cost edit reaches them without the value. Writes refused: setField cost (op and HTTP), person rate. Editor without access edits, restores a version, runs the update route: costs unchanged. With access: everything still present.
- [ ] Implement; both hosts green; full e2e green; commit "Money: no money for people without budget access".

### Task 3: Company wages

**Files:** `server/src/migrations.ts` (`org_members.hourly_rate`, `org_departments`), `server/src/orgs.ts` / `server/src/orgPeople.ts` (invite rows carry `hourlyRate`; bulk "set rate" with dry run and undo; department rates routes; people list includes `hourlyRate` only for wage managers), `shared/src/people.ts` (wage and salary columns), `server/src/app.ts` (`loadPeople` merges effective company rates for company plans), tests `shared/test/people.test.ts`, `server/test/wages.contract.ts` (both hosts).

**Interfaces:**
- `PersonRow` gains `hourlyRate?: number`, `wageText?: string` (unreadable cell); `parsePeople(text, { hoursPerWeek })` converts salary columns.
- Routes: `POST /api/orgs/:id/people/bulk` gains action `"rate"` with `{ rate: number | null }` (preview and undo as other bulk actions); `GET/PUT /api/orgs/:id/departments` → `{ departments: { name, hourlyRate: number | null, people: number }[] }`.
- Effective rate: plan override > member rate > department rate > none.

- [ ] Tests first: CSV synonyms and conversion (40 h week: 52,000 salary → 25), bad cell → row problem; 1,000-row preview keeps rates; invite → join applies the rate; bulk set on 999 previews, applies, undoes; department rate fills only people without their own; non-wage-managers get no `hourlyRate` fields and 403 on writes; audit without amounts; a company plan's people get the effective rate; a plan override wins.
- [ ] Implement; both hosts green; `SPEED=1` People spec within budget; commit "Money: company wages by CSV, bulk and department".

### Task 4: Screens

**Files:** `app/src/pages/plan/Share.tsx` (or a new `BudgetAccess.tsx`: "Who can see the budget" with people and departments), `app/src/pages/plan/Overview.tsx`, `Budget.tsx`, `Grid.tsx`, `TaskSheet.tsx`, `PersonSheet.tsx`, `Report.tsx`, `MasterPage.tsx` (hide money when `canSeeBudget` is false), `app/src/pages/admin/*` (People wage column, bulk "Set hourly rate", "Department rates" panel; Finance admin in role pickers), `app/src/ui/PeopleEditor.tsx` / onboarding preview (wage per row), e2e `app/e2e/money.spec.ts`; update existing budget e2e as needed.

- [ ] e2e first (phone and desktop): manager grants the Finance department; a Finance member sees the Budget section; an editor outside it sees no Budget section, Cost column, cost fields, rate field or "Add costs"; CSV with a Wage column shows wages in the preview; bulk "Set hourly rate" on all filtered people with preview and undo; department rate set; a plan's budget uses the wages.
- [ ] Implement; full check and e2e green; screenshots checked; `docs/PLAN.md` entry; commit "Money: budget access and wages on screen".

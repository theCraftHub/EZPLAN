# Permissions and Money Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Company permissions become individual permissions with default roles, custom roles and plan requests; then money (costs, budgets) reaches only people allowed to see it, individual wages only `finance.wages` holders, and wages are set in bulk.

**Architecture:** A per-plan budget-grant list plus one `canSeeBudget` check on the server; one redaction helper applied on every path that sends plan data (detail, live room per connection, history, export, shares, masters, reports, AI); company wages on `org_members` and `org_departments`, resolved into plan people as default rates.

**Tech Stack:** Hono server core (`server/`), Cloudflare Worker + Durable Objects and Node self-host, React app, Vitest contract tests on both hosts, Playwright e2e.

**Specs:** `docs/superpowers/specs/2026-12-04-permissions-design.md` (company permissions, roles, plan requests) and `docs/superpowers/specs/2026-12-01-money-access-design.md` (money). Where they differ, the permissions spec (newer) wins.

## Global Constraints
- Budget viewers: the plan's own managers (its maker, people made manager of that plan; for personal workspaces the owner); holders of `finance.budgets` in the plan's company (Owner and Finance Admin by default); granted users; members of granted departments (company plans). Company Admins are NOT automatic, even though they are synced as workspace managers.
- New plans: no extra grants (restricted by default).
- People without access never receive money from the server and cannot write it (403 with a plain message).
- Wages (individual rates, department rates, per-plan rate overrides): `finance.wages` holders only (Finance Admin by default; not Owner, Super Admin or Admin unless granted). Finance and `grant.*` permissions are granted only by `grant.any` holders (audited).
- Every company permission check goes through one `hasPermission(person, key, scope?)`; no check compares role names.
- Wage-based cost: budget viewers without `finance.wages` get it only as plan and phase totals (no per-task or per-person wage-based amounts, no rates); costs set directly on tasks stay per task for budget viewers. Hourly 0 to 100,000; annual salary converted with the company's standard week hours x 52, rounded to cents.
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

### Task 1: Permission core

**Files:** a new `shared/src/permissions.ts` (catalog, groups, role defaults, `effectivePermissions`, `mayGrant`), `server/src/permissions.ts` (load a person's permissions, `hasPermission`, routes), `server/src/migrations.ts` (amend migration 26 in place: it is unpushed and unrun; per-member added/removed lists, custom roles table, budget grants table), `server/src/orgs.ts`, `server/src/orgPeople.ts`, `server/src/orgOffboard.ts`, every server file that checks company roles (search `can.` and `role ===`), `server/src/budgetAccess.ts`, `shared/src/people.ts` (role words), app types in `app/src/lib/api.ts` and role labels (UI editor is Task 5), tests `shared/test/permissions.test.ts`, `server/test/permissions.contract.ts`, `server/test/budgetAccess.contract.ts` (both hosts).

**Interfaces:**
- `PERMISSIONS` (keys and plain names exactly as the permissions spec table), `ROLE_DEFAULTS: Record<RoleKey, PermissionKey[]>` for owner, super_admin, admin, finance_admin, security_admin, pmo, dept_admin, helpdesk, auditor, member, guest (exactly as the spec's Default roles table), `effectivePermissions({ role, added, removed, custom? }): Set<PermissionKey>`, `mayGrant(granter: Set<PermissionKey>, key: PermissionKey): boolean`.
- Server: `permissionsOf(db, orgId, userId): Promise<{ role, set: Set<PermissionKey>, department: string | null, limitedToDepartment: boolean } | null>`, `hasPermission(...)`. Routes: `GET /api/orgs/:id/permissions` (catalog, role defaults, custom roles), `PUT /api/orgs/:id/people/:userId/permissions` `{ role?, customRole?, added, removed }` with dry run, `GET/POST/PUT/DELETE /api/orgs/:id/roles` (custom roles; PUT previews "affects N people"). Workspace membership sync uses permissions (`plans.seeAll` → viewer on every company workspace; Owner/Super Admin/Admin keep manager).
- `canSeeBudget` as in the global constraints; budget-access routes from the paused work (one-query user check, 400 on malformed bodies, department normalization, audit by id) kept.

- [ ] Tests first: each default role holds exactly its spec defaults; add and remove per person; custom role create/edit/delete with preview; grant rules (Admin grants management permissions it holds, refused for ones it lacks, for Finance and `grant.*`; Super Admin grants anything; nobody changes the Owner's permissions except the Owner; `own` never changes; the last `grant.any` holder can't lose it); department-limited holders act only within their department; existing members keep their access after migration (old role names map); every change audited without amounts; CSV words "Super admin", "Finance admin"/"Finance"/"Payroll", "Security admin", "PMO" parse to roles; budget access cases from the paused work, expressed with permissions (Admin not automatic; `finance.budgets` holder sees all; 300-user grant works on both hosts).
- [ ] Implement, starting from the paused uncommitted work (read `.superpowers/sdd/2026-12-01-money-access/task-1-report.md`, PAUSED section); both hosts green; full check and e2e green; commit "Permissions: individual permissions, default and custom roles".

### Task 2: Plan requests

**Files:** `server/src/planRequests.ts` (new), `server/src/migrations.ts` (next id), `server/src/app.ts` (plan creation in company workspaces checks `plans.create`), `app/src/pages/NewPlan.tsx` (save as a request for `plans.request` holders), a requests list in Home and the admin console, notifications, tests `server/test/planRequests.contract.ts` (both hosts), `app/e2e/plan-requests.spec.ts`.

**Interfaces:** `POST /api/workspaces/:ws/plan-requests` `{ text, title, note? }` (needs `plans.request`); `GET /api/orgs/:id/plan-requests` (approvers: pending, within their department when limited; requesters: their own); `POST /api/plan-requests/:rid` `{ decision: "approve" | "deny", reason? }` (needs `plans.approve`; approve creates the plan in that workspace with the requester as manager). Creating a company plan directly needs `plans.create` (403 with "Ask for this plan instead" otherwise).

- [ ] Tests first: Member requests (no plan created), approver notified, approves (plan exists, requester is its manager, requester notified), denies with reason (requester told); Member can't create directly; PMO creates directly; department-limited approver sees only its department's requests; personal workspaces unaffected.
- [ ] Implement; e2e phone and desktop; full check and e2e green; commit "Permissions: plan requests".

### Task 3: Redaction everywhere

**Files:** a new `shared/src/redact.ts` (`withoutMoney(plan)`, `peopleWithoutRates(people)`), `server/src/live.ts` and the Worker room (per-connection `budget` flag; broadcasts send redacted variants), `server/src/app.ts` (detail, versions, export, restore, people, update), `server/src/shares.ts`, `server/src/masters.ts`, `server/src/ai/*` (facts and prompts per requester), `server/src/timeLogs.ts`, `server/src/activity.ts` / `shared/src/activity.ts` (no amounts), tests `server/test/redaction.contract.ts` (both hosts), `shared/test/redact.test.ts`.

**Interfaces:**
- Consumes: `canSeeBudget` and `hasPermission` from Task 1.
- Produces: `withoutMoney(plan: Plan): Plan` (removes every task `cost`; keeps everything else identical), `peopleWithoutRates(p: Record<string, PersonAvailability>)`.

- [ ] Contract test first (Review Focus 1 and 2): a plan with `cost: 987654` and a person rate `123457`; for a viewer and an editor without access, fetch detail, versions, export, share link page data, master data, status report (template and AI-faked), time list and CSV, people, and every live message (welcome, applied cost edit by a manager); assert neither sentinel appears; the cost edit reaches them without the value. Writes refused: setField cost (op and HTTP), person rate. Editor without access edits, restores a version, runs the update route: costs unchanged. With access: everything still present.
- [ ] Implement; both hosts green; full e2e green; commit "Money: no money for people without budget access".

### Task 4: Company wages

**Files:** `server/src/migrations.ts` (`org_members.hourly_rate`, `org_departments`), `server/src/orgs.ts` / `server/src/orgPeople.ts` (invite rows carry `hourlyRate`; bulk "set rate" with dry run and undo; department rates routes; people list includes `hourlyRate` only for wage managers), `shared/src/people.ts` (wage and salary columns), `server/src/app.ts` (`loadPeople` merges effective company rates for company plans), tests `shared/test/people.test.ts`, `server/test/wages.contract.ts` (both hosts).

**Interfaces:**
- `PersonRow` gains `hourlyRate?: number`, `wageText?: string` (unreadable cell); `parsePeople(text, { hoursPerWeek })` converts salary columns.
- Routes: `POST /api/orgs/:id/people/bulk` gains action `"rate"` with `{ rate: number | null }` (preview and undo as other bulk actions); `GET/PUT /api/orgs/:id/departments` → `{ departments: { name, hourlyRate: number | null, people: number }[] }`.
- Effective rate: plan override > member rate > department rate > none.

- [ ] Tests first: CSV synonyms and conversion (40 h week: 52,000 salary → 25), bad cell → row problem; 1,000-row preview keeps rates; invite → join applies the rate; bulk set on 999 previews, applies, undoes; department rate fills only people without their own; non-wage-managers get no `hourlyRate` fields and 403 on writes; audit without amounts; a company plan's people get the effective rate; a plan override wins.
- [ ] Implement; both hosts green; `SPEED=1` People spec within budget; commit "Money: company wages by CSV, bulk and department".

### Task 5: Screens

**Files:** `app/src/pages/plan/Share.tsx` (or a new `BudgetAccess.tsx`: "Who can see the budget" with people and departments), `app/src/pages/plan/Overview.tsx`, `Budget.tsx`, `Grid.tsx`, `TaskSheet.tsx`, `PersonSheet.tsx`, `Report.tsx`, `MasterPage.tsx` (hide money when `canSeeBudget` is false), `app/src/pages/admin/*` (People wage column, bulk "Set hourly rate", "Department rates" panel; Finance admin in role pickers), `app/src/ui/PeopleEditor.tsx` / onboarding preview (wage per row), e2e `app/e2e/money.spec.ts`; update existing budget e2e as needed.

- Also the permission editor: person panel shows role defaults, added and removed permissions grouped (People, Plans, Sharing, Finance, AI, Security, Support) with toggles only for what the viewer may grant; role picker incl. custom roles; "Roles" page to create and edit custom roles with the "affects N people" preview.
- [ ] e2e first (phone and desktop): an Admin adds "Approve plan requests" to a Member and can't see Finance toggles; the Owner saves a custom role "Payroll clerk" with only `finance.wages` and gives it to someone; manager grants the Finance department; a Finance member sees the Budget section; an editor outside it sees no Budget section, Cost column, cost fields, rate field or "Add costs"; CSV with a Wage column shows wages in the preview; bulk "Set hourly rate" on all filtered people with preview and undo; department rate set; a plan's budget uses the wages.
- [ ] Implement; full check and e2e green; screenshots checked; `docs/PLAN.md` entry; commit "Money: budget access and wages on screen".

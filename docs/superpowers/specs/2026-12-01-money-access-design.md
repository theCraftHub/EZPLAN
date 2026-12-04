# Money access: budget visibility and company wages

> Dec 4: company roles and permissions are defined in `2026-12-04-permissions-design.md`. Here,
> "Finance Admin" means anyone holding the permissions named below: `finance.wages` (wages, department
> rates, per-plan rate overrides), `finance.budgets` (always sees every company budget),
> `finance.budgetAccess` (manage any company plan's budget list). The Owner holds `finance.budgets`
> by default (always sees budgets, owner decision Dec 1) but not `finance.wages`.

Date: 2026-12-01. Owner decisions in conversation; calls made for unanswered questions are marked (call).

## Why
Budgets, task costs and hourly rates are sensitive. Today every person on a plan receives them: the
plan data the server sends, live edits, History, downloads, share links, reports and AI prompts all
carry `cost:` and rates. The owner wants money visible only to people who need it, and wages for a
whole company (999+ people) set without typing them one by one.

## Goals
- Per plan, "Who can see the budget": always the plan's own managers (its maker, and people made
  manager of that plan) and the company's Owner and Finance Admins; plus chosen people and whole
  departments. Company Admins are not included automatically (owner, Dec 1).
- Everyone else never receives money from the server, anywhere: costs, totals, forecasts, hourly
  rates, cost worked out from time logs. Screens hide every money control for them.
- Company wages: one hourly rate per person on their company profile, department default rates,
  set by CSV column, by "Set hourly rate" for selected people, or by department.
- Plans in a company workspace use those wages automatically; a plan manager who can see the budget
  may still override a rate for one plan.

## Non-goals
- Payroll, currencies per person, overtime rules, salary history.
- Personal-workspace plans get budget access too, but have no company wages.

## Anti-goals
- A person without access seeing a money figure anywhere, including network responses.
- Losing costs because someone without access edited the plan.
- Wage amounts in the audit log (Auditors read it).

## Decisions
- Owner: individual wages are seen and set by **Finance Admins only**, not even the Owner (Dec 1).
  The Owner can give the Finance Admin role (also to themselves; audited). Admins don't
  automatically see budgets (Dec 1).
- Wage-based cost reveals wages, so budget viewers who aren't Finance Admins see it only as plan and
  phase totals, never per task or per person. Costs entered directly on tasks (quotes, receipts) are
  shown per task to budget viewers as before. Per-plan rate overrides are wages: Finance Admins only.
  Known limit: a total made of one person's hours can still be divided back to a rate.
- Owner (earlier): Owners and Admins get the company strip first on Home (later project).
- (call) New plans are restricted by default: managers, Owner, Admins, Finance Admins, plus anyone added.
- (call) People without budget access cannot enter costs either (money is off-limits for them).
- (call) Pay columns: hourly, or annual salary converted with the company's standard week
  (hours per week x 52), rounded to cents; the converted hourly rate is what is stored and shown.

## Design
**Who can see the budget (plan level)**
- Stored per plan as a list of grants: specific users, and department names (company plans only).
- `canSeeBudget(plan, user)` = the plan's maker, or a person made manager of that plan (plan
  membership), or, for a personal workspace, its owner; or the company's Owner or Finance Admin; or
  a granted user; or a member of a granted department. Being a workspace manager only because of
  the Admin company role does not count.
- Managed from the plan's Share page by people who can see the budget and manage the plan (its own
  managers, Owner, Finance Admins). Changes are audited for company plans.

**Finance Admin (company role)**
- The only role that sees and sets wages, department rates and per-plan rate overrides; always sees budgets of every plan in the company;
  reads company plans (viewer on every company workspace, kept in sync like Admins as managers);
  has the admin console with People (wages column) and the money pages, not settings or seats.
- Understood in CSV role columns as "Finance admin", "Finance", "Payroll".

**Server redaction (single helper, every path)**
- One function removes money from a plan for a person without access: task `cost`, plan currency
  stays (harmless), budget facts, rates in plan people.
- Applied to: plan detail, live room (welcome and every broadcast: each connection knows its
  person's access; money edits reach only connections with access, others get the edit without the
  value), History versions, plan file download, share links (public links never include money),
  master plan data, status report facts, AI prompts made for that person, activity lines (no
  amounts), time logs (hours only for them), plan people (no rates).
- Writes refused without access: setField cost, rate in a plan person, budget settings.
- Edits by people without access never remove costs: their ops never touch `cost`; replace-plan
  style edits (restore, AI update) keep the existing costs.

**Company wages**
- `org_members.hourly_rate` (nullable) and a `org_departments` table (org, department, hourly_rate).
- Effective rate for a person on a company plan: plan override, else their own rate, else their
  department's rate, else none. Plan people are matched to company members by account or name
  (the same matching busy times use).
- CSV: columns headed Wage, Hourly rate, Rate, Pay rate, Hourly wage (hourly), or Salary, Annual
  salary, Yearly salary (annual, converted). Shown per row in the preview, validated (0 to 100,000
  per hour); stored on the invite and applied when the person joins.
- Console People: a Wage column for Finance Admins only; bulk "Set hourly rate" for selected people with
  the usual preview, apply and 24-hour undo; a "Department rates" panel listing departments with
  their default rate.
- Audit: "changed the hourly rate for 47 people", "set the Support department rate", never amounts.

**Known limits**
- Money a person types themselves into a status update outside its Budget section (headline or other
  sections) is shown to everyone who can read the plan's updates; only AI wording is checked.
- AI-worded status reports never see money: the AI gets the facts without any money, and the Budget
  section is always the plain wording added afterwards (only for readers with budget access).
- Plan requests: approvers see a request's costs only if they hold `finance.budgets`; the costs are
  kept and saved when the plan is approved.

**Screens for people without access**
- No Budget section, no Cost column, no "Add costs" setup button, no cost fields in the task sheet,
  no hourly rate in person sheets, no budget lines in reports or the master roll-up, no "over budget"
  in Needs attention. Time logging still works (hours only).

## Left to the builder
Exact wording, table layouts, migration numbering, and the shape of the grants API.

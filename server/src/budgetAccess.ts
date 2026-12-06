/**
 * Who can see a plan's budget (money access). Always: the plan's own managers (its maker, and the
 * manager of a personal workspace) and, on company plans, holders of `finance.budgets` (the Owner
 * and Finance Admins by default). Company Admins and Department admins manage workspaces through
 * their role, but that alone doesn't count. Plus the people and, on company plans, whole departments
 * chosen per plan. The list is managed by the plan's own managers and `finance.budgetAccess` holders. Everyone else gets no money from the server and can't write it; this module answers the
 * question, other code acts on it.
 */
import type { Hono } from "hono";
import type { MoneyLevel } from "@rakuplan/shared";
import type { Clock, Db, User } from "./ports";
import type { Role } from "./roles";
import { audit } from "./orgs";
import { everyonesPermissions, hasPermission, permissionsOf } from "./permissions";

export interface BudgetGrants { users: { id: string; name: string }[]; departments: string[] }

/** What the checks need to know about the plan (access() already has all of it). */
export interface BudgetPlan { workspace_id: string; created_by: string; title: string; org_id: string | null; ws_role?: Role | null }
const planOf = (db: Db, planId: string) =>
  db.first<BudgetPlan>(`SELECT p.workspace_id, p.created_by, p.title, w.org_id FROM plans p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?`, [planId]);

/** Department names compare ignoring case and extra spaces ("Field  Ops" is "field ops"). */
export const deptKey = (s: string | null | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const tidyDept = (s: string) => s.trim().replace(/\s+/g, " ");

/** The plan's own managers: its maker, or the manager of a personal workspace. */
async function ownManager(db: Db, p: BudgetPlan, userId: string): Promise<boolean> {
  if (p.created_by === userId) return true;
  // In a company workspace, managers come from company roles (Admins manage them all): not counted.
  if (p.org_id) return false;
  if (p.ws_role !== undefined) return p.ws_role === "manager";
  return !!(await db.first(`SELECT 1 AS x FROM members WHERE workspace_id = ? AND user_id = ? AND role = 'manager'`, [p.workspace_id, userId]));
}

/** What a person may do with a plan's budget; the caller has already checked they can open the plan. */
async function budgetRights(db: Db, planId: string, userId: string, p: BudgetPlan): Promise<{ see: boolean; manage: boolean }> {
  if (await ownManager(db, p, userId)) return { see: true, manage: true };
  const company = p.org_id ? await permissionsOf(db, p.org_id, userId) : null;
  const manage = hasPermission(company, "finance.budgetAccess");
  if (manage || hasPermission(company, "finance.budgets")) return { see: true, manage };
  if (await db.first(`SELECT 1 AS x FROM budget_grants WHERE plan_id = ? AND kind = 'user' AND value = ?`, [planId, userId])) return { see: true, manage: false };
  if (!p.org_id) return { see: false, manage: false };
  // Departments belong to the plan's company: the same name in another company doesn't count.
  const mine = await db.first<{ department: string | null }>(`SELECT department FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active'`, [p.org_id, userId]);
  if (!deptKey(mine?.department)) return { see: false, manage: false };
  const granted = await db.all<{ value: string }>(`SELECT value FROM budget_grants WHERE plan_id = ? AND kind = 'department'`, [planId]);
  return { see: granted.some((g) => deptKey(g.value) === deptKey(mine!.department)), manage: false };
}

/**
 * Whether this person sees the plan's money (costs, totals, rates). Pass the row access() returned
 * to skip looking the plan up again. The caller has already checked they can open the plan.
 */
export async function canSeeBudget(db: Db, planId: string, userId: string, plan?: BudgetPlan): Promise<boolean> {
  const p = plan ?? (await planOf(db, planId));
  return p ? (await budgetRights(db, planId, userId, p)).see : false;
}

/**
 * How much of the plan's money this person gets (see shared/src/redact.ts): "none" without budget
 * access; on company plans "wages" only with `finance.wages` as well (individual rates and wage-based
 * cost per task), else "budget"; on personal plans budget access is "wages" (there are no company
 * wages to protect). The caller has already checked they can open the plan.
 */
export async function moneyLevel(db: Db, planId: string, userId: string, plan?: BudgetPlan): Promise<MoneyLevel> {
  const p = plan ?? (await planOf(db, planId));
  if (!p || !(await budgetRights(db, planId, userId, p)).see) return "none";
  if (!p.org_id) return "wages";
  return hasPermission(await permissionsOf(db, p.org_id, userId), "finance.wages") ? "wages" : "budget";
}

/** How many of the company's plans (not archived) let this department see their budget. */
export async function departmentBudgetPlans(db: Db, orgId: string, department: string | null | undefined): Promise<number> {
  const key = deptKey(department);
  if (!key) return 0;
  const rows = await db.all<{ plan_id: string; value: string }>(
    `SELECT g.plan_id, g.value FROM budget_grants g JOIN plans p ON p.id = g.plan_id JOIN workspaces w ON w.id = p.workspace_id WHERE w.org_id = ? AND g.kind = 'department' AND p.state != 'archived'`,
    [orgId],
  );
  return new Set(rows.filter((r) => deptKey(r.value) === key).map((r) => r.plan_id)).size;
}

/** What a department move or invite brings with it: "People moved into X will be able to see the budgets of N plans." */
export async function departmentBudgetWarning(db: Db, orgId: string, department: string | null | undefined, verb: "moved into" | "joining"): Promise<string | null> {
  const n = await departmentBudgetPlans(db, orgId, department);
  return n ? `People ${verb} ${department!.trim().replace(/\s+/g, " ")} will be able to see the budgets of ${n} ${n === 1 ? "plan" : "plans"}.` : null;
}

/** The people and departments added to a plan's budget, by name. */
export async function budgetGrants(db: Db, planId: string): Promise<BudgetGrants> {
  const users = await db.all<{ id: string; name: string }>(`SELECT u.id, u.name FROM budget_grants g JOIN users u ON u.id = g.value WHERE g.plan_id = ? AND g.kind = 'user' ORDER BY lower(u.name)`, [planId]);
  const departments = (await db.all<{ value: string }>(`SELECT value FROM budget_grants WHERE plan_id = ? AND kind = 'department' ORDER BY lower(value)`, [planId])).map((r) => r.value);
  return { users, departments };
}

export interface BudgetAccessDeps {
  db: Db;
  clock: Clock;
  notFound: { error: string };
  access: (planId: string, userId: string) => Promise<BudgetPlan | null>;
  /** Ends the plan's open live connections, so everyone reconnects with their new access. */
  reconnectAll?: (planId: string) => Promise<void>;
}

const MAX_USERS = 1000;
const MAX_DEPARTMENTS = 200;

/** The grants as sent: `users` as ids or { id }, `departments` as names. Null when malformed. */
function readGrants(b: unknown): { userIds: string[]; departments: string[] } | null {
  const g = (b as { grants?: { users?: unknown; departments?: unknown } } | null)?.grants;
  if (!g || !Array.isArray(g.users) || !Array.isArray(g.departments)) return null;
  // Hard cap on what's read at all; the route checks the deduplicated counts against its limits.
  if (g.users.length > MAX_USERS * 2 || g.departments.length > MAX_DEPARTMENTS * 2) return null;
  const userIds = new Set<string>();
  for (const u of g.users as unknown[]) {
    const id = typeof u === "string" ? u : u && typeof u === "object" ? (u as { id?: unknown }).id : undefined;
    if (typeof id !== "string" || !id || id.length > 100) return null;
    userIds.add(id);
  }
  const departments: string[] = [];
  for (const dep of g.departments as unknown[]) {
    if (typeof dep !== "string" || !tidyDept(dep) || dep.length > 100) return null;
    departments.push(tidyDept(dep));
  }
  return { userIds: [...userIds], departments };
}

export function registerBudgetAccessRoutes(app: Hono<{ Variables: { user: User } }>, d: BudgetAccessDeps) {
  const { db, clock } = d;
  // Who always sees it: the plan's managers, and by name everyone who sees every company budget
  // (finance.budgets) or manages who sees any (finance.budgetAccess, which shows them every budget too).
  const always = async (p: BudgetPlan) => {
    if (!p.org_id) return ["Plan managers"];
    const ids = (await everyonesPermissions(db, p.org_id)).filter((m) => hasPermission(m, "finance.budgets") || hasPermission(m, "finance.budgetAccess")).map((m) => m.userId);
    const names = ids.length ? (await db.all<{ name: string }>(`SELECT name FROM users WHERE id IN (SELECT value FROM json_each(?)) ORDER BY lower(name)`, [JSON.stringify(ids)])).map((u) => u.name) : [];
    return ["Plan managers", ...names];
  };

  // The company's departments (names only) to choose from.
  const departmentsIn = async (orgId: string) => {
    const names = (await db.all<{ department: string }>(`SELECT DISTINCT department FROM org_members WHERE org_id = ? AND status = 'active' AND department IS NOT NULL`, [orgId])).map((x) => tidyDept(x.department)).filter(Boolean);
    return [...new Map(names.map((n) => [deptKey(n), n])).values()].sort((x, y) => x.localeCompare(y));
  };

  app.get("/api/plans/:id/budget-access", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await d.access(id, user.id);
    if (!a) return c.json(d.notFound, 404);
    const r = await budgetRights(db, id, user.id, a);
    if (!r.see) return c.json({ error: "Only people who can see this plan's budget can see who else can." }, 403);
    return c.json({ canManage: r.manage, grants: await budgetGrants(db, id), always: await always(a), ...(r.manage && a.org_id ? { departments: await departmentsIn(a.org_id) } : {}) });
  });

  app.put("/api/plans/:id/budget-access", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const a = await d.access(id, user.id);
    if (!a) return c.json(d.notFound, 404);
    if (!(await budgetRights(db, id, user.id, a)).manage) return c.json({ error: "Only the plan's managers and people who manage budget access can change who sees the budget." }, 403);
    const g = readGrants(await c.req.json().catch(() => null));
    if (!g) return c.json({ error: "Send the people (by id) and department names who can see the budget." }, 400);
    if (g.userIds.length > MAX_USERS || g.departments.length > MAX_DEPARTMENTS) return c.json({ error: `Add up to ${MAX_USERS} people and ${MAX_DEPARTMENTS} departments.` }, 400);

    // Everyone added must be able to open the plan: one query for the whole list.
    if (g.userIds.length) {
      const ids = JSON.stringify(g.userIds);
      const ok = Number((await db.first<{ n: number }>(
        `SELECT COUNT(*) AS n FROM json_each(?) j WHERE EXISTS (SELECT 1 FROM members m WHERE m.workspace_id = ? AND m.user_id = j.value)
           OR EXISTS (SELECT 1 FROM plan_members pm WHERE pm.plan_id = ? AND pm.user_id = j.value AND (pm.expires_at IS NULL OR pm.expires_at > ?))`,
        [ids, a.workspace_id, id, clock.now()],
      ))?.n ?? 0);
      if (ok !== g.userIds.length) return c.json({ error: "Someone you added can't open this plan. Share the plan with them first." }, 400);
    }
    const departments: string[] = [];
    if (g.departments.length) {
      if (!a.org_id) return c.json({ error: "Departments are for company plans. Add people by name instead." }, 400);
      const known = (await db.all<{ department: string }>(`SELECT DISTINCT department FROM org_members WHERE org_id = ? AND status = 'active' AND department IS NOT NULL`, [a.org_id])).map((x) => tidyDept(x.department)).filter(Boolean);
      for (const t of g.departments) {
        const match = known.find((k) => deptKey(k) === deptKey(t));
        if (!match) return c.json({ error: `No one in the company is in a department called "${t}".` }, 400);
        if (!departments.some((x) => deptKey(x) === deptKey(match))) departments.push(match);
      }
    }

    const before = await budgetGrants(db, id);
    const now = clock.now();
    await db.batch([
      { sql: `DELETE FROM budget_grants WHERE plan_id = ?`, params: [id] },
      ...(g.userIds.length ? [{ sql: `INSERT INTO budget_grants (plan_id, kind, value, added_by, added_at) SELECT ?, 'user', value, ?, ? FROM json_each(?)`, params: [id, user.id, now, JSON.stringify(g.userIds)] }] : []),
      ...(departments.length ? [{ sql: `INSERT INTO budget_grants (plan_id, kind, value, added_by, added_at) SELECT ?, 'department', value, ?, ? FROM json_each(?)`, params: [id, user.id, now, JSON.stringify(departments)] }] : []),
    ]);
    const after = await budgetGrants(db, id);
    if (a.org_id) {
      // Who was added or removed (people compared by id, then named); never any money.
      const wasIds = new Set(before.users.map((u) => u.id)), isIds = new Set(after.users.map((u) => u.id));
      const wasDeps = new Set(before.departments.map(deptKey)), isDeps = new Set(after.departments.map(deptKey));
      const added = [...after.users.filter((u) => !wasIds.has(u.id)).map((u) => u.name), ...after.departments.filter((x) => !wasDeps.has(deptKey(x))).map((x) => `${x} department`)];
      const removed = [...before.users.filter((u) => !isIds.has(u.id)).map((u) => u.name), ...before.departments.filter((x) => !isDeps.has(deptKey(x))).map((x) => `${x} department`)];
      if (added.length || removed.length) await audit(db, now, a.org_id, { id: user.id, name: user.name }, "budget.access", a.title, { added: added.slice(0, 50), removed: removed.slice(0, 50) });
    }
    // Open connections carry the access they had when they opened: someone taken off gets no more money.
    await d.reconnectAll?.(id);
    return c.json({ canManage: true, grants: after, always: await always(a), ...(a.org_id ? { departments: await departmentsIn(a.org_id) } : {}) });
  });
}

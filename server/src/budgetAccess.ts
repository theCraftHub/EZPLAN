/**
 * Who can see a plan's budget (money access). Always: the plan's own managers (its maker, people
 * made manager of that plan, and the manager of a personal workspace) and the plan company's Owner
 * and Finance Admins. Company Admins manage every workspace, but that alone doesn't count. Plus the
 * people and, on company plans, whole departments chosen per plan. Everyone else gets no money
 * from the server and can't write it; this module answers the question, other code acts on it.
 */
import type { Hono } from "hono";
import type { Clock, Db, User } from "./ports";
import type { Role } from "./roles";
import { audit, can, orgRole } from "./orgs";

export interface BudgetGrants { users: { id: string; name: string }[]; departments: string[] }

type PlanRow = { workspace_id: string; created_by: string; title: string; org_id: string | null };
const planOf = (db: Db, planId: string) =>
  db.first<PlanRow>(`SELECT p.workspace_id, p.created_by, p.title, w.org_id FROM plans p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?`, [planId]);

/** The plan's own managers: its maker, someone made manager of this plan, or a personal workspace's manager. */
async function ownManager(db: Db, planId: string, p: PlanRow, userId: string): Promise<boolean> {
  if (p.created_by === userId) return true;
  if (await db.first(`SELECT 1 AS x FROM plan_members WHERE plan_id = ? AND user_id = ? AND role = 'manager'`, [planId, userId])) return true;
  // In a company workspace, managers come from company roles (Admins manage them all): not counted.
  return !p.org_id && !!(await db.first(`SELECT 1 AS x FROM members WHERE workspace_id = ? AND user_id = ? AND role = 'manager'`, [p.workspace_id, userId]));
}

/** What a person may do with a plan's budget; the caller has already checked they can open the plan. */
async function budgetRights(db: Db, planId: string, userId: string): Promise<{ see: boolean; manage: boolean; plan: PlanRow | null }> {
  const p = await planOf(db, planId);
  if (!p) return { see: false, manage: false, plan: null };
  const role = p.org_id ? await orgRole(db, p.org_id, userId) : null;
  if ((await ownManager(db, planId, p, userId)) || can.seeAllBudgets(role)) return { see: true, manage: true, plan: p };
  if (await db.first(`SELECT 1 AS x FROM budget_grants WHERE plan_id = ? AND kind = 'user' AND value = ?`, [planId, userId])) return { see: true, manage: false, plan: p };
  const dept = p.org_id
    ? await db.first(
        `SELECT 1 AS x FROM budget_grants g JOIN org_members om ON om.org_id = ? AND om.user_id = ? AND om.status = 'active' AND lower(trim(om.department)) = lower(g.value) WHERE g.plan_id = ? AND g.kind = 'department'`,
        [p.org_id, userId, planId],
      )
    : null;
  return { see: !!dept, manage: false, plan: p };
}

/** Whether this person sees the plan's money (costs, totals, rates). */
export async function canSeeBudget(db: Db, planId: string, userId: string): Promise<boolean> {
  return (await budgetRights(db, planId, userId)).see;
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
  access: (planId: string, userId: string) => Promise<{ role: Role } | null>;
}

const MAX_USERS = 500;
const MAX_DEPARTMENTS = 100;

export function registerBudgetAccessRoutes(app: Hono<{ Variables: { user: User } }>, d: BudgetAccessDeps) {
  const { db, clock } = d;
  const always = (p: PlanRow) => (p.org_id ? ["Plan managers", "Owner", "Finance admins"] : ["Plan managers"]);

  app.get("/api/plans/:id/budget-access", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!(await d.access(id, user.id))) return c.json(d.notFound, 404);
    const r = await budgetRights(db, id, user.id);
    if (!r.plan) return c.json(d.notFound, 404);
    if (!r.see) return c.json({ error: "Only people who can see this plan's budget can see who else can." }, 403);
    return c.json({ canManage: r.manage, grants: await budgetGrants(db, id), always: always(r.plan) });
  });

  app.put("/api/plans/:id/budget-access", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    if (!(await d.access(id, user.id))) return c.json(d.notFound, 404);
    const r = await budgetRights(db, id, user.id);
    if (!r.plan) return c.json(d.notFound, 404);
    if (!r.manage) return c.json({ error: "Only the plan's managers, the company's Owner and Finance admins can change who sees the budget." }, 403);
    const p = r.plan;
    const b = await c.req.json<{ grants?: { users?: unknown; departments?: unknown } }>().catch(() => null);
    const g = b?.grants;
    if (!g || !Array.isArray(g.users) || !Array.isArray(g.departments)) return c.json({ error: "Send the people and departments who can see the budget." }, 400);
    if (g.users.length > MAX_USERS || g.departments.length > MAX_DEPARTMENTS) return c.json({ error: `Add up to ${MAX_USERS} people and ${MAX_DEPARTMENTS} departments.` }, 400);

    const userIds = [...new Set((g.users as unknown[]).map((u) => (typeof u === "string" ? u : u && typeof u === "object" ? (u as { id?: unknown }).id : null)).filter((u): u is string => typeof u === "string" && !!u))];
    for (const uid of userIds) {
      if (!(await d.access(id, uid))) return c.json({ error: "Someone you added can't open this plan. Share the plan with them first." }, 400);
    }
    const typed = (g.departments as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.trim().replace(/\s+/g, " ").slice(0, 60)).filter(Boolean);
    const departments: string[] = [];
    if (typed.length) {
      if (!p.org_id) return c.json({ error: "Departments are for company plans. Add people by name instead." }, 400);
      const known = (await db.all<{ department: string }>(`SELECT DISTINCT trim(department) AS department FROM org_members WHERE org_id = ? AND status = 'active' AND department IS NOT NULL AND trim(department) != ''`, [p.org_id])).map((x) => x.department);
      for (const t of typed) {
        const match = known.find((k) => k.toLowerCase() === t.toLowerCase());
        if (!match) return c.json({ error: `No one in the company is in a department called "${t}".` }, 400);
        if (!departments.some((x) => x.toLowerCase() === match.toLowerCase())) departments.push(match);
      }
    }

    const before = await budgetGrants(db, id);
    const now = clock.now();
    await db.batch([
      { sql: `DELETE FROM budget_grants WHERE plan_id = ?`, params: [id] },
      ...userIds.map((uid) => ({ sql: `INSERT INTO budget_grants (plan_id, kind, value, added_by, added_at) VALUES (?, 'user', ?, ?, ?)`, params: [id, uid, user.id, now] })),
      ...departments.map((dep) => ({ sql: `INSERT INTO budget_grants (plan_id, kind, value, added_by, added_at) VALUES (?, 'department', ?, ?, ?)`, params: [id, dep, user.id, now] })),
    ]);
    const after = await budgetGrants(db, id);
    if (p.org_id) {
      // Who was added or removed, by name; never any money.
      const label = (x: BudgetGrants) => [...x.users.map((u) => u.name), ...x.departments.map((dep) => `${dep} department`)];
      const was = label(before), is = label(after);
      const added = is.filter((x) => !was.includes(x)), removed = was.filter((x) => !is.includes(x));
      if (added.length || removed.length) await audit(db, now, p.org_id, { id: user.id, name: user.name }, "budget.access", p.title, { added, removed });
    }
    return c.json({ canManage: true, grants: after, always: always(p) });
  });
}

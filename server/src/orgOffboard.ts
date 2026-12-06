/**
 * Offboarding and policies in the admin console (step L3b). Offboarding someone: preview, then in
 * one go deactivate them, sign them out everywhere and close their live plan connections, hand
 * their plans and open tasks to someone else, and turn off invites they sent. Plans whose maker is
 * no longer in the company are listed as orphaned, to be given a new owner. Changing the rules
 * shows who it affects first.
 */
import type { Hono } from "hono";
import { allTasks, ROLE_WORKSPACES } from "@rakuplan/shared";
import type { Clock, Db, RoomHost, User } from "./ports";
import { endAllSessions } from "./sessions";
import { notify } from "./notify";
import { loadRoom } from "./room";
import { audit, RULE_PRESETS, rulesOf, syncAccess, type RulePreset } from "./orgs";
import { actOnProblem, consoleOf, everyonesPermissions, hasPermission, withinDepartment, type Perms } from "./permissions";
import { planBulk } from "./orgPeople";
import { hasWages, wagesChanged } from "./wages";

export interface OffboardDeps { db: Db; clock: Clock; rooms: RoomHost; notFound: { error: string } }

type PlanRow = { id: string; title: string; workspace_id: string; created_by: string };

/** Whether someone works in workspaces (manages or edits plans there), so can take plans over. */
const worksInWorkspaces = (p: Perms) => ROLE_WORKSPACES[p.role] !== "none" || hasPermission(p, "plans.manageAll");

/**
 * Who can take work over: active people in the company who work in workspaces (not Guests, Helpdesk
 * or Auditors). A department-limited holder may only name people within their department. The
 * person handing work over (`by`, `byId`) is never one of them unless they hold `finance.budgets`:
 * a plan's maker always sees its budget, so naming yourself would be a way to gain it.
 */
async function recipients(db: Db, orgId: string, except: string, by?: Perms, byId?: string) {
  const ok = new Map((await everyonesPermissions(db, orgId)).filter(worksInWorkspaces).map((p) => [p.userId, p]));
  const rows = await db.all<{ id: string; name: string; email: string }>(
    `SELECT u.id, u.name, u.email FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id = ? AND om.status = 'active' AND om.user_id != ? ORDER BY lower(u.name)`,
    [orgId, except],
  );
  const selfOk = !by || hasPermission(by, "finance.budgets");
  return rows.filter((r) => ok.has(r.id) && (!by || withinDepartment(by, ok.get(r.id)!.workspaces)) && (selfOk || r.id !== byId));
}

/** Whether a plan's maker is still an active, non-guest member of the company (so the plan isn't orphaned). */
const makerActive = async (db: Db, orgId: string, makerId: string) =>
  !!(await db.first(`SELECT 1 AS x FROM org_members WHERE org_id = ? AND user_id = ? AND status = 'active' AND role != 'guest'`, [orgId, makerId]));

const orgPlans = (db: Db, orgId: string) =>
  db.all<PlanRow>(`SELECT p.id, p.title, p.workspace_id, p.created_by FROM plans p JOIN workspaces w ON w.id = p.workspace_id WHERE w.org_id = ? AND p.state != 'archived' ORDER BY lower(p.title)`, [orgId]);

/**
 * The names a person goes by in a plan: their full name, any name linked to their account on that
 * plan (from an invite), and their first name when nobody else in the company shares it.
 */
async function namesOf(db: Db, orgId: string, planId: string, user: { id: string; name: string }): Promise<Set<string>> {
  const full = user.name.trim().toLowerCase();
  const keys = new Set([full]);
  for (const r of await db.all<{ name_key: string }>(`SELECT name_key FROM plan_people WHERE plan_id = ? AND user_id = ?`, [planId, user.id])) keys.add(r.name_key);
  const first = full.split(/\s+/)[0]!;
  const others = await db.all<{ name: string }>(`SELECT u.name FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id = ? AND om.user_id != ?`, [orgId, user.id]);
  if (first && !others.some((o) => o.name.trim().toLowerCase().split(/\s+/)[0] === first)) keys.add(first);
  return keys;
}

/** Open tasks in each company plan that carry this person's name. */
async function openTasksOf(db: Db, orgId: string, plans: PlanRow[], person: { id: string; name: string }) {
  const out: { planId: string; title: string; taskIds: string[] }[] = [];
  for (const p of plans) {
    const room = await loadRoom(db, p.id);
    if (!room) continue;
    const keys = await namesOf(db, orgId, p.id, person);
    const ids = allTasks(room.plan).filter((t) => keys.has(t.owner?.trim().toLowerCase() ?? "") && t.status !== "done" && t.status !== "skipped").map((t) => t.id);
    if (ids.length) out.push({ planId: p.id, title: p.title, taskIds: ids });
  }
  return out;
}

/** How to write someone as a task owner in a plan: the name the plan already uses for them, else their full name. */
async function nameIn(db: Db, orgId: string, planId: string, person: { id: string; name: string }): Promise<string> {
  const room = await loadRoom(db, planId);
  const keys = await namesOf(db, orgId, planId, person);
  const used = room ? allTasks(room.plan).map((t) => t.owner?.trim()).find((o) => o && keys.has(o.toLowerCase())) : undefined;
  return used ?? person.name;
}

/** Gives someone access to a plan if they don't have it (as an editor). */
async function ensureAccess(db: Db, plan: PlanRow, userId: string, by: string, now: number) {
  const has = await db.first(`SELECT 1 AS x FROM members WHERE workspace_id = ? AND user_id = ? UNION SELECT 1 AS x FROM plan_members WHERE plan_id = ? AND user_id = ? AND (expires_at IS NULL OR expires_at > ?)`, [plan.workspace_id, userId, plan.id, userId, now]);
  if (!has) await db.run(`INSERT INTO plan_members (plan_id, user_id, role, added_by, added_at) VALUES (?, ?, 'editor', ?, ?) ON CONFLICT (plan_id, user_id) DO UPDATE SET role = 'editor', expires_at = NULL`, [plan.id, userId, by, now]);
}

export function registerOffboardRoutes(app: Hono<{ Variables: { user: User } }>, d: OffboardDeps) {
  const { db, clock, rooms } = d;
  const consoleFor = async (orgId: string, user: User) => {
    return consoleOf(db, orgId, user.id);
  };

  // Offboard one person: { dryRun } previews; { transferTo, planOwners? } does it.
  app.post("/api/orgs/:id/offboard/:userId", async (c) => {
    const user = c.get("user");
    const x = await consoleFor(c.req.param("id"), user);
    if (!x) return c.json(d.notFound, 404);
    if (!x.p.set.has("people.offboard")) return c.json({ error: "Your role can't offboard people." }, 403);
    const targetId = c.req.param("userId");
    const target = await db.first<{ name: string; email: string; status: string }>(`SELECT u.name, u.email, om.status FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id = ? AND om.user_id = ?`, [x.org.id, targetId]);
    if (!target) return c.json({ error: "That person isn't in this company." }, 404);
    const now = clock.now();
    // The same limits as a bulk deactivate (not yourself, Owners only by Owners, last Owner, department).
    if (target.status === "active") {
      const check = await planBulk(db, now, x.org.id, user, x.p, "deactivate", [targetId], undefined);
      if (check.skipped.length) return c.json({ error: check.skipped[0]!.reason }, 403);
    } else {
      // Someone already deactivated: the same reach (never the Owner, department, nobody more powerful).
      const held = (await everyonesPermissions(db, x.org.id, true)).find((m) => m.userId === targetId)!;
      const cannot = actOnProblem(x.p, "people.offboard", held);
      if (cannot) return c.json({ error: cannot }, 403);
    }
    const plans = await orgPlans(db, x.org.id);
    // A department-limited holder hands over only what's in their department; the rest is left for an Admin.
    const mine = (planId: string) => withinDepartment(x.p, [plans.find((p) => p.id === planId)!.workspace_id]);
    const allOwned = plans.filter((p) => p.created_by === targetId);
    const allTasks = await openTasksOf(db, x.org.id, plans, { id: targetId, name: target.name });
    const owned = allOwned.filter((p) => mine(p.id));
    const tasks = allTasks.filter((t) => mine(t.planId));
    const wsName = new Map((await db.all<{ id: string; name: string }>(`SELECT id, name FROM workspaces WHERE org_id = ?`, [x.org.id])).map((w) => [w.id, w.name]));
    const leftIds = [...new Set([...allOwned.map((p) => p.id), ...allTasks.map((t) => t.planId)].filter((id) => !mine(id)))];
    const left = leftIds.map((id) => { const p = plans.find((q) => q.id === id)!; return { id, title: p.title, workspace: wsName.get(p.workspace_id) ?? "" }; });
    const planIds = plans.map((p) => p.id);
    const invites = planIds.length ? Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM invites WHERE created_by = ? AND accepted_by IS NULL AND revoked_at IS NULL AND expires_at > ? AND plan_id IN (${planIds.map(() => "?").join(",")})`, [targetId, now, ...planIds]))?.n ?? 0) : 0;
    const orgInvites = Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM org_invites WHERE org_id = ? AND created_by = ? AND accepted_by IS NULL AND revoked_at IS NULL AND expires_at > ?`, [x.org.id, targetId, now]))?.n ?? 0);
    const sessions = Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?`, [targetId, now]))?.n ?? 0);
    const people = await recipients(db, x.org.id, targetId, x.p, user.id);
    const b = await c.req.json<{ dryRun?: unknown; transferTo?: unknown; planOwners?: unknown }>().catch(() => null);
    const summary = {
      person: { id: targetId, name: target.name, email: target.email, status: target.status },
      sessions, invites: invites + orgInvites,
      plans: owned.map((p) => ({ id: p.id, title: p.title })),
      tasks: tasks.map((t) => ({ planId: t.planId, title: t.title, count: t.taskIds.length })),
      recipients: people.map((p) => ({ id: p.id, name: p.name })),
      /** Plans and tasks outside the offboarder's department: untouched, for an Admin to hand over. */
      leftForAdmin: left,
    };
    if (b?.dryRun === true) return c.json({ dryRun: true, ...summary });

    const to = people.find((p) => p.id === b?.transferTo);
    if ((owned.length || tasks.length) && !to) return c.json({ error: "Choose who takes over their work." }, 400);
    const perPlan = b?.planOwners && typeof b.planOwners === "object" ? (b.planOwners as Record<string, unknown>) : {};
    // A plan named for someone who can't take it (yourself, without finance.budgets): refused, not quietly moved to `to`.
    if (owned.some((p) => perPlan[p.id] !== undefined && !people.some((r) => r.id === perPlan[p.id]))) return c.json({ error: "Choose who takes over each plan from the list." }, 400);
    const ownerFor = (planId: string) => people.find((p) => p.id === perPlan[planId]) ?? to!;

    // 1. Access ends and every device is signed out; open plans close for them.
    await db.run(`UPDATE org_members SET status = 'deactivated', deactivated_at = COALESCE(deactivated_at, ?) WHERE org_id = ? AND user_id = ?`, [now, x.org.id, targetId]);
    await syncAccess(db, x.org.id, targetId);
    const ended = await endAllSessions(db, targetId);
    for (const p of plans) await rooms.kick(p.id, targetId);
    // 2. Their plans get a new owner, who can open them.
    const handed: Record<string, { plans: number; tasks: number }> = {};
    const tally = (id: string, k: "plans" | "tasks", n: number) => { handed[id] = { plans: 0, tasks: 0, ...handed[id] }; handed[id]![k] += n; };
    for (const p of owned) {
      const owner = ownerFor(p.id);
      await db.run(`UPDATE plans SET created_by = ? WHERE id = ?`, [owner.id, p.id]);
      await ensureAccess(db, p, owner.id, user.id, now);
      // The maker sees the budget: open connections reconnect with the new owner's (and everyone's) access.
      await rooms.kickAll(p.id);
      tally(owner.id, "plans", 1);
    }
    // 3. Their open tasks carry the new person's name (as live edits, so open screens update).
    for (const t of tasks) {
      const owner = ownerFor(t.planId);
      const written = await nameIn(db, x.org.id, t.planId, owner);
      for (const taskId of t.taskIds) {
        await rooms.apply(t.planId, { opId: `offboard-${crypto.randomUUID().slice(0, 12)}`, clientId: "offboard", op: { kind: "setField", taskId, field: "owner", value: written } }, { userId: user.id, name: user.name });
      }
      await ensureAccess(db, plans.find((p) => p.id === t.planId)!, owner.id, user.id, now);
      tally(owner.id, "tasks", t.taskIds.length);
    }
    // 4. Invites they sent stop working.
    if (planIds.length) await db.run(`UPDATE invites SET revoked_at = ? WHERE created_by = ? AND accepted_by IS NULL AND revoked_at IS NULL AND plan_id IN (${planIds.map(() => "?").join(",")})`, [now, targetId, ...planIds]);
    await db.run(`UPDATE org_invites SET revoked_at = ? WHERE org_id = ? AND created_by = ? AND accepted_by IS NULL AND revoked_at IS NULL`, [now, x.org.id, targetId]);
    if (planIds.length) await db.run(`UPDATE share_links SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL AND plan_id IN (${planIds.map(() => "?").join(",")})`, [now, targetId, ...planIds]);
    for (const [id, n] of Object.entries(handed)) {
      const parts = [n.plans ? `${n.plans} ${n.plans === 1 ? "plan" : "plans"}` : "", n.tasks ? `${n.tasks} open ${n.tasks === 1 ? "task" : "tasks"}` : ""].filter(Boolean).join(" and ");
      await notify(db, now, { userId: id, kind: "assigned", text: `You now have ${parts} from ${target.name}`, link: "/" }, user.id);
    }
    await notify(db, now, { userId: targetId, kind: "company", text: `Your access to ${x.org.name}'s plans has ended`, link: "/" }, user.id);
    await audit(db, now, x.org.id, { id: user.id, name: user.name }, "person.offboarded", target.email, { signedOut: ended, plans: owned.length, tasks: tasks.reduce((n, t) => n + t.taskIds.length, 0), invites: summary.invites, to: Object.keys(handed).map((id) => people.find((p) => p.id === id)!.email) });
    // Who is active decides company rates on plans (as a bulk deactivate): open plans with money reload.
    if (await hasWages(db, x.org.id)) await wagesChanged(db, x.org.id);
    return c.json({ done: true, ...summary, sessions: ended });
  });

  // Plans whose maker has left the company or been deactivated.
  app.get("/api/orgs/:id/orphans", async (c) => {
    const user = c.get("user");
    const x = await consoleFor(c.req.param("id"), user);
    if (!x) return c.json(d.notFound, 404);
    if (!x.p.set.has("plans.manageAll")) return c.json({ error: "Your role can't recover orphaned plans." }, 403);
    const rows = await db.all<{ id: string; title: string; workspace: string; workspace_id: string; maker: string | null }>(
      `SELECT p.id, p.title, w.name AS workspace, p.workspace_id, u.name AS maker FROM plans p JOIN workspaces w ON w.id = p.workspace_id LEFT JOIN users u ON u.id = p.created_by
       WHERE w.org_id = ? AND p.state != 'archived' AND NOT EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = w.org_id AND om.user_id = p.created_by AND om.status = 'active' AND om.role != 'guest')
       ORDER BY lower(p.title)`,
      [x.org.id],
    );
    // A department-limited holder sees only their department's orphans and people.
    const plans = rows.filter((r) => withinDepartment(x.p, [r.workspace_id])).map(({ workspace_id: _w, ...r }) => r);
    return c.json({ plans, recipients: (await recipients(db, x.org.id, "", x.p, user.id)).map((p) => ({ id: p.id, name: p.name })) });
  });

  app.post("/api/orgs/:id/plans/:planId/owner", async (c) => {
    const user = c.get("user");
    const x = await consoleFor(c.req.param("id"), user);
    if (!x) return c.json(d.notFound, 404);
    if (!x.p.set.has("plans.manageAll")) return c.json({ error: "Your role can't change plan owners." }, 403);
    const plan = (await orgPlans(db, x.org.id)).find((p) => p.id === c.req.param("planId"));
    if (!plan) return c.json({ error: "That plan isn't in this company." }, 404);
    if (!hasPermission(x.p, "plans.manageAll", { workspaces: [plan.workspace_id] })) return c.json({ error: "Outside your department's workspaces." }, 403);
    // Only orphaned plans: a plan whose maker is still here isn't anyone else's to hand out (its maker sees its budget).
    if (await makerActive(db, x.org.id, plan.created_by)) return c.json({ error: "This plan's maker is still in the company. Only orphaned plans get a new owner here." }, 409);
    const b = await c.req.json<{ userId?: unknown }>().catch(() => null);
    if (b?.userId === user.id && !hasPermission(x.p, "finance.budgets")) return c.json({ error: "You can't make yourself the owner: the owner sees the plan's budget. Choose someone else." }, 403);
    const owner = (await recipients(db, x.org.id, "", x.p, user.id)).find((p) => p.id === b?.userId);
    if (!owner) return c.json({ error: "Choose someone in the company." }, 400);
    const now = clock.now();
    await db.run(`UPDATE plans SET created_by = ? WHERE id = ?`, [owner.id, plan.id]);
    await ensureAccess(db, plan, owner.id, user.id, now);
    // The maker sees the budget: the former owner's open connections must stop getting money now.
    await rooms.kickAll(plan.id);
    await notify(db, now, { userId: owner.id, planId: plan.id, kind: "assigned", text: `You now own ${plan.title}`, link: `/p/${plan.id}` }, user.id);
    await audit(db, now, x.org.id, { id: user.id, name: user.name }, "plan.owner_changed", plan.title, { to: owner.email });
    return c.json({ ok: true });
  });

  // What changing the rules would mean, before saving: who can invite outsiders and download plan
  // files before and after, and how many outside guests have access now.
  app.get("/api/orgs/:id/settings/preview", async (c) => {
    const x = await consoleFor(c.req.param("id"), c.get("user"));
    if (!x) return c.json(d.notFound, 404);
    const preset = c.req.query("preset") ?? "";
    if (!(preset in RULE_PRESETS)) return c.json({ error: "Choose Standard, Strict or Open." }, 400);
    const everyone = await everyonesPermissions(db, x.org.id);
    const count = (ok: (p: Perms) => boolean) => everyone.filter(ok).length;
    // Counted where they hold it at all (a department-limited holder, in their department).
    const companyWide = (p: Perms) => p.set.has("plans.manageAll");
    const manager = (p: Perms) => companyWide(p) || ROLE_WORKSPACES[p.role] === "manageAll" || ROLE_WORKSPACES[p.role] === "manageOwn";
    const inviters = (rule: string) => count((p) => p.set.has("share.outside") && (rule === "admins" ? companyWide(p) : rule === "managers" ? manager(p) : worksInWorkspaces(p)));
    const exporters = (rule: string) => count((p) => p.set.has("share.download") && (rule === "admins" ? companyWide(p) : true));
    const now = clock.now();
    const guests = Number((await db.first<{ n: number }>(
      `SELECT COUNT(DISTINCT pm.user_id) AS n FROM plan_members pm JOIN plans p ON p.id = pm.plan_id JOIN workspaces w ON w.id = p.workspace_id
       WHERE w.org_id = ? AND (pm.expires_at IS NULL OR pm.expires_at > ?) AND NOT EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = w.org_id AND om.user_id = pm.user_id AND om.status = 'active' AND om.role != 'guest')`,
      [x.org.id, now],
    ))?.n ?? 0);
    const before = rulesOf(x.org.settings);
    const after = { preset: preset as RulePreset, ...RULE_PRESETS[preset as RulePreset] };
    return c.json({
      before, after, guestsNow: guests,
      inviters: { before: inviters(before.outsideInvites), after: inviters(after.outsideInvites) },
      exporters: { before: exporters(before.exports), after: exporters(after.exports) },
    });
  });
}

/**
 * Plan requests: in a company workspace, people who hold "Request a new company plan" but not
 * "Create company plans freely" make the plan as usual and it is saved as a request instead. Holders
 * of "Approve or deny plan requests" for that workspace (within their department when limited) are
 * told, preview it, and approve (the plan is made with the requester as its maker) or deny with a
 * reason. The requester is told either way. Decisions are audited (titles and names only).
 */
import type { Hono } from "hono";
import { withoutMoney, type Plan } from "@rakuplan/shared";
import type { Clock, Db, User } from "./ports";
import { audit, orgOf } from "./orgs";
import { everyonesPermissions, hasPermission, permissionsOf, type Perms } from "./permissions";
import { notify } from "./notify";
import { recordActivity } from "./activity";

/** The workspace a plan is checked against (its work week and members). */
export interface ImportWorkspace { workspace_id: string; work_week: string; org_id: string | null }

type Checked = { workspace: ImportWorkspace; preview: { moderation: { verdict: string } }; plan: { title: string } };
type CheckError = { error: { error: string } & Record<string, unknown> };

export interface PlanRequestDeps<C extends Checked> {
  db: Db;
  clock: Clock;
  /** The import checks, as `user` adding `text` to the workspace. */
  check: (user: User, workspace: ImportWorkspace, text: string) => Promise<C | CheckError>;
  previewOf: (r: C) => unknown;
  save: (user: User, r: C) => Promise<{ id: string; state: string }>;
}

interface RequestRow {
  id: string; org_id: string; workspace_id: string; title: string; text: string; note: string | null; requested_by: string; status: "pending" | "approved" | "denied";
  decided_by: string | null; reason: string | null; plan_id: string | null; created_at: number; decided_at: number | null;
  requester_name: string; decider_name: string | null; workspace_name: string;
}
const ROW_SQL = `SELECT r.*, u.name AS requester_name, d.name AS decider_name, w.name AS workspace_name FROM plan_requests r
  JOIN users u ON u.id = r.requested_by LEFT JOIN users d ON d.id = r.decided_by JOIN workspaces w ON w.id = r.workspace_id`;

const MAX_PENDING = 20;
const clean = (v: unknown, max: number) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "");

export function registerPlanRequestRoutes<C extends Checked>(app: Hono<{ Variables: { user: User } }>, d: PlanRequestDeps<C>) {
  const { db, clock } = d;
  const notFound = { error: "This request doesn't exist or you can't see it." };
  /** Approves plans for this workspace (sees its requests). */
  const approves = (p: Perms | null, r: { workspace_id: string }) => hasPermission(p, "plans.approve", { workspaces: [r.workspace_id] });
  /** May decide this request: an approver for its workspace, and not the person who asked (four-eyes). */
  const mayDecide = (p: Perms | null, r: { workspace_id: string; requested_by: string }, userId: string) => approves(p, r) && r.requested_by !== userId;
  const shape = (r: RequestRow, p: Perms | null, userId: string) => ({
    id: r.id, orgId: r.org_id, workspaceId: r.workspace_id, workspaceName: r.workspace_name, title: r.title, note: r.note,
    requester: { id: r.requested_by, name: r.requester_name }, status: r.status, decidedBy: r.decider_name, reason: r.reason, planId: r.plan_id,
    createdAt: Number(r.created_at), decidedAt: r.decided_at === null ? null : Number(r.decided_at), mayDecide: r.status === "pending" && mayDecide(p, r, userId),
  });
  /** The request and the person's permissions there, when they may see it (its requester, or an approver for its workspace). */
  const visible = async (rid: string, userId: string) => {
    const r = await db.first<RequestRow>(`${ROW_SQL} WHERE r.id = ?`, [rid]);
    if (!r) return null;
    const p = await permissionsOf(db, r.org_id, userId);
    return r.requested_by === userId || approves(p, r) ? { r, p } : null;
  };
  /** The workspace as the plan would be checked in it. */
  const workspaceOf = (id: string) => db.first<ImportWorkspace>(`SELECT id AS workspace_id, work_week, org_id FROM workspaces WHERE id = ?`, [id]);
  const userOf = (id: string) => db.first<User>(`SELECT id, name, email FROM users WHERE id = ?`, [id]);

  app.post("/api/workspaces/:ws/plan-requests", async (c) => {
    const user = c.get("user");
    const wsId = c.req.param("ws");
    const member = await db.first<{ org_id: string | null }>(`SELECT w.org_id FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? AND m.workspace_id = ?`, [user.id, wsId]);
    if (!member) return c.json({ error: "That workspace doesn't exist or you aren't in it." }, 404);
    if (!member.org_id) return c.json({ error: "Plans in your own workspace don't need approval. Save the plan instead." }, 400);
    const p = await permissionsOf(db, member.org_id, user.id);
    if (!hasPermission(p, "plans.request", { workspaces: [wsId] })) return c.json({ error: "Your role can't ask for plans in this workspace." }, 403);
    const b = await c.req.json<{ text?: unknown; title?: unknown; note?: unknown }>().catch(() => null);
    if (!b || typeof b.text !== "string" || !b.text.trim()) return c.json({ error: "Send the plan as text." }, 400);
    if (b.text.length > 1_000_000) return c.json({ error: "This text is too long (over 1,000,000 characters)." }, 413);
    const tooMany = { error: `You have ${MAX_PENDING} requests waiting. Wait for a decision on some first.` };
    const pendingSql = `SELECT COUNT(*) FROM plan_requests WHERE requested_by = ? AND org_id = ? AND status = 'pending'`;
    if (Number((await db.first<{ n: number }>(pendingSql.replace("COUNT(*)", "COUNT(*) AS n"), [user.id, member.org_id]))?.n ?? 0) >= MAX_PENDING) return c.json(tooMany, 429);
    const checked = await d.check(user, (await workspaceOf(wsId))!, b.text);
    if ("error" in checked) return c.json(checked.error, 422);
    // The title is always the plan's own (checked and moderated with the text), never a separate field.
    const title = checked.plan.title;
    const note = clean(b.note, 500) || null;
    const id = crypto.randomUUID();
    const now = clock.now();
    // The cap is checked again in the insert itself, so requests sent at once can't pass it together.
    const added = await db.run(
      `INSERT INTO plan_requests (id, org_id, workspace_id, title, text, note, requested_by, status, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ? WHERE (${pendingSql}) < ?`,
      [id, member.org_id, wsId, title, b.text, note, user.id, now, user.id, member.org_id, MAX_PENDING],
    );
    if (!changed(added)) return c.json(tooMany, 429);
    for (const a of await everyonesPermissions(db, member.org_id)) {
      if (approves(a, { workspace_id: wsId })) await notify(db, now, { userId: a.userId, kind: "plan-request", text: `${user.name} asked for a plan: ${title}`, link: `/plan-requests/${id}` }, user.id);
    }
    return c.json({ id, status: "pending" }, 201);
  });

  // Approvers: the requests waiting for them (their department's, when limited). Everyone: their own.
  app.get("/api/orgs/:id/plan-requests", async (c) => {
    const user = c.get("user");
    const orgId = c.req.param("id");
    const p = (await orgOf(db, orgId)) ? await permissionsOf(db, orgId, user.id) : null;
    if (!p) return c.json({ error: "This company doesn't exist or you aren't in it." }, 404);
    // Pending ones in the approver's scope (every workspace, or their department's), plus their own.
    const scope = !p.set.has("plans.approve") ? null : p.limitedToDepartment ? p.workspaces : "all";
    const inScope = scope === null ? "0" : scope === "all" ? "1" : scope.length ? `r.workspace_id IN (${scope.map(() => "?").join(", ")})` : "0";
    const rows = await db.all<RequestRow>(
      `${ROW_SQL} WHERE r.org_id = ? AND (r.requested_by = ? OR (r.status = 'pending' AND ${inScope})) ORDER BY r.created_at DESC, r.rowid DESC LIMIT 100`,
      [orgId, user.id, ...(Array.isArray(scope) ? scope : [])],
    );
    const requests = rows.filter((r) => r.requested_by === user.id || approves(p, r)).map((r) => shape(r, p, user.id));
    return c.json({ canApprove: p.set.has("plans.approve"), requests });
  });

  app.get("/api/plan-requests/:rid", async (c) => {
    const v = await visible(c.req.param("rid"), c.get("user").id);
    return v ? c.json({ ...shape(v.r, v.p, c.get("user").id), orgName: (await orgOf(db, v.r.org_id))?.name ?? "" }) : c.json(notFound, 404);
  });

  // The plan as it would be made (the same preview the New plan screen shows), checked as its requester.
  app.get("/api/plan-requests/:rid/preview", async (c) => {
    const v = await visible(c.req.param("rid"), c.get("user").id);
    if (!v) return c.json(notFound, 404);
    const [requester, ws] = [await userOf(v.r.requested_by), await workspaceOf(v.r.workspace_id)];
    if (!requester || !ws) return c.json(notFound, 404);
    const checked = await d.check(requester, ws, v.r.text);
    if ("error" in checked) return c.json(checked.error, 422);
    const preview = d.previewOf(checked) as { plan: Plan };
    // Costs typed into a request: its requester and `finance.budgets` holders see them; other approvers
    // get the plan without money (the costs are kept and saved if it's approved). Requests carry no rates.
    const seesMoney = v.r.requested_by === c.get("user").id || hasPermission(v.p, "finance.budgets");
    return c.json(seesMoney ? preview : { ...preview, plan: withoutMoney(preview.plan) });
  });

  app.post("/api/plan-requests/:rid", async (c) => {
    const user = c.get("user");
    const v = await visible(c.req.param("rid"), user.id);
    if (!v) return c.json(notFound, 404);
    const { r } = v;
    if (r.requested_by === user.id) return c.json({ error: "Someone else needs to approve your request." }, 403);
    if (!mayDecide(v.p, r, user.id)) return c.json({ error: "Your role can't approve or deny plan requests here." }, 403);
    if (r.status !== "pending") return c.json({ error: `This request was already ${r.status === "approved" ? "approved" : "turned down"}${r.decider_name ? ` by ${r.decider_name}` : ""}.` }, 409);
    const b = await c.req.json<{ decision?: unknown; reason?: unknown }>().catch(() => null);
    const reason = clean(b?.reason, 500);
    const now = clock.now();
    const actor = { id: user.id, name: user.name };
    if (b?.decision === "deny") {
      if (!reason) return c.json({ error: "Say why, so they know what to change." }, 400);
      const done = await db.run(`UPDATE plan_requests SET status = 'denied', decided_by = ?, reason = ?, decided_at = ? WHERE id = ? AND status = 'pending'`, [user.id, reason, now, r.id]);
      if (!changed(done)) return c.json({ error: "Someone decided this request just now." }, 409);
      await notify(db, now, { userId: r.requested_by, kind: "plan-request", text: `${user.name} turned down your plan request: ${r.title}. Reason: ${reason}`, link: `/plan-requests/${r.id}` }, user.id);
      await audit(db, now, r.org_id, actor, "plan.request.denied", r.title, { requester: r.requester_name, workspace: r.workspace_name });
      return c.json({ status: "denied" });
    }
    if (b?.decision !== "approve") return c.json({ error: "Choose approve or deny." }, 400);
    const requester = await userOf(r.requested_by);
    const role = await db.first<{ role: string }>(`SELECT role FROM members WHERE workspace_id = ? AND user_id = ?`, [r.workspace_id, r.requested_by]);
    const ws = await workspaceOf(r.workspace_id);
    if (!requester || !role || !ws || !(await permissionsOf(db, r.org_id, r.requested_by))) return c.json({ error: `${r.requester_name} is no longer in this workspace. Deny the request instead.` }, 409);
    // The requester's own permission to ask isn't checked again: the approver's decision is enough.
    const checked = await d.check(requester, ws, r.text);
    if ("error" in checked) return c.json(checked.error, 422);
    // Claim the request first, so two approvers can't both make the plan.
    if (!changed(await db.run(`UPDATE plan_requests SET status = 'approved', decided_by = ?, reason = ?, decided_at = ? WHERE id = ? AND status = 'pending'`, [user.id, reason || null, now, r.id]))) return c.json({ error: "Someone decided this request just now." }, 409);
    const { id: planId } = await d.save(requester, checked);
    // The requester manages their plan, even when the workspace only lets them view (they are its maker).
    if (role.role === "viewer") await db.run(`INSERT INTO plan_members (plan_id, user_id, role, added_by, added_at) VALUES (?, ?, 'editor', ?, ?) ON CONFLICT (plan_id, user_id) DO NOTHING`, [planId, requester.id, user.id, now]);
    await db.run(`UPDATE plan_requests SET plan_id = ? WHERE id = ?`, [planId, r.id]);
    await recordActivity(db, planId, user, { kind: "plan", summary: `${user.name} approved ${r.requester_name}'s request for this plan` }, now);
    await notify(db, now, { userId: r.requested_by, planId, kind: "plan-request", text: `${user.name} approved your plan request: ${r.title}`, link: `/p/${planId}` }, user.id);
    await audit(db, now, r.org_id, actor, "plan.request.approved", r.title, { requester: r.requester_name, workspace: r.workspace_name });
    return c.json({ status: "approved", planId });
  });
}

const changed = (res: { changes: number }) => Number(res.changes) > 0;

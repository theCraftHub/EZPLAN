/**
 * The admin console's People and Licenses (step L3a): everyone in a company and their open
 * invites in one list; changes to many people at once, always previewed first (the dry run) and
 * undoable for 24 hours; one person's details; signing someone out everywhere; extra workspaces
 * (for example one per department).
 */
import type { Hono } from "hono";
import { BRAND } from "@rakuplan/shared";
import type { Clock, Db, SqlStatement, User } from "./ports";
import { INVITE_DAYS } from "./invites";
import { endAllSessions, randomToken, sha256 } from "./sessions";
import { notify } from "./notify";
import { effectivePermissions, isPermissionKey, type PermissionKey } from "@rakuplan/shared";
import { departmentBudgetWarning } from "./budgetAccess";
import { audit, ORG_ROLE_WORD, ORG_ROLES, orgOf, seatsTaken, syncAccess, usesSeat, type OrgRole } from "./orgs";
import { actOnProblem, assignProblem, changeProblem, consoleOf, everyonesPermissions, hasPermission, withinDepartment, type Perms } from "./permissions";
import { hasWages, rateOf, rateWord, storedRate, wagesChanged } from "./wages";

export const UNDO_HOURS = 24;
export const INACTIVE_DAYS = 60;
const DAY = 86_400_000;

export interface PersonEntry {
  /** A user id, or `invite:<id>` for someone invited who hasn't joined yet. */
  id: string;
  kind: "person" | "invite";
  name: string;
  email: string;
  role: OrgRole;
  /** A custom role in place of the role's defaults (its name and id), if any. */
  customRole: string | null;
  customRoleId: string | null;
  /** Permissions added to or removed from their defaults. */
  added: string[];
  removed: string[];
  status: "active" | "invited" | "expired" | "deactivated";
  department: string | null;
  workspaces: string[];
  source: string;
  joinedAt: number | null;
  lastActiveAt: number | null;
  /** Whether this entry holds a seat now. */
  seat: boolean;
  /** Their company hourly rate (or the one their invite carries): only in lists for `finance.wages` holders. */
  hourlyRate?: number | null;
}

type MemberRow = { user_id: string; name: string; email: string; role: OrgRole; added: string; removed: string; custom_name: string | null; custom_role: string | null; status: "active" | "deactivated"; department: string | null; workspaces: string; source: string; joined_at: number; last_active_at: number | null; deactivated_at: number | null; hourly_rate: number | null };
type InviteRow = { id: string; email: string; name: string | null; role: OrgRole; added: string; department: string | null; workspace_id: string | null; created_at: number; expires_at: number; revoked_at: number | null; hourly_rate: number | null };

const list = (json: string | null | undefined): string[] => { try { const v = JSON.parse(json || "[]") as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; } };

/** Everyone and their open invites. `o.rates`: include hourly rates (only for `finance.wages` holders). */
export async function peopleOf(db: Db, orgId: string, now: number, o: { rates?: boolean } = {}): Promise<PersonEntry[]> {
  const members = await db.all<MemberRow>(`SELECT om.*, u.name, u.email, r.name AS custom_name FROM org_members om JOIN users u ON u.id = om.user_id LEFT JOIN org_roles r ON r.id = om.custom_role WHERE om.org_id = ? ORDER BY lower(u.name)`, [orgId]);
  const joined = new Set(members.filter((m) => m.status === "active").map((m) => m.email.toLowerCase()));
  const invites = await db.all<InviteRow>(`SELECT * FROM org_invites WHERE org_id = ? AND accepted_by IS NULL AND revoked_at IS NULL ORDER BY created_at`, [orgId]);
  const out: PersonEntry[] = members.map((m) => ({
    id: m.user_id, kind: "person", name: m.name, email: m.email, role: m.role, customRole: m.custom_name, customRoleId: m.custom_name ? m.custom_role : null, added: list(m.added), removed: list(m.removed), status: m.status,
    department: m.department, workspaces: JSON.parse(m.workspaces) as string[], source: m.source,
    joinedAt: Number(m.joined_at), lastActiveAt: m.last_active_at === null ? null : Number(m.last_active_at),
    seat: m.status === "active" && usesSeat(m.role),
    ...(o.rates ? { hourlyRate: storedRate(m.hourly_rate) } : {}),
  }));
  const seenInvite = new Set<string>();
  for (const i of [...invites].reverse()) { // newest invite per address wins
    const email = i.email.toLowerCase();
    if (joined.has(email) || seenInvite.has(email)) continue;
    seenInvite.add(email);
    const live = Number(i.expires_at) > now;
    out.push({
      id: `invite:${i.id}`, kind: "invite", name: i.name ?? i.email, email: i.email, role: i.role, customRole: null, customRoleId: null, added: list(i.added), removed: [], status: live ? "invited" : "expired",
      department: i.department, workspaces: i.workspace_id ? [i.workspace_id] : [], source: "invite",
      joinedAt: null, lastActiveAt: null, seat: live && usesSeat(i.role),
      ...(o.rates ? { hourlyRate: storedRate(i.hourly_rate) } : {}),
    });
  }
  return out;
}

/** Active people holding a seat who haven't used the app in 60 days (never the Owner). */
export const reclaimable = (people: PersonEntry[], now: number) =>
  people.filter((p) => p.kind === "person" && p.seat && p.role !== "owner" && (p.lastActiveAt ?? p.joinedAt ?? now) < now - INACTIVE_DAYS * DAY);

// ---------------------------------------------------------------- changes to many people at once

export const BULK_ACTIONS = ["role", "department", "workspace", "deactivate", "reactivate", "resend", "cancel", "rate"] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];
export interface BulkChange { id: string; name: string; email: string; from: string; to: string }
export interface BulkSkip { id: string; name: string; email: string; reason: string }
// A "rate" batch keeps only who and their rate before (`hourly_rate`): undo puts back just that.
type Snapshot =
  | { kind: "person"; userId: string; role: OrgRole; status: string; department: string | null; workspaces: string; deactivated_at: number | null; added?: string; removed?: string; custom_role?: string | null; hourly_rate?: number | null }
  | { kind: "invite"; id: string; role: OrgRole; department: string | null; workspace_id: string | null; revoked_at: number | null; expires_at: number; added?: string; hourly_rate?: number | null };

export interface BulkDeps {
  db: Db; clock: Clock; siteOrigin: string; email: (to: string, subject: string, text: string) => Promise<void>;
}

/** The permission each bulk action needs (checked for the actor, and per person for department limits). */
export const BULK_NEEDS: Record<BulkAction, { key: PermissionKey; resend?: true }> = {
  role: { key: "people.edit" }, department: { key: "people.edit" }, workspace: { key: "people.edit" },
  deactivate: { key: "people.offboard" }, reactivate: { key: "people.offboard" },
  resend: { key: "people.invite", resend: true }, cancel: { key: "people.invite" },
  // Wages are company-wide (never limited to a department) and reach everyone, the Owner included.
  rate: { key: "finance.wages" },
};
/** Whether someone may use a bulk action at all (department limits are checked per person). */
const mayBulk = (p: Perms, action: BulkAction) => p.set.has(BULK_NEEDS[action].key) && (BULK_NEEDS[action].resend || BULK_NEEDS[action].key !== "people.invite" || !p.resendOnly);

const statusWord = (p: PersonEntry) => ({ active: "Active", invited: "Invited", expired: "Invite expired", deactivated: "Deactivated" })[p.status];

/** Works out what one bulk action would do to each chosen entry; changes nothing. */
export async function planBulk(db: Db, now: number, orgId: string, actor: User, actorP: Perms, action: BulkAction, ids: string[], value: string | undefined, rate: number | null = null) {
  const org = (await orgOf(db, orgId))!;
  const people = await peopleOf(db, orgId, now, { rates: action === "rate" });
  const byId = new Map(people.map((p) => [p.id, p]));
  const wsNames = new Map((await db.all<{ id: string; name: string }>(`SELECT id, name FROM workspaces WHERE org_id = ?`, [orgId])).map((w) => [w.id, w.name]));
  const perms = new Map((await everyonesPermissions(db, orgId, true)).map((m) => [m.userId, m]));
  const holds = (p: PersonEntry) => perms.get(p.id)?.set ?? effectivePermissions({ role: p.role, added: p.added });
  const owners = people.filter((p) => p.kind === "person" && p.status === "active" && holds(p).has("own")).map((p) => p.id);
  const need = BULK_NEEDS[action];
  let seatsLeft = Number(org.seats) - (await seatsTaken(db, orgId, now));
  const changes: BulkChange[] = [];
  const skipped: BulkSkip[] = [];
  const touched: PersonEntry[] = [];
  for (const id of [...new Set(ids)].slice(0, 5000)) {
    const p = byId.get(id);
    if (!p) { skipped.push({ id, name: "Unknown", email: "", reason: "Not in this company." }); continue; }
    const skip = (reason: string) => skipped.push({ id, name: p.name, email: p.email, reason });
    const change = (from: string, to: string) => { changes.push({ id, name: p.name, email: p.email, from, to }); touched.push(p); };
    if (action === "rate") {
      // Anyone in the company, joined or invited: the rate is theirs, not a permission.
      if (!hasPermission(actorP, "finance.wages")) { skip("Only people with wage access can set wages."); continue; }
      const was = p.hourlyRate ?? null;
      if (was === rate) { skip(rate === null ? "Has no rate." : "Already has that rate."); continue; }
      change(rateWord(was), rateWord(rate));
      continue;
    }
    if (action === "resend" || action === "cancel") {
      if (p.kind !== "invite") { skip("Already joined."); continue; }
    } else if (p.kind === "invite" && (action === "deactivate" || action === "reactivate")) { skip("Hasn't joined yet. Cancel the invite instead."); continue; }
    if (p.id === actor.id && (action === "role" || action === "deactivate")) { skip("That's you. Ask another Owner or Admin."); continue; }
    // Never the Owner (unless you are), only within your department when limited, nobody more powerful.
    const cannot = actOnProblem(actorP, need.key, { workspaces: p.workspaces, set: holds(p) }, need.resend ? { resend: true } : undefined);
    if (cannot) { skip(cannot); continue; }
    const freesSeat = p.seat;
    switch (action) {
      case "role": {
        const to = value as OrgRole;
        if (p.role === to) { skip(`Already ${ORG_ROLE_WORD[to]}.`); continue; }
        const cur = perms.get(p.id);
        const cant = p.kind === "invite" || !cur
          ? assignProblem(actorP, to, to === "guest" ? [] : p.added.filter(isPermissionKey))
          : await changeProblem(db, orgId, { ...actorP, userId: actor.id }, { userId: p.id, role: p.role, set: cur.set, workspaces: p.workspaces }, { role: to, custom: null, added: to === "guest" ? [] : cur.added, removed: to === "guest" ? [] : cur.removed });
        if (cant) { skip(cant); continue; }
        if (holds(p).has("own") && owners.length - touched.filter((t) => holds(t).has("own")).length <= 1) { skip("The company needs at least one Owner."); continue; }
        if (!p.seat && usesSeat(to) && p.status !== "deactivated" && p.status !== "expired") {
          if (seatsLeft <= 0) { skip("No seats left. Add seats in Licenses, or free one."); continue; }
          seatsLeft--;
        }
        if (p.seat && !usesSeat(to)) seatsLeft++;
        change(ORG_ROLE_WORD[p.role], ORG_ROLE_WORD[to]);
        break;
      }
      case "department": {
        const to = (value ?? "").trim().slice(0, 60);
        if ((p.department ?? "") === to) { skip(to ? `Already in ${to}.` : "Has no department."); continue; }
        change(p.department ?? "No department", to || "No department");
        break;
      }
      case "workspace": {
        if (!value || !wsNames.has(value)) { skip("Choose one of the company's workspaces."); continue; }
        // A department-limited holder can't move people (and what they hold) out of their department.
        if (!withinDepartment(actorP, [value])) { skip("Outside your department's workspaces."); continue; }
        if (p.workspaces.length === 1 && p.workspaces[0] === value) { skip(`Already in ${wsNames.get(value)}.`); continue; }
        change(p.workspaces.map((w) => wsNames.get(w) ?? "?").join(", ") || "No workspace", wsNames.get(value)!);
        break;
      }
      case "deactivate": {
        if (p.status === "deactivated") { skip("Already deactivated."); continue; }
        if (holds(p).has("own") && owners.length - touched.filter((t) => holds(t).has("own")).length <= 1) { skip("The company needs at least one Owner."); continue; }
        if (freesSeat) seatsLeft++;
        change(statusWord(p), "Deactivated");
        break;
      }
      case "reactivate": {
        if (p.status === "active") { skip("Already active."); continue; }
        if (usesSeat(p.role)) {
          if (seatsLeft <= 0) { skip("No seats left. Add seats in Licenses, or free one."); continue; }
          seatsLeft--;
        }
        change("Deactivated", "Active");
        break;
      }
      case "resend": {
        if (p.status === "expired" && usesSeat(p.role)) {
          if (seatsLeft <= 0) { skip("No seats left. Add seats in Licenses, or free one."); continue; }
          seatsLeft--;
        }
        change(statusWord(p), `New link, valid ${INVITE_DAYS} days`);
        break;
      }
      case "cancel": {
        if (freesSeat) seatsLeft++;
        change(statusWord(p), "Invite cancelled");
        break;
      }
    }
  }
  return { org, changes, skipped, touched, wsNames };
}

async function snapshot(db: Db, orgId: string, p: PersonEntry): Promise<Snapshot> {
  if (p.kind === "person") {
    const m = (await db.first<{ role: OrgRole; status: string; department: string | null; workspaces: string; deactivated_at: number | null; added: string; removed: string; custom_role: string | null }>(`SELECT role, status, department, workspaces, deactivated_at, added, removed, custom_role FROM org_members WHERE org_id = ? AND user_id = ?`, [orgId, p.id]))!;
    return { kind: "person", userId: p.id, role: m.role, status: m.status, department: m.department, workspaces: m.workspaces, deactivated_at: m.deactivated_at === null ? null : Number(m.deactivated_at), added: m.added, removed: m.removed, custom_role: m.custom_role };
  }
  const i = (await db.first<{ role: OrgRole; department: string | null; workspace_id: string | null; revoked_at: number | null; expires_at: number; added: string }>(`SELECT role, department, workspace_id, revoked_at, expires_at, added FROM org_invites WHERE id = ?`, [p.id.slice(7)]))!;
  return { kind: "invite", id: p.id.slice(7), role: i.role, department: i.department, workspace_id: i.workspace_id, revoked_at: i.revoked_at === null ? null : Number(i.revoked_at), expires_at: Number(i.expires_at), added: i.added };
}

/**
 * Sets many rates in a few statements: grouped by rate (a bulk change has one; its undo usually a
 * few), 90 ids per statement (bound-parameter limits), all in one batch. Used invites only.
 */
async function setRates(db: Db, orgId: string, items: { kind: "person" | "invite"; id: string; rate: number | null }[]) {
  const groups = new Map<string, { kind: "person" | "invite"; rate: number | null; ids: string[] }>();
  for (const it of items) {
    const key = `${it.kind}:${it.rate}`;
    const g = groups.get(key) ?? { kind: it.kind, rate: it.rate, ids: [] };
    g.ids.push(it.id);
    groups.set(key, g);
  }
  const statements: SqlStatement[] = [];
  for (const g of groups.values()) {
    for (let i = 0; i < g.ids.length; i += 90) {
      const ids = g.ids.slice(i, i + 90);
      const marks = ids.map(() => "?").join(",");
      statements.push(g.kind === "person"
        ? { sql: `UPDATE org_members SET hourly_rate = ? WHERE org_id = ? AND user_id IN (${marks})`, params: [g.rate, orgId, ...ids] }
        : { sql: `UPDATE org_invites SET hourly_rate = ? WHERE org_id = ? AND accepted_by IS NULL AND id IN (${marks})`, params: [g.rate, orgId, ...ids] });
    }
  }
  if (statements.length) await db.batch(statements);
}

// ---------------------------------------------------------------- routes

export function registerOrgPeopleRoutes(app: Hono<{ Variables: { user: User } }>, d: BulkDeps & { notFound: { error: string } }) {
  const { db, clock } = d;
  const consoleFor = async (orgId: string, user: User) => {
    const org = await orgOf(db, orgId);
    const x = await consoleOf(db, orgId, user.id);
    return x ? { ...x, role: x.p.role } : null;
  };
  const who = (u: User) => ({ id: u.id, name: u.name });

  app.get("/api/orgs/:id/people", async (c) => {
    const x = await consoleFor(c.req.param("id"), c.get("user"));
    if (!x) return c.json(d.notFound, 404);
    const now = clock.now();
    const people = await peopleOf(db, x.org.id, now, { rates: hasPermission(x.p, "finance.wages") });
    return c.json({ people, reclaimable: reclaimable(people, now).map((p) => p.id), inactiveDays: INACTIVE_DAYS });
  });

  // Bulk changes: { action, ids, value, dryRun }. The dry run says what would change and what's
  // skipped and why; applying does exactly that and returns an undo id (24 hours).
  app.post("/api/orgs/:id/people/bulk", async (c) => {
    const user = c.get("user");
    const x = await consoleFor(c.req.param("id"), user);
    if (!x) return c.json(d.notFound, 404);
    const b = await c.req.json<{ action?: unknown; ids?: unknown; value?: unknown; rate?: unknown; dryRun?: unknown }>().catch(() => null);
    const action = (BULK_ACTIONS as readonly unknown[]).includes(b?.action) ? (b!.action as BulkAction) : null;
    if (!action) return c.json({ error: "Choose what to change." }, 400);
    if (!mayBulk(x.p, action)) return c.json({ error: "Your role can't make this change." }, 403);
    const ids = Array.isArray(b?.ids) ? (b!.ids as unknown[]).filter((i): i is string => typeof i === "string") : [];
    if (!ids.length) return c.json({ error: "Choose at least one person." }, 400);
    const value = typeof b?.value === "string" ? b.value : undefined;
    if (action === "role" && !(ORG_ROLES as readonly string[]).includes(value ?? "")) return c.json({ error: "Choose a role." }, 400);
    // Set hourly rate: { rate: number | null } (null clears it).
    const rate = action === "rate" && b?.rate !== null ? rateOf(b?.rate) : null;
    if (action === "rate" && b?.rate !== null && rate === null) return c.json({ error: "Enter an hourly rate from 0 to 100,000, or clear it." }, 400);
    const now = clock.now();
    const p = await planBulk(db, now, x.org.id, user, x.p, action, ids, value, rate);
    if (b?.dryRun === true) {
      // A department with budget access on some plans: say so before anyone is moved in.
      const warnings = action === "department" && p.changes.length ? [await departmentBudgetWarning(db, x.org.id, value, "moved into")].filter((w): w is string => !!w) : [];
      return c.json({ dryRun: true, changes: p.changes, skipped: p.skipped, warnings });
    }
    if (!p.changes.length) return c.json({ changes: [], skipped: p.skipped, undoId: null, links: [] });
    if (action === "rate") {
      // One statement per person in one batch (999 people stay quick); undo keeps each one's rate before.
      const before: Snapshot[] = p.touched.map((t) => (t.kind === "person"
        ? { kind: "person", userId: t.id, role: t.role, status: t.status, department: t.department, workspaces: JSON.stringify(t.workspaces), deactivated_at: null, hourly_rate: t.hourlyRate ?? null }
        : { kind: "invite", id: t.id.slice(7), role: t.role, department: t.department, workspace_id: t.workspaces[0] ?? null, revoked_at: null, expires_at: 0, hourly_rate: t.hourlyRate ?? null }));
      await setRates(db, x.org.id, p.touched.map((t) => ({ kind: t.kind, id: t.kind === "person" ? t.id : t.id.slice(7), rate })));
      const undoId = crypto.randomUUID();
      await db.run(`INSERT INTO undo_batches (id, org_id, actor_id, action, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [undoId, x.org.id, user.id, action, JSON.stringify(before), now]);
      const n = `${p.changes.length} ${p.changes.length === 1 ? "person" : "people"}`;
      // Never the amount: Auditors read the log.
      await audit(db, now, x.org.id, who(user), "people.rate", n, { summary: `changed the hourly rate for ${n}`, emails: p.changes.map((ch) => ch.email), skipped: p.skipped.length });
      await wagesChanged(db, x.org.id);
      return c.json({ changes: p.changes, skipped: p.skipped, undoId, undoUntil: now + UNDO_HOURS * 3_600_000, links: [] });
    }

    const before = await Promise.all(p.touched.map((t) => snapshot(db, x.org.id, t)));
    const links: { email: string; link: string }[] = [];
    for (const t of p.touched) {
      const inviteId = t.id.slice(7);
      if (t.kind === "invite") {
        if (action === "cancel") await db.run(`UPDATE org_invites SET revoked_at = ? WHERE id = ?`, [now, inviteId]);
        else if (action === "resend") {
          const token = randomToken();
          await db.run(`UPDATE org_invites SET token_hash = ?, expires_at = ? WHERE id = ?`, [await sha256(token), now + INVITE_DAYS * DAY, inviteId]);
          const link = `${d.siteOrigin}/join/${token}`;
          links.push({ email: t.email, link });
          await d.email(t.email, `Reminder: ${user.name} invited you to ${x.org.name} on ${BRAND.name}`, `${user.name} invited you to join ${x.org.name} on ${BRAND.name} as ${ORG_ROLE_WORD[t.role]}.\n\nJoin: ${link}\n\nThe link works once, for ${t.email}, for ${INVITE_DAYS} days. Earlier links no longer work.`);
        } else if (action === "role") await db.run(`UPDATE org_invites SET role = ?, added = CASE WHEN ? = 'guest' THEN '[]' ELSE added END WHERE id = ?`, [value ?? null, value ?? null, inviteId]);
        else if (action === "department") await db.run(`UPDATE org_invites SET department = ? WHERE id = ?`, [value?.trim().slice(0, 60) || null, inviteId]);
        else if (action === "workspace") await db.run(`UPDATE org_invites SET workspace_id = ? WHERE id = ?`, [value ?? null, inviteId]);
        continue;
      }
      // A new role replaces any custom role; Guests hold no company permissions.
      if (action === "role") await db.run(`UPDATE org_members SET role = ?, custom_role = NULL, added = CASE WHEN ? = 'guest' THEN '[]' ELSE added END, removed = CASE WHEN ? = 'guest' THEN '[]' ELSE removed END WHERE org_id = ? AND user_id = ?`, [value ?? null, value ?? null, value ?? null, x.org.id, t.id]);
      else if (action === "department") await db.run(`UPDATE org_members SET department = ? WHERE org_id = ? AND user_id = ?`, [value?.trim().slice(0, 60) || null, x.org.id, t.id]);
      else if (action === "workspace") await db.run(`UPDATE org_members SET workspaces = ? WHERE org_id = ? AND user_id = ?`, [JSON.stringify([value]), x.org.id, t.id]);
      else if (action === "deactivate") {
        await db.run(`UPDATE org_members SET status = 'deactivated', deactivated_at = ? WHERE org_id = ? AND user_id = ?`, [now, x.org.id, t.id]);
        await notify(db, now, { userId: t.id, kind: "company", text: `Your access to ${x.org.name}'s plans has ended`, link: "/" }, user.id);
      } else if (action === "reactivate") {
        await db.run(`UPDATE org_members SET status = 'active', deactivated_at = NULL WHERE org_id = ? AND user_id = ?`, [x.org.id, t.id]);
        await notify(db, now, { userId: t.id, kind: "company", text: `You're back in ${x.org.name}`, link: "/" }, user.id);
      }
      await syncAccess(db, x.org.id, t.id);
    }
    // Resending can't be taken back (old links stop working at once); everything else can for 24 hours.
    let undoId: string | null = null;
    if (action !== "resend") {
      undoId = crypto.randomUUID();
      await db.run(`INSERT INTO undo_batches (id, org_id, actor_id, action, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [undoId, x.org.id, user.id, action, JSON.stringify(before), now]);
    }
    await audit(db, now, x.org.id, who(user), `people.${action}`, `${p.changes.length} ${p.changes.length === 1 ? "person" : "people"}`, { value: action === "workspace" ? p.wsNames.get(value ?? "") : value ?? null, emails: p.changes.map((ch) => ch.email), skipped: p.skipped.length });
    // Departments and who is active decide department rates on company plans: open plans reload.
    if ((action === "department" || action === "deactivate" || action === "reactivate") && (await hasWages(db, x.org.id))) await wagesChanged(db, x.org.id);
    return c.json({ changes: p.changes, skipped: p.skipped, undoId, undoUntil: undoId ? now + UNDO_HOURS * 3_600_000 : null, links });
  });

  // Undo a bulk change within 24 hours: everyone it touched goes back to how they were.
  app.post("/api/orgs/:id/undo/:batch", async (c) => {
    const user = c.get("user");
    const x = await consoleFor(c.req.param("id"), user);
    if (!x) return c.json(d.notFound, 404);
    if (!x.p.set.has("people.edit") && !x.p.set.has("people.offboard") && !x.p.set.has("people.invite") && !x.p.set.has("finance.wages")) return c.json({ error: "Your role can't undo changes." }, 403);
    const batch = await db.first<{ id: string; action: string; payload: string; created_at: number; undone_at: number | null }>(`SELECT * FROM undo_batches WHERE id = ? AND org_id = ?`, [c.req.param("batch"), x.org.id]);
    const now = clock.now();
    if (!batch) return c.json({ error: "That change can't be found." }, 404);
    if ((BULK_ACTIONS as readonly string[]).includes(batch.action) && !mayBulk(x.p, batch.action as BulkAction)) return c.json({ error: "Your role can't undo this change." }, 403);
    if (batch.undone_at) return c.json({ error: "That change was already undone." }, 409);
    if (Number(batch.created_at) < now - UNDO_HOURS * 3_600_000) return c.json({ error: `Changes can be undone for ${UNDO_HOURS} hours. This one is older.` }, 409);
    const action = batch.action as BulkAction;
    const all = JSON.parse(batch.payload) as Snapshot[];
    if (action === "rate") return c.json(await undoRates(x.org.id, x.p, user, batch.id, all, now));
    // Undo re-checks the grant rules for each person, as if making the change now; anyone who fails is skipped.
    const current = new Map((await everyonesPermissions(db, x.org.id, true)).map((m) => [m.userId, m]));
    const need0 = BULK_NEEDS[action] ?? BULK_NEEDS.role;
    const before: Snapshot[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const s of all) {
      let problem: string | null;
      if (s.kind === "person") {
        const cur = current.get(s.userId);
        if (!cur) { skipped.push({ id: s.userId, reason: "Not in this company any more." }); continue; }
        if (action === "role") {
          const customRow = s.custom_role ? await db.first<{ id: string; name: string; permissions: string; limited: number }>(`SELECT id, name, permissions, limited FROM org_roles WHERE id = ? AND org_id = ?`, [s.custom_role, x.org.id]) : null;
          const custom = customRow ? { id: customRow.id, name: customRow.name, permissions: list(customRow.permissions).filter(isPermissionKey), limited: Number(customRow.limited) === 1 } : null;
          problem = await changeProblem(db, x.org.id, { ...x.p, userId: user.id }, { userId: s.userId, role: cur.role, set: cur.set, workspaces: cur.workspaces },
            { role: s.role, custom, added: s.added === undefined ? cur.added : list(s.added).filter(isPermissionKey), removed: s.removed === undefined ? cur.removed : list(s.removed).filter(isPermissionKey) });
        } else problem = actOnProblem(x.p, need0.key, cur, need0.resend ? { resend: true } : undefined)
          ?? (action === "workspace" && !withinDepartment(x.p, list(s.workspaces)) ? "Outside your department's workspaces." : null);
      } else {
        const inv = await db.first<{ role: OrgRole; added: string; workspace_id: string | null }>(`SELECT role, added, workspace_id FROM org_invites WHERE id = ?`, [s.id]);
        if (!inv) { skipped.push({ id: `invite:${s.id}`, reason: "That invite is gone." }); continue; }
        problem = actOnProblem(x.p, need0.key, { workspaces: inv.workspace_id ? [inv.workspace_id] : [], set: effectivePermissions({ role: inv.role, added: list(inv.added) }) }, need0.resend ? { resend: true } : undefined)
          // Re-issuing or changing an invite gives what it carries: the same rules as inviting.
          ?? (action === "role" ? assignProblem(x.p, s.role, list(s.added ?? inv.added).filter(isPermissionKey))
            : action === "cancel" ? assignProblem(x.p, inv.role, list(inv.added).filter(isPermissionKey))
            : action === "workspace" && !withinDepartment(x.p, s.workspace_id ? [s.workspace_id] : []) ? "Outside your department's workspaces." : null);
      }
      if (problem) skipped.push({ id: s.kind === "person" ? s.userId : `invite:${s.id}`, reason: problem });
      else before.push(s);
    }
    // Putting people back must fit in the seats.
    let need = 0;
    for (const s of before) {
      if (s.kind === "person") {
        const cur = await db.first<{ role: OrgRole; status: string }>(`SELECT role, status FROM org_members WHERE org_id = ? AND user_id = ?`, [x.org.id, s.userId]);
        const role = action === "role" ? s.role : cur?.role ?? s.role, status = action === "deactivate" || action === "reactivate" ? s.status : cur?.status ?? s.status;
        need += Number(status === "active" && usesSeat(role)) - Number(cur?.status === "active" && usesSeat(cur.role));
      } else {
        const cur = await db.first<{ role: OrgRole; revoked_at: number | null; accepted_by: string | null; expires_at: number }>(`SELECT role, revoked_at, accepted_by, expires_at FROM org_invites WHERE id = ?`, [s.id]);
        const was = !s.revoked_at && s.expires_at > now && usesSeat(s.role);
        const is = !!cur && !cur.revoked_at && !cur.accepted_by && Number(cur.expires_at) > now && usesSeat(cur.role);
        need += Number(was && !cur?.accepted_by) - Number(is);
      }
    }
    if (need > 0 && (await seatsTaken(db, x.org.id, now)) + need > Number(x.org.seats)) return c.json({ error: `Undoing this needs ${need} more ${need === 1 ? "seat" : "seats"}. Add seats in Licenses first.` }, 409);
    // Only the fields the change touched go back.
    for (const s of before) {
      if (s.kind === "person") {
        const where = [x.org.id, s.userId];
        if (action === "role") await db.run(`UPDATE org_members SET role = ?, added = COALESCE(?, added), removed = COALESCE(?, removed), custom_role = CASE WHEN ? THEN ? ELSE custom_role END WHERE org_id = ? AND user_id = ?`, [s.role, s.added ?? null, s.removed ?? null, s.custom_role !== undefined ? 1 : 0, s.custom_role ?? null, ...where]);
        else if (action === "department") await db.run(`UPDATE org_members SET department = ? WHERE org_id = ? AND user_id = ?`, [s.department, ...where]);
        else if (action === "workspace") await db.run(`UPDATE org_members SET workspaces = ? WHERE org_id = ? AND user_id = ?`, [s.workspaces, ...where]);
        else if (action === "deactivate" || action === "reactivate") await db.run(`UPDATE org_members SET status = ?, deactivated_at = ? WHERE org_id = ? AND user_id = ?`, [s.status, s.deactivated_at, ...where]);
        await syncAccess(db, x.org.id, s.userId);
      } else {
        if (action === "role") await db.run(`UPDATE org_invites SET role = ?, added = COALESCE(?, added) WHERE id = ? AND accepted_by IS NULL`, [s.role, s.added ?? null, s.id]);
        else if (action === "department") await db.run(`UPDATE org_invites SET department = ? WHERE id = ? AND accepted_by IS NULL`, [s.department, s.id]);
        else if (action === "workspace") await db.run(`UPDATE org_invites SET workspace_id = ? WHERE id = ? AND accepted_by IS NULL`, [s.workspace_id, s.id]);
        else if (action === "cancel") await db.run(`UPDATE org_invites SET revoked_at = ? WHERE id = ? AND accepted_by IS NULL`, [s.revoked_at, s.id]);
      }
    }
    // Nothing could go back: leave it for someone who may (within the 24 hours).
    if (!before.length) return c.json({ ok: true, restored: 0, skipped });
    await db.run(`UPDATE undo_batches SET undone_at = ? WHERE id = ?`, [now, batch.id]);
    await audit(db, now, x.org.id, who(user), "people.undo", `${before.length} ${before.length === 1 ? "person" : "people"}`, { undid: batch.action, ...(skipped.length ? { skipped: skipped.length } : {}) });
    if ((action === "department" || action === "deactivate" || action === "reactivate") && (await hasWages(db, x.org.id))) await wagesChanged(db, x.org.id);
    return c.json({ ok: true, restored: before.length, ...(skipped.length ? { skipped } : {}) });
  });

  /**
   * Undoing "Set hourly rate": each person (or invite) gets their rate before back, re-checked as if
   * setting it now (wage access, still in the company, an invite not yet used). No seats involved.
   */
  async function undoRates(orgId: string, actorP: Perms, user: User, batchId: string, all: Snapshot[], now: number) {
    const skipped: { id: string; reason: string }[] = [];
    const members = new Set((await db.all<{ user_id: string }>(`SELECT user_id FROM org_members WHERE org_id = ?`, [orgId])).map((r) => r.user_id));
    const invites = new Set((await db.all<{ id: string }>(`SELECT id FROM org_invites WHERE org_id = ? AND accepted_by IS NULL`, [orgId])).map((r) => r.id));
    const back: Snapshot[] = [];
    for (const s of all) {
      const id = s.kind === "person" ? s.userId : `invite:${s.id}`;
      if (!hasPermission(actorP, "finance.wages")) skipped.push({ id, reason: "Only people with wage access can set wages." });
      else if (s.kind === "person" ? !members.has(s.userId) : !invites.has(s.id)) skipped.push({ id, reason: s.kind === "person" ? "Not in this company any more." : "That invite is gone." });
      else back.push(s);
    }
    if (!back.length) return { ok: true, restored: 0, skipped };
    await setRates(db, orgId, back.map((s) => ({ kind: s.kind, id: s.kind === "person" ? s.userId : s.id, rate: s.hourly_rate ?? null })));
    await db.run(`UPDATE undo_batches SET undone_at = ? WHERE id = ?`, [now, batchId]);
    const n = `${back.length} ${back.length === 1 ? "person" : "people"}`;
    await audit(db, now, orgId, who(user), "people.undo", n, { undid: "rate", summary: `changed the hourly rate back for ${n}`, ...(skipped.length ? { skipped: skipped.length } : {}) });
    await wagesChanged(db, orgId);
    return { ok: true, restored: back.length, ...(skipped.length ? { skipped } : {}) };
  }

  // One person: profile, plans they made in the company, signed-in devices, recent activity.
  app.get("/api/orgs/:id/people/:userId", async (c) => {
    const x = await consoleFor(c.req.param("id"), c.get("user"));
    if (!x) return c.json(d.notFound, 404);
    const now = clock.now();
    const person = (await peopleOf(db, x.org.id, now, { rates: hasPermission(x.p, "finance.wages") })).find((p) => p.id === c.req.param("userId") && p.kind === "person");
    if (!person) return c.json({ error: "That person isn't in this company." }, 404);
    const plans = await db.all<{ id: string; title: string }>(`SELECT p.id, p.title FROM plans p JOIN workspaces w ON w.id = p.workspace_id WHERE w.org_id = ? AND p.created_by = ? AND p.state != 'archived' ORDER BY p.updated_at DESC LIMIT 50`, [x.org.id, person.id]);
    const sessions = Number((await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?`, [person.id, now]))?.n ?? 0);
    const activity = hasPermission(x.p, "security.audit")
      ? (await db.all<{ at: number; actor_name: string; action: string; target: string; detail: string }>(`SELECT at, actor_name, action, target, detail FROM audit_log WHERE org_id = ? AND (actor_id = ? OR lower(target) = ? OR lower(detail) LIKE ?) ORDER BY seq DESC LIMIT 20`, [x.org.id, person.id, person.email.toLowerCase(), `%${person.email.toLowerCase()}%`]))
        .map((r) => ({ at: Number(r.at), actor: r.actor_name, action: r.action, target: r.target }))
      : [];
    // Whether the viewer may change this person's permissions at all, and if not why (the panel shows it).
    const held = (await everyonesPermissions(db, x.org.id, true)).find((m) => m.userId === person.id);
    const cannot = held ? actOnProblem(x.p, "people.edit", held) : "That person isn't in this company.";
    return c.json({ person, plans, sessions, activity, edit: { ok: !cannot, reason: cannot } });
  });

  // Sign out everywhere: ends every session of that account (Helpdesk can do this).
  app.post("/api/orgs/:id/people/:userId/signout", async (c) => {
    const user = c.get("user");
    const x = await consoleFor(c.req.param("id"), user);
    if (!x) return c.json(d.notFound, 404);
    if (!hasPermission(x.p, "security.sessions")) return c.json({ error: "Your role can't sign people out." }, 403);
    const target = await db.first<{ role: OrgRole; email: string }>(`SELECT om.role, u.email FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id = ? AND om.user_id = ?`, [x.org.id, c.req.param("userId")]);
    if (!target) return c.json({ error: "That person isn't in this company." }, 404);
    if (target.role === "owner" && !x.p.set.has("own")) return c.json({ error: "Only an Owner can sign out an Owner." }, 403);
    const ended = await endAllSessions(db, c.req.param("userId"));
    await audit(db, clock.now(), x.org.id, who(user), "person.signed_out", target.email, { sessions: ended });
    return c.json({ ended });
  });

  // Another workspace in the company (for example one per department).
  app.post("/api/orgs/:id/workspaces", async (c) => {
    const user = c.get("user");
    const x = await consoleFor(c.req.param("id"), user);
    if (!x) return c.json(d.notFound, 404);
    if (!hasPermission(x.p, "workspaces.manage")) return c.json({ error: "Your role can't add workspaces." }, 403);
    const b = await c.req.json<{ name?: unknown }>().catch(() => null);
    const name = typeof b?.name === "string" ? b.name.trim().slice(0, 80) : "";
    if (!name) return c.json({ error: "Name the workspace." }, 400);
    if (await db.first(`SELECT 1 AS x FROM workspaces WHERE org_id = ? AND lower(name) = ?`, [x.org.id, name.toLowerCase()])) return c.json({ error: "There's already a workspace with that name." }, 409);
    const work = (await db.first<{ work_week: string }>(`SELECT work_week FROM workspaces WHERE org_id = ? ORDER BY created_at LIMIT 1`, [x.org.id]))?.work_week ?? "{}";
    const id = crypto.randomUUID();
    const now = clock.now();
    await db.run(`INSERT INTO workspaces (id, name, work_week, created_at, org_id) VALUES (?, ?, ?, ?, ?)`, [id, name, work, now, x.org.id]);
    // Everyone who reaches every workspace (managers of all, `plans.seeAll`) reaches the new one too.
    for (const m of await everyonesPermissions(db, x.org.id)) if (m.set.has("plans.manageAll") || m.set.has("plans.seeAll")) await syncAccess(db, x.org.id, m.userId);
    await audit(db, now, x.org.id, who(user), "workspace.added", name);
    return c.json({ id, name }, 201);
  });
}

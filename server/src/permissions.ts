/**
 * Company permissions on the server: what one person holds in a company (role defaults or their
 * custom role, plus added, minus removed), the single `hasPermission` check every company route
 * uses, the grant rules for changing someone's permissions, and the routes for the catalog, one
 * person's permissions and custom roles. Every change is audited (keys only; never amounts).
 */
import type { Hono } from "hono";
import {
  effectivePermissions, isPermissionKey, isRoleKey, mayGrant, MANAGEMENT_PERMISSIONS, opensConsole, permissionDiff, PERMISSION_GROUPS, PERMISSION_KEYS, PERMISSIONS,
  BASELINE_ROLES, ROLE_DEFAULTS, ROLE_KEYS, ROLE_LIMITS, ROLE_WORD, type PermissionKey, type RoleKey,
} from "@rakuplan/shared";
import type { Clock, Db, User } from "./ports";
import { audit, orgOf, seatsTaken, syncAccess, usesSeat } from "./orgs";

/** What one active company member holds. */
export interface Perms {
  role: RoleKey;
  customRole: { id: string; name: string } | null;
  set: Set<PermissionKey>;
  department: string | null;
  /** The workspaces that make up their department (a department-limited holder acts only there). */
  workspaces: string[];
  limitedToDepartment: boolean;
  /** `people.invite` from a role that only resends invites (Helpdesk), unless added to the person. */
  resendOnly: boolean;
  added: PermissionKey[];
  removed: PermissionKey[];
}

type MemberRow = { role: RoleKey; status: string; department: string | null; workspaces: string; added: string; removed: string; custom_role: string | null; custom_name: string | null; custom_permissions: string | null; custom_limited: number | null };
const keys = (json: string | null | undefined): PermissionKey[] => { try { const v = JSON.parse(json || "[]") as unknown; return Array.isArray(v) ? v.filter(isPermissionKey) : []; } catch { return []; } };

/** Permissions a department limit applies to (the rest are company-wide either way). */
const DEPARTMENT_SCOPED: ReadonlySet<PermissionKey> = new Set(PERMISSIONS.filter((p) => p.group === "People" || p.group === "Plans").map((p) => p.key));

function permsFrom(m: MemberRow): Perms {
  const role = isRoleKey(m.role) ? m.role : "member";
  const added = keys(m.added), removed = keys(m.removed);
  const custom = m.custom_role && m.custom_permissions !== null ? { permissions: keys(m.custom_permissions), limited: Number(m.custom_limited) === 1 } : null;
  const limits = custom ? {} : ROLE_LIMITS[role] ?? {};
  return {
    role, customRole: custom ? { id: m.custom_role!, name: m.custom_name! } : null,
    set: effectivePermissions({ role, added, removed, custom }),
    department: m.department, workspaces: (() => { try { return JSON.parse(m.workspaces) as string[]; } catch { return []; } })(),
    limitedToDepartment: custom ? custom.limited : !!limits.department,
    resendOnly: !!limits.resendOnly && !added.includes("people.invite"),
    added, removed,
  };
}

const MEMBER_SQL = `SELECT om.role, om.status, om.department, om.workspaces, om.added, om.removed, om.custom_role, r.name AS custom_name, r.permissions AS custom_permissions, r.limited AS custom_limited
  FROM org_members om LEFT JOIN org_roles r ON r.id = om.custom_role AND r.org_id = om.org_id`;

/** What an active member of the company holds; null for anyone else (or someone deactivated). */
export async function permissionsOf(db: Db, orgId: string, userId: string): Promise<Perms | null> {
  const m = await db.first<MemberRow>(`${MEMBER_SQL} WHERE om.org_id = ? AND om.user_id = ?`, [orgId, userId]);
  return m && m.status === "active" ? permsFrom(m) : null;
}

/** Everyone active in the company (or everyone, deactivated too) with what they hold. */
export async function everyonesPermissions(db: Db, orgId: string, includeInactive = false): Promise<(Perms & { userId: string; active: boolean })[]> {
  const rows = await db.all<MemberRow & { user_id: string }>(`${MEMBER_SQL.replace("SELECT ", "SELECT om.user_id, ")} WHERE om.org_id = ?${includeInactive ? "" : " AND om.status = 'active'"}`, [orgId]);
  return rows.map((m) => ({ ...permsFrom(m), userId: m.user_id, active: m.status === "active" }));
}

export interface Scope {
  /** The workspaces the action touches (a person's, a plan's); department-limited holders need all of them to be theirs. */
  workspaces?: readonly string[];
  /** Resending an invite (Helpdesk may do that, not send new ones). */
  resend?: boolean;
}

/** The one company check: does this person hold `key`, here? */
export function hasPermission(p: Perms | null | undefined, key: PermissionKey, scope?: Scope): boolean {
  if (!p || !p.set.has(key)) return false;
  if (key === "people.invite" && p.resendOnly && !scope?.resend) return false;
  if (p.limitedToDepartment && DEPARTMENT_SCOPED.has(key)) {
    const ws = scope?.workspaces;
    return !!ws && ws.length > 0 && ws.every((w) => p.workspaces.includes(w));
  }
  return true;
}

/**
 * Whether a department-limited holder reaches this person at all: they must be in the holder's
 * department's workspaces and hold nothing beyond the baseline roles that the holder couldn't grant.
 * Company-wide holders reach everyone (other checks still apply).
 */
export function reaches(actor: Perms, key: PermissionKey, target: { workspaces: readonly string[]; set: ReadonlySet<PermissionKey> }, scope?: Scope): boolean {
  if (!hasPermission(actor, key, { ...scope, workspaces: target.workspaces })) return false;
  if (!actor.limitedToDepartment) return true;
  const baseline = new Set(BASELINE_ROLES.flatMap((r) => ROLE_DEFAULTS[r]));
  return [...target.set].every((k) => baseline.has(k) || mayGrant(actor.set, k));
}

/** Whether a person can open the admin console at all. */
export const opensConsoleFor = (p: Perms | null) => !!p && opensConsole(p.set);

/** The company and the person's permissions when they may open its console; null otherwise. */
export async function consoleOf(db: Db, orgId: string, userId: string) {
  const org = await orgOf(db, orgId);
  const p = org ? await permissionsOf(db, orgId, userId) : null;
  return org && p && opensConsoleFor(p) ? { org, p } : null;
}

/** What the console shows a person may do (the app's buttons follow it; the server checks again). */
export const consoleCan = (p: Perms) => ({
  settings: hasPermission(p, "security.rules"),
  seats: hasPermission(p, "own"),
  people: p.set.has("people.edit") || p.set.has("people.offboard") || (p.set.has("people.invite") && !p.resendOnly),
  support: p.set.has("people.invite") || p.set.has("security.sessions"),
  audit: hasPermission(p, "security.audit"),
  wages: hasPermission(p, "finance.wages"),
  workspaces: hasPermission(p, "workspaces.manage"),
  permissions: [...p.set],
});

// ---------------------------------------------------------------- changing someone's permissions

/** The defaults a person's added/removed lists apply to. */
const baseOf = (role: RoleKey, custom: { permissions: PermissionKey[] } | null) => new Set<PermissionKey>(custom ? custom.permissions : ROLE_DEFAULTS[role]);

export interface ChangeTarget { userId: string; role: RoleKey; set: Set<PermissionKey>; workspaces: string[] }
export interface Next { role: RoleKey; custom: { id: string; name: string; permissions: PermissionKey[]; limited: boolean } | null; added: PermissionKey[]; removed: PermissionKey[] }

/** Why `actor` may not make this change to `target`, or null when they may. */
export async function changeProblem(db: Db, orgId: string, actor: Perms & { userId: string }, target: ChangeTarget, next: Next): Promise<string | null> {
  if (target.set.has("own") && !actor.set.has("own")) return "Only the Owner can change the Owner's permissions.";
  if (!reaches(actor, "people.edit", target)) return actor.limitedToDepartment ? "Outside your department's workspaces." : "You can't change people's permissions.";
  if ((next.role === "owner") !== (target.role === "owner")) return "Ownership moves to someone else only by transfer.";
  if (next.removed.includes("own") || next.added.includes("own")) return "Ownership moves to someone else only by transfer.";
  if (target.role === "owner" && next.removed.includes("grant.any")) return "The Owner always keeps Grant any permission.";
  const after = effectivePermissions({ role: next.role, added: next.added, removed: next.removed, custom: next.custom });
  const diff = permissionDiff(target.set, after);
  // Moving someone between the baseline roles (Member, Guest) isn't a grant: anyone who edits people may.
  const baseline = !next.custom && BASELINE_ROLES.includes(target.role) && BASELINE_ROLES.includes(next.role) ? new Set([...ROLE_DEFAULTS[target.role], ...ROLE_DEFAULTS[next.role]]) : new Set<PermissionKey>();
  const extraAdded = new Set(next.added), extraRemoved = new Set(next.removed);
  for (const k of [...diff.added, ...diff.removed]) {
    if (baseline.has(k) && !extraAdded.has(k) && !extraRemoved.has(k)) continue;
    if (!mayGrant(actor.set, k)) {
      if (next.role !== target.role) return `You can't make someone ${ROLE_WORD[next.role]}.`;
      if (next.custom && !extraAdded.has(k) && !extraRemoved.has(k)) return `You can't give the ${next.custom.name} role.`;
      return `You can't ${diff.added.includes(k) ? "give" : "take away"} "${PERMISSIONS.find((p) => p.key === k)!.name}".`;
    }
  }
  if (diff.removed.includes("grant.any")) {
    const others = (await everyonesPermissions(db, orgId)).filter((m) => m.userId !== target.userId && m.set.has("grant.any"));
    if (!others.length) return "Someone in the company must keep Grant any permission.";
  }
  return null;
}

/** The lists to store: only what differs from the defaults. */
export function storedLists(next: Next): { added: PermissionKey[]; removed: PermissionKey[] } {
  const base = baseOf(next.role, next.custom);
  return { added: [...new Set(next.added)].filter((k) => !base.has(k) && k !== "own"), removed: [...new Set(next.removed)].filter((k) => base.has(k) && k !== "own") };
}

const readKeys = (v: unknown): PermissionKey[] | null => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > PERMISSION_KEYS.length * 2) return null;
  return v.every(isPermissionKey) ? [...new Set(v as PermissionKey[])] : null;
};

type CustomRow = { id: string; name: string; permissions: string; limited: number };
const customOf = (r: CustomRow) => ({ id: r.id, name: r.name, permissions: keys(r.permissions), limited: Number(r.limited) === 1 });

// ---------------------------------------------------------------- routes

export interface PermissionDeps { db: Db; clock: Clock; notFound: { error: string } }

export function registerPermissionRoutes(app: Hono<{ Variables: { user: User } }>, d: PermissionDeps) {
  const { db, clock } = d;
  const who = (u: User) => ({ id: u.id, name: u.name });
  const customRoles = async (orgId: string) => {
    const rows = await db.all<CustomRow & { people: number }>(`SELECT r.id, r.name, r.permissions, r.limited, (SELECT COUNT(*) FROM org_members om WHERE om.org_id = r.org_id AND om.custom_role = r.id AND om.status = 'active') AS people FROM org_roles r WHERE r.org_id = ? ORDER BY lower(r.name)`, [orgId]);
    return rows.map((r) => ({ ...customOf(r), people: Number(r.people) }));
  };
  /** Whether this person may create or change a bundle holding these permissions. */
  const mayBundle = (p: Perms, perms: PermissionKey[]) => p.set.has("grant.any") || (p.set.has("grant.management") && perms.every((k) => MANAGEMENT_PERMISSIONS.has(k) && p.set.has(k)));
  const readBundle = (b: Record<string, unknown> | null, partial: boolean) => {
    const name = typeof b?.name === "string" ? b.name.trim().replace(/\s+/g, " ").slice(0, 60) : undefined;
    const permissions = b?.permissions === undefined && partial ? undefined : readKeys(b?.permissions ?? null);
    const limited = b?.limited === undefined ? undefined : b.limited === true;
    return { name, permissions, limited };
  };

  // The catalog, each default role's permissions, the company's custom roles, and mine.
  app.get("/api/orgs/:id/permissions", async (c) => {
    const x = await consoleOf(db, c.req.param("id"), c.get("user").id);
    if (!x) return c.json(d.notFound, 404);
    return c.json({
      groups: PERMISSION_GROUPS,
      catalog: PERMISSIONS.map((p) => ({ ...p, management: MANAGEMENT_PERMISSIONS.has(p.key), grantable: mayGrant(x.p.set, p.key) })),
      roles: ROLE_KEYS.map((k) => ({ key: k, name: ROLE_WORD[k], defaults: ROLE_DEFAULTS[k], limitedToDepartment: !!ROLE_LIMITS[k]?.department })),
      customRoles: await customRoles(x.org.id),
      mine: [...x.p.set],
    });
  });

  // One person's permissions: { role?, customRole?, added, removed, dryRun }.
  app.put("/api/orgs/:id/people/:userId/permissions", async (c) => {
    const user = c.get("user");
    const x = await consoleOf(db, c.req.param("id"), user.id);
    if (!x) return c.json(d.notFound, 404);
    if (!x.p.set.has("people.edit")) return c.json({ error: "Your role can't change people's permissions." }, 403);
    const targetId = c.req.param("userId");
    const row = await db.first<MemberRow & { email: string }>(`${MEMBER_SQL.replace("SELECT ", "SELECT u.email, ")} JOIN users u ON u.id = om.user_id WHERE om.org_id = ? AND om.user_id = ?`, [x.org.id, targetId]);
    if (!row) return c.json({ error: "That person isn't in this company." }, 404);
    const target = permsFrom(row);
    const b = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!b) return c.json({ error: "Send the permissions to change." }, 400);
    const role = b.role === undefined ? target.role : isRoleKey(b.role) ? b.role : null;
    if (!role) return c.json({ error: "Choose a role." }, 400);
    const added = readKeys(b.added ?? target.added), removed = readKeys(b.removed ?? target.removed);
    if (!added || !removed) return c.json({ error: "Send permissions by their keys." }, 400);
    let custom: Next["custom"] = target.customRole ? customOf((await db.first<CustomRow>(`SELECT id, name, permissions, limited FROM org_roles WHERE id = ?`, [target.customRole.id]))!) : null;
    if (b.customRole !== undefined) {
      if (b.customRole === null) custom = null;
      else {
        const r = typeof b.customRole === "string" ? await db.first<CustomRow>(`SELECT id, name, permissions, limited FROM org_roles WHERE id = ? AND org_id = ?`, [b.customRole, x.org.id]) : null;
        if (!r) return c.json({ error: "That custom role doesn't exist." }, 400);
        custom = customOf(r);
      }
    }
    const next: Next = { role, custom, added, removed };
    const problem = await changeProblem(db, x.org.id, { ...x.p, userId: user.id }, { userId: targetId, role: target.role, set: target.set, workspaces: target.workspaces }, next);
    if (problem) return c.json({ error: problem }, 403);
    const after = effectivePermissions({ role, added, removed, custom });
    const diff = permissionDiff(target.set, after);
    const result = { role, customRole: custom ? { id: custom.id, name: custom.name } : null, permissions: PERMISSION_KEYS.filter((k) => after.has(k)), changes: diff };
    if (b.dryRun === true) return c.json({ dryRun: true, ...result });
    if (row.status === "active" && !usesSeat(target.role) && usesSeat(role)) {
      const org = (await orgOf(db, x.org.id))!;
      if ((await seatsTaken(db, x.org.id, clock.now())) >= Number(org.seats)) return c.json({ error: "No seats left. Add seats in Licenses, or free one." }, 409);
    }
    const lists = storedLists(next);
    await db.run(`UPDATE org_members SET role = ?, custom_role = ?, added = ?, removed = ? WHERE org_id = ? AND user_id = ?`, [role, custom?.id ?? null, JSON.stringify(lists.added), JSON.stringify(lists.removed), x.org.id, targetId]);
    await syncAccess(db, x.org.id, targetId);
    if (diff.added.length || diff.removed.length || role !== target.role || (custom?.id ?? null) !== (target.customRole?.id ?? null)) {
      await audit(db, clock.now(), x.org.id, who(user), "permissions.changed", row.email, {
        ...(role !== target.role ? { role: { from: target.role, to: role } } : {}),
        ...((custom?.id ?? null) !== (target.customRole?.id ?? null) ? { customRole: { from: target.customRole?.name ?? null, to: custom?.name ?? null } } : {}),
        added: diff.added, removed: diff.removed,
      });
    }
    return c.json(result);
  });

  // Custom roles: named bundles. Changing one updates everyone who has it (preview first).
  app.get("/api/orgs/:id/roles", async (c) => {
    const x = await consoleOf(db, c.req.param("id"), c.get("user").id);
    if (!x) return c.json(d.notFound, 404);
    return c.json({ roles: await customRoles(x.org.id) });
  });

  app.post("/api/orgs/:id/roles", async (c) => {
    const user = c.get("user");
    const x = await consoleOf(db, c.req.param("id"), user.id);
    if (!x) return c.json(d.notFound, 404);
    const r = readBundle(await c.req.json<Record<string, unknown>>().catch(() => null), false);
    if (!r.name) return c.json({ error: "Name the role." }, 400);
    if (!r.permissions || !r.permissions.length || r.permissions.includes("own")) return c.json({ error: "Choose the role's permissions." }, 400);
    if (!mayBundle(x.p, r.permissions)) return c.json({ error: "You can only make roles from permissions you may grant." }, 403);
    if (await db.first(`SELECT 1 AS x FROM org_roles WHERE org_id = ? AND lower(name) = ?`, [x.org.id, r.name.toLowerCase()]) || ROLE_KEYS.some((k) => ROLE_WORD[k].toLowerCase() === r.name!.toLowerCase())) return c.json({ error: "There's already a role with that name." }, 409);
    const id = crypto.randomUUID();
    const now = clock.now();
    await db.run(`INSERT INTO org_roles (id, org_id, name, permissions, limited, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [id, x.org.id, r.name, JSON.stringify(r.permissions), r.limited ? 1 : 0, user.id, now, now]);
    await audit(db, now, x.org.id, who(user), "role.created", r.name, { permissions: r.permissions, limited: !!r.limited });
    return c.json({ id, name: r.name, permissions: r.permissions, limited: !!r.limited, people: 0 }, 201);
  });

  app.put("/api/orgs/:id/roles/:roleId", async (c) => {
    const user = c.get("user");
    const x = await consoleOf(db, c.req.param("id"), user.id);
    if (!x) return c.json(d.notFound, 404);
    const cur = await db.first<CustomRow>(`SELECT id, name, permissions, limited FROM org_roles WHERE id = ? AND org_id = ?`, [c.req.param("roleId"), x.org.id]);
    if (!cur) return c.json({ error: "That role doesn't exist." }, 404);
    const old = customOf(cur);
    const b = await c.req.json<Record<string, unknown>>().catch(() => null);
    const r = readBundle(b, true);
    if (r.permissions === null || (r.permissions && (!r.permissions.length || r.permissions.includes("own")))) return c.json({ error: "Choose the role's permissions." }, 400);
    const next = { name: r.name || old.name, permissions: r.permissions ?? old.permissions, limited: r.limited ?? old.limited };
    if (!mayBundle(x.p, old.permissions) || !mayBundle(x.p, next.permissions)) return c.json({ error: "You can only change roles made of permissions you may grant." }, 403);
    if (next.name.toLowerCase() !== old.name.toLowerCase() && await db.first(`SELECT 1 AS x FROM org_roles WHERE org_id = ? AND lower(name) = ? AND id != ?`, [x.org.id, next.name.toLowerCase(), old.id])) return c.json({ error: "There's already a role with that name." }, 409);
    const holders = await db.all<{ user_id: string }>(`SELECT user_id FROM org_members WHERE org_id = ? AND custom_role = ? AND status = 'active'`, [x.org.id, old.id]);
    if (!x.p.set.has("own") && (await db.first(`SELECT 1 AS x FROM org_members WHERE org_id = ? AND custom_role = ? AND role = 'owner'`, [x.org.id, old.id]))) return c.json({ error: "Only the Owner can change a role the Owner has." }, 403);
    const diff = permissionDiff(new Set(old.permissions), new Set(next.permissions));
    const preview = { affects: holders.length, name: next.name, permissions: next.permissions, limited: next.limited, changes: diff };
    if (b?.dryRun === true) return c.json({ dryRun: true, ...preview });
    const now = clock.now();
    await db.run(`UPDATE org_roles SET name = ?, permissions = ?, limited = ?, updated_at = ? WHERE id = ?`, [next.name, JSON.stringify(next.permissions), next.limited ? 1 : 0, now, old.id]);
    for (const h of holders) await syncAccess(db, x.org.id, h.user_id);
    await audit(db, now, x.org.id, who(user), "role.changed", next.name, { people: holders.length, added: diff.added, removed: diff.removed, ...(next.name !== old.name ? { renamedFrom: old.name } : {}), ...(next.limited !== old.limited ? { limited: next.limited } : {}) });
    return c.json(preview);
  });

  app.delete("/api/orgs/:id/roles/:roleId", async (c) => {
    const user = c.get("user");
    const x = await consoleOf(db, c.req.param("id"), user.id);
    if (!x) return c.json(d.notFound, 404);
    const cur = await db.first<CustomRow>(`SELECT id, name, permissions, limited FROM org_roles WHERE id = ? AND org_id = ?`, [c.req.param("roleId"), x.org.id]);
    if (!cur) return c.json({ error: "That role doesn't exist." }, 404);
    if (!mayBundle(x.p, customOf(cur).permissions)) return c.json({ error: "You can only remove roles made of permissions you may grant." }, 403);
    const holders = await db.all<{ user_id: string }>(`SELECT user_id FROM org_members WHERE org_id = ? AND custom_role = ?`, [x.org.id, cur.id]);
    if (c.req.query("dryRun") === "1") return c.json({ dryRun: true, affects: holders.length });
    // Everyone who had it goes back to their role's defaults (their own added and removed lists stay).
    await db.batch([
      { sql: `UPDATE org_members SET custom_role = NULL WHERE org_id = ? AND custom_role = ?`, params: [x.org.id, cur.id] },
      { sql: `DELETE FROM org_roles WHERE id = ?`, params: [cur.id] },
    ]);
    for (const h of holders) await syncAccess(db, x.org.id, h.user_id);
    await audit(db, clock.now(), x.org.id, who(user), "role.deleted", cur.name, { people: holders.length });
    return c.json({ ok: true, affects: holders.length });
  });
}

/** Why `actor` may not give someone new this role (and these extra permissions), or null. */
export function assignProblem(actor: Perms, role: RoleKey, added: readonly PermissionKey[] = []): string | null {
  if (role === "owner" || added.includes("own")) return "Ownership moves to someone else only by transfer.";
  if (!BASELINE_ROLES.includes(role) && ROLE_DEFAULTS[role].some((k) => !mayGrant(actor.set, k))) return `You can't make someone ${ROLE_WORD[role]}.`;
  const k = added.find((x) => !mayGrant(actor.set, x));
  return k ? `You can't give "${PERMISSIONS.find((p) => p.key === k)!.name}".` : null;
}

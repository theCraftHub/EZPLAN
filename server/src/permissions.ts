/**
 * Company permissions on the server: what one person holds in a company (role defaults or their
 * custom role, plus added, minus removed), the single `hasPermission` check every company route
 * uses, the grant rules for changing someone's permissions, and the routes for the catalog, one
 * person's permissions and custom roles. Every change is audited (keys only; never amounts).
 */
import type { Hono } from "hono";
import {
  effectivePermissions, isPermissionKey, isRoleKey, mayGrant, MANAGEMENT_PERMISSIONS, opensConsole, permissionDiff, PERMISSION_GROUPS, PERMISSION_KEYS, PERMISSIONS,
  BASELINE_PERMISSIONS, BASELINE_ROLES, DEPARTMENT_SCOPED, limitedBy, ROLE_DEFAULTS, ROLE_KEYS, ROLE_LIMITS, ROLE_WORD, type PermissionKey, type RoleKey,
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

function permsFrom(m: MemberRow): Perms {
  const role = isRoleKey(m.role) ? m.role : "member";
  const added = keys(m.added), removed = keys(m.removed);
  const custom = m.custom_role && m.custom_permissions !== null && role !== "guest" ? { permissions: keys(m.custom_permissions), limited: Number(m.custom_limited) === 1 } : null;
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
 * Why `actor` may not act on this person at all with an action needing `key` (change, deactivate,
 * offboard), or null: never the Owner (unless you are the Owner), only within your department when
 * limited, and never someone more powerful: you must be able to grant every permission they hold
 * beyond the baseline roles' (Member, Guest).
 */
export function actOnProblem(actor: Perms, key: PermissionKey, target: { workspaces: readonly string[]; set: ReadonlySet<PermissionKey> }, scope?: Scope): string | null {
  if (target.set.has("own") && !actor.set.has("own")) return "Only an Owner can change an Owner.";
  // Global admins may always change permissions (they can grant anything, themselves included).
  const may = hasPermission(actor, key, { ...scope, workspaces: target.workspaces }) || (key === "people.edit" && actor.set.has("grant.any"));
  if (!may) return actor.limitedToDepartment ? "Outside your department's workspaces." : "Your role can't make this change.";
  if (!actor.set.has("own") && [...target.set].some((k) => !BASELINE_PERMISSIONS.has(k) && !mayGrant(actor.set, k))) return "They hold permissions you can't give.";
  return null;
}

/**
 * Why going from `before` to `after` isn't something `actor` may grant, or null. Every permission
 * gained or lost must be one they may grant (`also`: more that count as granted, such as a new
 * role's defaults even while a custom role hides them). A department-limited actor may only give
 * department-limited access: the person must end up limited, with only department-scoped gains.
 */
export function grantProblem(actor: Perms, before: ReadonlySet<PermissionKey>, after: ReadonlySet<PermissionKey>, afterLimited: boolean, o: { ignore?: ReadonlySet<PermissionKey>; also?: readonly PermissionKey[]; word?: (k: PermissionKey, gained: boolean) => string } = {}): string | null {
  const diff = permissionDiff(before, after);
  const counted = (k: PermissionKey) => !o.ignore?.has(k);
  const gained = [...new Set([...diff.added, ...(o.also ?? [])])].filter(counted);
  for (const [k, give] of [...gained.map((k) => [k, true] as const), ...diff.removed.filter(counted).map((k) => [k, false] as const)]) {
    if (!mayGrant(actor.set, k)) return o.word ? o.word(k, give) : `You can't ${give ? "give" : "take away"} "${nameOf(k)}".`;
  }
  if (actor.limitedToDepartment && gained.some((k) => !BASELINE_PERMISSIONS.has(k)) && (!afterLimited || gained.some((k) => !DEPARTMENT_SCOPED.has(k) && !BASELINE_PERMISSIONS.has(k)))) return "You can only give access limited to your department.";
  return null;
}
const nameOf = (k: PermissionKey) => PERMISSIONS.find((p) => p.key === k)!.name;

/**
 * Workspace-level company rights (AI credits and spending, the support inbox, safety cases): in a
 * company workspace, whoever holds `key` there; in a personal workspace, its managers.
 */
export async function workspaceRight(db: Db, workspaceId: string, userId: string, key: PermissionKey): Promise<boolean> {
  const w = await db.first<{ org_id: string | null }>(`SELECT org_id FROM workspaces WHERE id = ?`, [workspaceId]);
  if (!w) return false;
  if (w.org_id) return hasPermission(await permissionsOf(db, w.org_id, userId), key, { workspaces: [workspaceId] });
  return !!(await db.first(`SELECT 1 AS x FROM members WHERE workspace_id = ? AND user_id = ? AND role = 'manager'`, [workspaceId, userId]));
}

/** Everyone with `workspaceRight` for a workspace (ids). */
export async function workspaceRightHolders(db: Db, workspaceId: string, key: PermissionKey): Promise<string[]> {
  const w = await db.first<{ org_id: string | null }>(`SELECT org_id FROM workspaces WHERE id = ?`, [workspaceId]);
  if (!w) return [];
  if (w.org_id) return (await everyonesPermissions(db, w.org_id)).filter((p) => hasPermission(p, key, { workspaces: [workspaceId] })).map((p) => p.userId);
  return (await db.all<{ user_id: string }>(`SELECT user_id FROM members WHERE workspace_id = ? AND role = 'manager'`, [workspaceId])).map((r) => r.user_id);
}

/** The workspaces where this person has `workspaceRight` (personal ones they manage, company ones where they hold `key`). */
export async function workspacesWithRight(db: Db, userId: string, key: PermissionKey): Promise<string[]> {
  const out = (await db.all<{ id: string }>(`SELECT w.id FROM workspaces w JOIN members m ON m.workspace_id = w.id WHERE m.user_id = ? AND m.role = 'manager' AND w.org_id IS NULL`, [userId])).map((r) => r.id);
  for (const o of await db.all<{ org_id: string }>(`SELECT org_id FROM org_members WHERE user_id = ? AND status = 'active'`, [userId])) {
    const p = await permissionsOf(db, o.org_id, userId);
    if (!p?.set.has(key)) continue;
    for (const w of await db.all<{ id: string }>(`SELECT id FROM workspaces WHERE org_id = ?`, [o.org_id])) if (hasPermission(p, key, { workspaces: [w.id] })) out.push(w.id);
  }
  return out;
}

/** Whether a department-limited holder may put someone in (or name someone from) these workspaces: all must be theirs. */
export const withinDepartment = (actor: Perms, workspaces: readonly string[]) => !actor.limitedToDepartment || (workspaces.length > 0 && workspaces.every((w) => actor.workspaces.includes(w)));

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

export interface ChangeTarget { userId: string; role: RoleKey; set: ReadonlySet<PermissionKey>; workspaces: readonly string[] }
export interface Next { role: RoleKey; custom: { id: string; name: string; permissions: PermissionKey[]; limited: boolean } | null; added: PermissionKey[]; removed: PermissionKey[] }

/** Why `actor` may not make this change to `target`, or null when they may. */
export async function changeProblem(db: Db, orgId: string, actor: Perms & { userId: string }, target: ChangeTarget, next: Next): Promise<string | null> {
  const reach = actOnProblem(actor, "people.edit", target);
  if (reach) return reach;
  if ((next.role === "owner") !== (target.role === "owner")) return "Ownership moves to someone else only by transfer.";
  if (next.removed.includes("own") || next.added.includes("own")) return "Ownership moves to someone else only by transfer.";
  if (target.role === "owner" && next.removed.includes("grant.any")) return "The Owner always keeps Grant any permission.";
  if (next.role === "guest" && (next.added.length || next.custom)) return "Guests can't be given other permissions or custom roles.";
  const after = effectivePermissions({ role: next.role, added: next.added, removed: next.removed, custom: next.custom });
  // Moving someone between the baseline roles (Member, Guest) isn't a grant: anyone who edits people may.
  const bothBaseline = BASELINE_ROLES.includes(target.role) && BASELINE_ROLES.includes(next.role);
  const explicit = new Set([...next.added, ...next.removed]);
  const ignore = bothBaseline && !next.custom ? new Set([...ROLE_DEFAULTS[target.role], ...ROLE_DEFAULTS[next.role]].filter((k) => !explicit.has(k))) : new Set<PermissionKey>();
  // A new role counts as granting everything its defaults add, even while a custom role hides them.
  const roleGain = next.role !== target.role && !bothBaseline ? ROLE_DEFAULTS[next.role].filter((k) => !ROLE_DEFAULTS[target.role].includes(k)) : [];
  const roleWord = next.role !== target.role ? `You can't make someone ${ROLE_WORD[next.role]}.` : null;
  const problem = grantProblem(actor, target.set, after, limitedBy(next.role, next.custom), {
    ignore, also: roleGain,
    word: (k, give) => roleWord && (roleGain.includes(k) || !explicit.has(k)) ? roleWord : next.custom && !explicit.has(k) ? `You can't give the ${next.custom.name} role.` : `You can't ${give ? "give" : "take away"} "${nameOf(k)}".`,
  });
  if (problem) return problem;
  if (target.set.has("grant.any") && !after.has("grant.any")) {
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
  if (!Array.isArray(v) || v.length > 1000) return null;
  const set = new Set(v);
  return set.size <= PERMISSION_KEYS.length && [...set].every(isPermissionKey) ? [...set] as PermissionKey[] : null;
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
  /**
   * Whether this person may create or change a bundle holding these permissions: global admins any;
   * management granters only management permissions they hold; a department-limited granter only
   * department-scoped (or baseline) ones, and their roles are always limited.
   */
  const mayBundle = (p: Perms, perms: PermissionKey[]) =>
    (p.set.has("grant.any") || (p.set.has("grant.management") && perms.every((k) => MANAGEMENT_PERMISSIONS.has(k) && p.set.has(k))))
    && (!p.limitedToDepartment || perms.every((k) => DEPARTMENT_SCOPED.has(k) || BASELINE_PERMISSIONS.has(k)));
  const builtIn = (name: string) => ROLE_KEYS.some((k) => ROLE_WORD[k].toLowerCase() === name.toLowerCase());
  const readBundle = (b: Record<string, unknown> | null, partial: boolean) => {
    const name = typeof b?.name === "string" ? b.name.trim().replace(/\s+/g, " ").slice(0, 60) : undefined;
    const permissions = b?.permissions === undefined && partial ? undefined : readKeys(b?.permissions ?? null);
    const limited = b?.limited === undefined ? undefined : b.limited === true;
    return { name, permissions, limited };
  };
  /**
   * Changing or removing a custom role changes what each holder has: that counts as granting it.
   * The actor must reach every holder (not the Owner, within their department, nobody more powerful)
   * and be able to grant what each one gains or loses. Null when allowed.
   */
  const holdersProblem = async (orgId: string, actor: Perms, roleId: string, next: { permissions: PermissionKey[]; limited: boolean } | null) => {
    const rows = await db.all<MemberRow & { user_id: string; name: string }>(`${MEMBER_SQL.replace("SELECT ", "SELECT om.user_id, u.name, ")} JOIN users u ON u.id = om.user_id WHERE om.org_id = ? AND om.custom_role = ?`, [orgId, roleId]);
    for (const row of rows) {
      const before = permsFrom(row);
      const after = effectivePermissions({ role: before.role, added: before.added, removed: before.removed, custom: next });
      const problem = actOnProblem(actor, "people.edit", before) ?? grantProblem(actor, before.set, after, limitedBy(before.role, next));
      if (problem) return { problem: `${row.name}: ${problem}`, holders: rows };
    }
    return { problem: null, holders: rows };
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
      // A department-limited viewer gives only department-limited access (people in their department).
      limited: x.p.limitedToDepartment,
    });
  });

  // One person's permissions: { role?, customRole?, added, removed, dryRun }.
  app.put("/api/orgs/:id/people/:userId/permissions", async (c) => {
    const user = c.get("user");
    const x = await consoleOf(db, c.req.param("id"), user.id);
    if (!x) return c.json(d.notFound, 404);
    if (!x.p.set.has("people.edit") && !x.p.set.has("grant.any")) return c.json({ error: "Your role can't change people's permissions." }, 403);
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
    if (role === "guest" && ((b.added !== undefined && added.length) || (typeof b.customRole === "string"))) return c.json({ error: "Guests can't be given other permissions or custom roles." }, 400);
    let custom: Next["custom"] = target.customRole ? customOf((await db.first<CustomRow>(`SELECT id, name, permissions, limited FROM org_roles WHERE id = ?`, [target.customRole.id]))!) : null;
    // Becoming a Guest clears any added and removed permissions and custom role.
    if (role === "guest") { added.length = 0; removed.length = 0; custom = null; }
    else if (b.customRole !== undefined) {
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
    if (await db.first(`SELECT 1 AS x FROM org_roles WHERE org_id = ? AND lower(name) = ?`, [x.org.id, r.name.toLowerCase()]) || builtIn(r.name)) return c.json({ error: "There's already a role with that name." }, 409);
    // A department-limited granter's roles are always limited to the holder's department.
    if (x.p.limitedToDepartment) r.limited = true;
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
    const next = { name: r.name || old.name, permissions: r.permissions ?? old.permissions, limited: x.p.limitedToDepartment ? true : r.limited ?? old.limited };
    if (x.p.limitedToDepartment && !old.limited) return c.json({ error: "That role isn't limited to a department." }, 403);
    if (!mayBundle(x.p, old.permissions) || !mayBundle(x.p, next.permissions)) return c.json({ error: "You can only change roles made of permissions you may grant." }, 403);
    if (next.name.toLowerCase() !== old.name.toLowerCase() && (builtIn(next.name) || await db.first(`SELECT 1 AS x FROM org_roles WHERE org_id = ? AND lower(name) = ? AND id != ?`, [x.org.id, next.name.toLowerCase(), old.id]))) return c.json({ error: "There's already a role with that name." }, 409);
    const { problem, holders } = await holdersProblem(x.org.id, x.p, old.id, next);
    if (problem) return c.json({ error: problem }, 403);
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
    if (x.p.limitedToDepartment && !customOf(cur).limited) return c.json({ error: "That role isn't limited to a department." }, 403);
    // Holders go back to their own role's defaults: that counts as giving them those.
    const { problem, holders } = await holdersProblem(x.org.id, x.p, cur.id, null);
    if (problem) return c.json({ error: problem }, 403);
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

  // Ownership moves only by transfer: { userId, dryRun }. The new Owner gets the Owner's defaults; the
  // old Owner becomes a Super Admin. Each keeps what they held that the new role doesn't bring (as
  // added) and what they had taken away that it does (as removed); only `own` moves. The preview
  // lists what each one gains and loses.
  app.post("/api/orgs/:id/transfer", async (c) => {
    const user = c.get("user");
    const x = await consoleOf(db, c.req.param("id"), user.id);
    if (!x) return c.json(d.notFound, 404);
    if (!x.p.set.has("own")) return c.json({ error: "Only the Owner can transfer ownership." }, 403);
    const b = await c.req.json<{ userId?: unknown; dryRun?: unknown }>().catch(() => null);
    const to = typeof b?.userId === "string" && b.userId !== user.id ? await db.first<{ user_id: string; role: RoleKey; status: string; name: string; email: string }>(`SELECT om.user_id, om.role, om.status, u.name, u.email FROM org_members om JOIN users u ON u.id = om.user_id WHERE om.org_id = ? AND om.user_id = ?`, [x.org.id, b.userId]) : null;
    if (!to || to.status !== "active" || !usesSeat(to.role)) return c.json({ error: "Choose an active member of the company (not a Guest)." }, 400);
    const toPerms = (await permissionsOf(db, x.org.id, to.user_id))!;
    const moved = (p: Perms, role: RoleKey) => {
      const base = new Set<PermissionKey>(ROLE_DEFAULTS[role]);
      const lists = storedLists({ role, custom: null, added: [...p.set].filter((k) => k !== "own" && !base.has(k)), removed: p.removed.filter((k) => base.has(k) && !(role === "owner" && k === "grant.any")) });
      const diff = permissionDiff(p.set, effectivePermissions({ role, ...lists }));
      return { lists, gains: diff.added, loses: diff.removed };
    };
    const asOwner = moved(toPerms, "owner"), asSuper = moved(x.p, "super_admin");
    const summary = {
      from: { id: user.id, name: user.name, role: "super_admin" as RoleKey, gains: asSuper.gains, loses: asSuper.loses },
      to: { id: to.user_id, name: to.name, role: "owner" as RoleKey, gains: asOwner.gains, loses: asOwner.loses },
    };
    if (b?.dryRun === true) return c.json({ dryRun: true, ...summary });
    await db.batch([
      { sql: `UPDATE org_members SET role = 'owner', custom_role = NULL, added = ?, removed = ? WHERE org_id = ? AND user_id = ?`, params: [JSON.stringify(asOwner.lists.added), JSON.stringify(asOwner.lists.removed), x.org.id, to.user_id] },
      { sql: `UPDATE org_members SET role = 'super_admin', custom_role = NULL, added = ?, removed = ? WHERE org_id = ? AND user_id = ?`, params: [JSON.stringify(asSuper.lists.added), JSON.stringify(asSuper.lists.removed), x.org.id, user.id] },
    ]);
    await syncAccess(db, x.org.id, to.user_id);
    await syncAccess(db, x.org.id, user.id);
    await audit(db, clock.now(), x.org.id, who(user), "ownership.transferred", to.email, { from: user.name, to: to.name, fromKeeps: asSuper.lists.added, toKeeps: asOwner.lists.added });
    return c.json(summary);
  });
}

/** Why `actor` may not give someone new this role (and these extra permissions), or null. */
export function assignProblem(actor: Perms, role: RoleKey, added: readonly PermissionKey[] = []): string | null {
  if (role === "owner" || added.includes("own")) return "Ownership moves to someone else only by transfer.";
  if (role === "guest" && added.length) return "Guests can't be given other permissions or custom roles.";
  // A department-limited inviter gives only the baseline roles, nothing extra (that would reach company-wide).
  if (actor.limitedToDepartment && (added.length || !BASELINE_ROLES.includes(role))) return BASELINE_ROLES.includes(role) ? "You can only give access limited to your department." : `You can't make someone ${ROLE_WORD[role]}.`;
  if (!BASELINE_ROLES.includes(role) && ROLE_DEFAULTS[role].some((k) => !mayGrant(actor.set, k))) return `You can't make someone ${ROLE_WORD[role]}.`;
  const k = added.find((x) => !mayGrant(actor.set, x));
  return k ? `You can't give "${PERMISSIONS.find((p) => p.key === k)!.name}".` : null;
}

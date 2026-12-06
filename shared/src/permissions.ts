/**
 * Company permissions: every company check asks "does this person hold permission X (here)?".
 * Roles are starting sets (defaults); each person can have permissions added or removed, or a
 * custom role (a named bundle) in place of their role's defaults. Global admins (`grant.any`) can
 * grant anything; holders of `grant.management` grant only management permissions they hold.
 */

export const PERMISSION_GROUPS = ["Ownership", "Granting", "People", "Plans", "Sharing", "Finance", "AI", "Security", "Support"] as const;
export type PermissionGroup = (typeof PERMISSION_GROUPS)[number];

export const PERMISSIONS = [
  { key: "own", group: "Ownership", name: "Seats, billing, delete or transfer the company (Owner only, not grantable)" },
  { key: "grant.any", group: "Granting", name: "Grant any permission (global admin)" },
  { key: "grant.management", group: "Granting", name: "Grant management permissions you hold" },
  { key: "people.invite", group: "People", name: "Invite people and import lists" },
  { key: "people.edit", group: "People", name: "Change roles, departments and permissions (within what you may grant)" },
  { key: "people.offboard", group: "People", name: "Deactivate and offboard people" },
  { key: "people.join", group: "People", name: "Approve people joining from the company's domain" },
  { key: "people.guests", group: "People", name: "Manage guests" },
  { key: "plans.request", group: "Plans", name: "Request a new company plan" },
  { key: "plans.create", group: "Plans", name: "Create company plans freely" },
  { key: "plans.approve", group: "Plans", name: "Approve or deny plan requests" },
  { key: "plans.master", group: "Plans", name: "Create master plans" },
  { key: "plans.seeAll", group: "Plans", name: "See every company plan (read only)" },
  { key: "plans.manageAll", group: "Plans", name: "Archive, restore, delete any company plan; recover orphaned plans" },
  { key: "workspaces.manage", group: "Plans", name: "Create and remove workspaces" },
  { key: "share.outside", group: "Sharing", name: "Invite outside people to plans (within company rules)" },
  { key: "share.links", group: "Sharing", name: "Create public share links" },
  { key: "share.download", group: "Sharing", name: "Download plan files and calendars" },
  { key: "data.export", group: "Sharing", name: "Export company data" },
  { key: "finance.wages", group: "Finance", name: "See and set wages and department rates" },
  { key: "finance.budgets", group: "Finance", name: "See every company budget" },
  { key: "finance.budgetAccess", group: "Finance", name: "Manage who can see any company plan's budget" },
  { key: "finance.time", group: "Finance", name: "See and export everyone's logged time (hours)" },
  { key: "ai.use", group: "AI", name: "Use AI" },
  { key: "ai.credits", group: "AI", name: "Manage AI credits and limits" },
  { key: "ai.spending", group: "AI", name: "See AI spending" },
  { key: "security.rules", group: "Security", name: "Company rules and settings" },
  { key: "security.domains", group: "Security", name: "Verify and remove domains" },
  { key: "security.sessions", group: "Security", name: "See sessions and sign people out" },
  { key: "security.audit", group: "Security", name: "Read the audit log" },
  { key: "security.settings", group: "Security", name: "Security settings (required multi-factor sign-in; SSO later)" },
  { key: "security.connections", group: "Security", name: "Slack and Teams, imports from other tools" },
  { key: "support.inbox", group: "Support", name: "Answer the company support inbox" },
  { key: "support.safety", group: "Support", name: "See safety cases about the company" },
] as const satisfies readonly { key: string; group: PermissionGroup; name: string }[];

export type PermissionKey = (typeof PERMISSIONS)[number]["key"];

/**
 * Permissions that can be given and taken away but that no screen or route checks yet: the editor
 * marks them "Not enforced yet" so nobody relies on them. Remove a key here when its check lands.
 */
export const NOT_ENFORCED_YET: ReadonlySet<string> = new Set(["finance.time", "data.export", "people.join", "people.guests", "security.settings", "security.connections"]);
export const PERMISSION_KEYS: readonly PermissionKey[] = PERMISSIONS.map((p) => p.key);
export const isPermissionKey = (k: unknown): k is PermissionKey => typeof k === "string" && (PERMISSION_KEYS as readonly string[]).includes(k);

const inGroup = (...groups: PermissionGroup[]): PermissionKey[] => PERMISSIONS.filter((p) => (groups as readonly string[]).includes(p.group)).map((p) => p.key);
const AI_ALL: PermissionKey[] = ["ai.use", "ai.credits", "ai.spending"];

/** Grantable by `grant.management` holders (only the ones they hold themselves). */
export const MANAGEMENT_PERMISSIONS: ReadonlySet<PermissionKey> = new Set<PermissionKey>([...inGroup("People", "Plans", "Sharing", "Security", "Support"), ...AI_ALL]);

export const ROLE_KEYS = ["owner", "super_admin", "admin", "finance_admin", "security_admin", "pmo", "dept_admin", "helpdesk", "auditor", "member", "guest"] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];
export const isRoleKey = (k: unknown): k is RoleKey => typeof k === "string" && (ROLE_KEYS as readonly string[]).includes(k);

export const ROLE_WORD: Record<RoleKey, string> = {
  owner: "Owner", super_admin: "Super admin", admin: "Admin", finance_admin: "Finance admin", security_admin: "Security admin", pmo: "PMO",
  dept_admin: "Department admin", helpdesk: "Helpdesk", auditor: "Auditor", member: "Member", guest: "Guest",
};

/** Each role's starting permissions, exactly as the permissions spec's Default roles table. */
export const ROLE_DEFAULTS: Record<RoleKey, PermissionKey[]> = {
  owner: ["own", "grant.any", "finance.budgets", ...inGroup("People", "Plans", "Sharing", "Security", "Support"), ...AI_ALL],
  super_admin: ["grant.any", ...inGroup("People", "Plans", "Sharing", "Security", "Support"), ...AI_ALL],
  admin: ["grant.management", ...inGroup("People", "Plans", "Sharing"), "security.rules", "security.domains", "security.sessions", "security.connections", ...inGroup("Support"), ...AI_ALL],
  finance_admin: [...inGroup("Finance"), "ai.spending", "plans.seeAll", "plans.request", "ai.use"],
  security_admin: [...inGroup("Security"), "people.offboard", "plans.request", "ai.use"],
  pmo: ["plans.seeAll", "plans.master", "plans.create", "plans.approve", "finance.time", "ai.use"],
  dept_admin: [...inGroup("People", "Plans", "Sharing"), "grant.management", "ai.use"],
  helpdesk: ["support.inbox", "security.sessions", "people.invite", "plans.request", "ai.use"],
  auditor: ["security.audit", "plans.seeAll", "plans.request", "ai.use"],
  member: ["plans.request", "share.outside", "share.links", "share.download", "ai.use"],
  guest: ["share.download"],
};

/**
 * What a role's defaults carry besides permissions: whether its holders act only within their own
 * department (Department admin), and permissions that work only in part (Helpdesk resends invites
 * but doesn't send new ones). Adding the permission to the person lifts the part limit.
 */
export const ROLE_LIMITS: Partial<Record<RoleKey, { department?: true; resendOnly?: true }>> = {
  dept_admin: { department: true },
  helpdesk: { resendOnly: true },
};

/**
 * Whether a role works in workspaces ("none": it doesn't). Those that do edit their own department's
 * workspaces; managing them comes from `plans.manageAll` and reading every one from `plans.seeAll`
 * (server orgs.ts syncAccess), not from these values, which the console shows as the role's reach.
 */
export const ROLE_WORKSPACES: Record<RoleKey, "manageAll" | "manageOwn" | "editOwn" | "none"> = {
  owner: "manageAll", super_admin: "manageAll", admin: "manageAll", dept_admin: "manageOwn", member: "editOwn", pmo: "editOwn",
  finance_admin: "none", security_admin: "none", helpdesk: "none", auditor: "none", guest: "none",
};

/** Roles anyone who may invite or edit people can give: their defaults are the baseline, not a grant. */
export const BASELINE_ROLES: readonly RoleKey[] = ["member", "guest"];
/** The baseline roles' permissions: holding only these doesn't make someone "more powerful". */
export const BASELINE_PERMISSIONS: ReadonlySet<PermissionKey> = new Set(BASELINE_ROLES.flatMap((r) => ROLE_DEFAULTS[r]));

/** Permissions a department limit applies to (the rest are company-wide either way). */
export const DEPARTMENT_SCOPED: ReadonlySet<PermissionKey> = new Set(inGroup("People", "Plans", "Sharing"));

/** Whether a role (or custom role) limits its holder to their department. */
export const limitedBy = (role: RoleKey, custom?: CustomRoleDef | null) => (custom ? custom.limited : !!ROLE_LIMITS[role]?.department);

/** Holding any of these (rather than only member-level ones) opens the admin console. */
const MEMBER_LEVEL: ReadonlySet<PermissionKey> = new Set<PermissionKey>(["plans.request", "plans.create", "plans.master", "share.outside", "share.links", "share.download", "ai.use"]);
export const opensConsole = (set: ReadonlySet<PermissionKey>) => [...set].some((k) => !MEMBER_LEVEL.has(k));

export interface CustomRoleDef { permissions: readonly string[]; limited: boolean }

/** Role defaults (or the custom role's bundle), plus added, minus removed. `own` follows the role only. */
export function effectivePermissions(p: { role: RoleKey; added?: readonly string[]; removed?: readonly string[]; custom?: CustomRoleDef | null }): Set<PermissionKey> {
  // Guests hold only their role's defaults: they can't be given more or a custom role.
  const guest = p.role === "guest";
  const base = p.custom && !guest ? p.custom.permissions.filter(isPermissionKey) : ROLE_DEFAULTS[p.role] ?? [];
  const set = new Set<PermissionKey>(base.filter((k) => k !== "own"));
  if (!guest) for (const k of p.added ?? []) if (isPermissionKey(k) && k !== "own") set.add(k);
  for (const k of p.removed ?? []) if (isPermissionKey(k) && k !== "own") set.delete(k);
  if (p.role === "owner") { set.add("own"); set.add("grant.any"); } // the Owner always keeps both
  return set;
}

/** Whether someone holding `granter` may give or take away `key`. */
export function mayGrant(granter: ReadonlySet<PermissionKey>, key: PermissionKey): boolean {
  if (key === "own") return false;
  if (granter.has("grant.any")) return true;
  return granter.has("grant.management") && MANAGEMENT_PERMISSIONS.has(key) && granter.has(key);
}

/** Permissions that differ between two sets (given or taken away). */
export const permissionDiff = (before: ReadonlySet<PermissionKey>, after: ReadonlySet<PermissionKey>) => ({
  added: PERMISSION_KEYS.filter((k) => after.has(k) && !before.has(k)),
  removed: PERMISSION_KEYS.filter((k) => before.has(k) && !after.has(k)),
});

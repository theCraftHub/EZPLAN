import { describe, expect, it } from "vitest";
import { effectivePermissions, MANAGEMENT_PERMISSIONS, mayGrant, PERMISSIONS, ROLE_DEFAULTS, ROLE_KEYS, type PermissionKey } from "../src/permissions";

// The spec's tables, written out by hand so a slip in the code's grouping shows.
const PEOPLE = ["people.invite", "people.edit", "people.offboard", "people.join", "people.guests"];
const PLANS = ["plans.request", "plans.create", "plans.approve", "plans.master", "plans.seeAll", "plans.manageAll", "workspaces.manage"];
const SHARING = ["share.outside", "share.links", "share.download", "data.export"];
const FINANCE = ["finance.wages", "finance.budgets", "finance.budgetAccess", "finance.time"];
const AI = ["ai.use", "ai.credits", "ai.spending"];
const SECURITY = ["security.rules", "security.domains", "security.sessions", "security.audit", "security.settings", "security.connections"];
const SUPPORT = ["support.inbox", "support.safety"];
const SPEC_DEFAULTS: Record<string, string[]> = {
  owner: ["own", "grant.any", "finance.budgets", ...PEOPLE, ...PLANS, ...SHARING, ...SECURITY, ...SUPPORT, ...AI],
  super_admin: ["grant.any", ...PEOPLE, ...PLANS, ...SHARING, ...SECURITY, ...SUPPORT, ...AI],
  admin: ["grant.management", ...PEOPLE, ...PLANS, ...SHARING, "security.rules", "security.domains", "security.sessions", "security.connections", ...SUPPORT, ...AI],
  finance_admin: [...FINANCE, "ai.spending", "plans.seeAll", "plans.request", "ai.use"],
  security_admin: [...SECURITY, "people.offboard", "plans.request", "ai.use"],
  pmo: ["plans.seeAll", "plans.master", "plans.create", "plans.approve", "finance.time", "ai.use"],
  dept_admin: [...PEOPLE, ...PLANS, ...SHARING, "grant.management", "ai.use"],
  helpdesk: ["support.inbox", "security.sessions", "people.invite", "plans.request", "ai.use"],
  auditor: ["security.audit", "plans.seeAll", "plans.request", "ai.use"],
  member: ["plans.request", "share.outside", "share.links", "share.download", "ai.use"],
  guest: ["share.download"],
};
const sorted = (x: Iterable<string>) => [...x].sort();

describe("permissions", () => {
  it("has the spec's catalog: 34 permissions with plain names", () => {
    expect(PERMISSIONS).toHaveLength(34);
    expect(sorted(PERMISSIONS.map((p) => p.key))).toEqual(sorted(["own", "grant.any", "grant.management", ...PEOPLE, ...PLANS, ...SHARING, ...FINANCE, ...AI, ...SECURITY, ...SUPPORT]));
    expect(PERMISSIONS.find((p) => p.key === "finance.budgets")!.name).toBe("See every company budget");
  });

  it("each default role holds exactly its spec defaults", () => {
    expect(sorted(ROLE_KEYS)).toEqual(sorted(Object.keys(SPEC_DEFAULTS)));
    for (const role of ROLE_KEYS) {
      expect(sorted(ROLE_DEFAULTS[role]), role).toEqual(sorted(SPEC_DEFAULTS[role]!));
      expect(sorted(effectivePermissions({ role })), role).toEqual(sorted(SPEC_DEFAULTS[role]!));
    }
  });

  it("per person: defaults plus added, minus removed; a custom role replaces the defaults; own never changes", () => {
    const p = effectivePermissions({ role: "member", added: ["finance.wages", "nonsense"], removed: ["share.download"] });
    expect(p.has("finance.wages") && !p.has("share.download") && p.has("ai.use")).toBe(true);
    expect(effectivePermissions({ role: "member", added: ["own"] }).has("own")).toBe(false);
    const owner = effectivePermissions({ role: "owner", removed: ["own", "grant.any", "share.links"] });
    expect([owner.has("own"), owner.has("grant.any"), owner.has("share.links")]).toEqual([true, true, false]);
    const custom = effectivePermissions({ role: "member", custom: { permissions: ["plans.seeAll", "finance.time"], limited: false }, added: ["ai.use"] });
    expect(sorted(custom)).toEqual(["ai.use", "finance.time", "plans.seeAll"]);
    // Guests can't be given more, nor a custom role.
    expect(sorted(effectivePermissions({ role: "guest", added: ["plans.seeAll"], custom: { permissions: ["finance.wages"], limited: false } }))).toEqual(["share.download"]);
  });

  it("grant rules: global admins grant anything but ownership; management granters only management they hold", () => {
    const admin = effectivePermissions({ role: "admin" });
    expect(mayGrant(admin, "share.links")).toBe(true);
    expect(mayGrant(admin, "security.audit")).toBe(false); // management, but Admin doesn't hold it
    for (const k of ["finance.wages", "finance.budgets", "grant.any", "grant.management", "own"] as PermissionKey[]) expect(mayGrant(admin, k), k).toBe(false);
    const superAdmin = effectivePermissions({ role: "super_admin" });
    for (const k of ["finance.wages", "grant.any", "security.audit"] as PermissionKey[]) expect(mayGrant(superAdmin, k)).toBe(true);
    expect(mayGrant(superAdmin, "own")).toBe(false);
    expect(mayGrant(effectivePermissions({ role: "member" }), "ai.use")).toBe(false); // no grant.* at all
    expect(MANAGEMENT_PERMISSIONS.has("ai.spending") && !MANAGEMENT_PERMISSIONS.has("finance.time")).toBe(true);
  });

  it("existing role names keep what they could do before", () => {
    const has = (role: (typeof ROLE_KEYS)[number], ...keys: PermissionKey[]) => keys.every((k) => effectivePermissions({ role }).has(k));
    // Owner: seats, settings, people, audit. Admin: settings, people (not seats, not audit). Department admin: people.
    expect(has("owner", "own", "security.rules", "security.domains", "people.invite", "people.edit", "people.offboard", "security.audit", "security.sessions")).toBe(true);
    expect(has("admin", "security.rules", "security.domains", "people.invite", "people.edit", "people.offboard", "security.sessions", "workspaces.manage")).toBe(true);
    expect(has("admin", "own") || has("admin", "security.audit")).toBe(false);
    expect(has("dept_admin", "people.invite", "people.edit", "people.offboard")).toBe(true);
    expect(has("helpdesk", "people.invite", "security.sessions")).toBe(true);
    expect(has("auditor", "security.audit")).toBe(true);
    expect(has("member", "share.outside", "share.download")).toBe(true);
  });
});

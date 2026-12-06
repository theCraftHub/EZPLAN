/**
 * Company permissions: roles are default sets; people get permissions added or removed; custom
 * roles are named bundles; the grant rules and guardrails hold; department-limited holders act only
 * in their department; every change is audited (permission keys, never amounts). Both hosts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostFactory, TestHost } from "./contract";

const OWNER = "u-po|Pat Owner|pat@perm.test";
const SUPER = "u-ps|Sue Super|sue@perm.test";
const ADMIN = "u-pa|Al Admin|al@perm.test";
const DEPT = "u-pd|Dee Dept|dee@perm.test"; // Department admin of the first workspace
const MEM = "u-pm|Mo Member|mo@perm.test"; // first workspace
const YARD = "u-py|Yas Yard|yas@perm.test"; // Member in the Yard workspace
const AUD = "u-pu|Uli Audit|uli@perm.test";
const SEC = "u-pc|Cy Secure|cy@perm.test"; // Security Admin
const GUEST = "u-pg|Gus Guest|gus@outside.test";
const PLAN = "---\nrakuplan: 1\ntitle: Perm plan\n---\n## P1: Work\n- [ ] T1: Do (1d)";

export function permissionsContract(hostName: string, factory: HostFactory) {
  describe(`Permissions: ${hostName}`, () => {
    let host: TestHost;
    let org = "", ws = "", yard = "", plan = "";
    const req = async (method: string, path: string, body: unknown, user: string) => {
      const r = await host.fetch(path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, user);
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> };
    };
    const get = (path: string, user: string) => req("GET", path, undefined, user);
    const perms = (userId: string, body: unknown, by: string) => req("PUT", `/api/orgs/${org}/people/${userId}/permissions`, body, by);
    const mine = async (user: string) => ((await get(`/api/orgs/${org}`, user)).body.can?.permissions ?? []) as string[];

    beforeAll(async () => {
      host = await factory.start({ testAuth: true });
      ({ id: org, workspaceId: ws } = (await req("POST", "/api/orgs", { name: "Perm Co", people: 20 }, OWNER)).body as { id: string; workspaceId: string });
      yard = (await req("POST", `/api/orgs/${org}/workspaces`, { name: "Yard" }, OWNER)).body.id;
      const people = [
        { email: "sue@perm.test", role: "super_admin" }, { email: "al@perm.test", role: "admin" }, { email: "dee@perm.test", role: "dept_admin", workspaceId: ws },
        { email: "mo@perm.test", role: "member", workspaceId: ws }, { email: "yas@perm.test", role: "member", workspaceId: yard }, { email: "uli@perm.test", role: "auditor" },
        { email: "cy@perm.test", role: "security_admin" }, { email: "gus@outside.test", role: "guest" },
      ];
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people }, OWNER);
      expect(sent.status).toBe(201);
      for (const [i, u] of [SUPER, ADMIN, DEPT, MEM, YARD, AUD, SEC, GUEST].entries()) {
        expect((await req("POST", `/api/join/${(sent.body.invited[i].link as string).split("/join/")[1]}/accept`, {}, u)).status).toBe(200);
      }
      plan = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN }, OWNER)).body.id;
    }, 90_000);
    afterAll(async () => { await host?.stop(); });

    it("lists the catalog, each role's defaults and custom roles; people hold their role's defaults", async () => {
      const cat = (await get(`/api/orgs/${org}/permissions`, ADMIN)).body;
      expect(cat.catalog).toHaveLength(34);
      expect(cat.roles.map((r: { key: string }) => r.key)).toEqual(["owner", "super_admin", "admin", "finance_admin", "security_admin", "pmo", "dept_admin", "helpdesk", "auditor", "member", "guest"]);
      expect(cat.roles.find((r: { key: string }) => r.key === "dept_admin").limitedToDepartment).toBe(true);
      expect(cat.catalog.find((p: { key: string }) => p.key === "finance.wages")).toMatchObject({ management: false, grantable: false }); // for an Admin
      expect(cat.customRoles).toEqual([]);
      expect((await get(`/api/orgs/${org}/permissions`, MEM)).status).toBe(404); // Members don't open the console
      expect((await mine(OWNER)).sort()).toEqual(cat.roles.find((r: { key: string }) => r.key === "owner").defaults.sort());
      expect((await mine(AUD)).sort()).toEqual(["plans.request", "plans.seeAll", "security.audit", "ai.use"].sort());
      // Auditors read every company plan now (plans.seeAll), as viewers.
      expect((await get(`/api/plans/${plan}`, AUD)).body.role).toBe("viewer");
    });

    it("per person: add and remove; it takes effect on the next request and is audited by key", async () => {
      expect((await get(`/api/plans/${plan}/export`, MEM)).status).toBe(200);
      const dry = await perms("u-pm", { removed: ["share.download"], dryRun: true }, ADMIN);
      expect(dry.body).toMatchObject({ dryRun: true, changes: { added: [], removed: ["share.download"] } });
      expect((await get(`/api/plans/${plan}/export`, MEM)).status).toBe(200); // the preview changed nothing
      expect((await perms("u-pm", { removed: ["share.download"] }, ADMIN)).status).toBe(200);
      const refused = await get(`/api/plans/${plan}/export`, MEM);
      expect([refused.status, refused.body.error]).toEqual([403, "Your role can't download plan files."]);
      expect((await perms("u-pm", { removed: [], added: ["data.export"] }, ADMIN)).body.changes).toEqual({ added: ["share.download", "data.export"], removed: [] });
      expect((await get(`/api/plans/${plan}/export`, MEM)).status).toBe(200);
      const log = (await get(`/api/orgs/${org}/audit?action=permissions.changed`, OWNER)).body.items as { actor: string; target: string; detail: Record<string, unknown> }[];
      expect(log[0]).toMatchObject({ actor: "Al Admin", target: "mo@perm.test", detail: { added: ["share.download", "data.export"], removed: [] } });
      expect(log[1]!.detail).toEqual({ added: [], removed: ["share.download"] });
      expect((await perms("u-pm", { added: ["not.a.permission"] }, ADMIN)).status).toBe(400);
    });

    it("grant rules: Admins give only management permissions they hold; global admins give anything; ownership never moves", async () => {
      expect((await perms("u-pm", { added: ["share.links", "plans.approve"] }, ADMIN)).status).toBe(200);
      for (const k of ["security.audit", "finance.wages", "finance.budgets", "grant.any", "grant.management"]) {
        const r = await perms("u-pm", { added: ["share.links", k] }, ADMIN);
        expect([k, r.status]).toEqual([k, 403]);
      }
      expect((await perms("u-pa", { role: "finance_admin" }, ADMIN)).status).toBe(403); // not even themselves
      expect((await perms("u-ps", { role: "member" }, ADMIN)).body.error).toBe("They hold permissions you can't give."); // never someone more powerful
      // Super Admin: anything, themselves included (audited), but never ownership.
      expect((await perms("u-ps", { added: ["finance.wages"] }, SUPER)).status).toBe(200);
      expect((await get(`/api/orgs/${org}`, SUPER)).body.can.wages).toBe(true);
      expect((await perms("u-pm", { added: ["share.links", "plans.approve", "grant.management"] }, SUPER)).status).toBe(200);
      expect((await perms("u-pm", { added: ["own"] }, SUPER)).body.error).toMatch(/transfer/); // never given
      expect((await perms("u-pa", { role: "owner" }, SUPER)).body.error).toMatch(/transfer/);
      // Only the Owner changes the Owner; the Owner always keeps ownership and Grant any permission.
      expect((await perms("u-po", { removed: ["share.links"] }, SUPER)).body.error).toBe("Only an Owner can change an Owner.");
      expect((await perms("u-po", { removed: ["share.links"] }, OWNER)).status).toBe(200);
      expect((await perms("u-po", { removed: ["share.links", "grant.any"] }, OWNER)).body.error).toBe("The Owner always keeps Grant any permission.");
      expect((await perms("u-po", { role: "member" }, OWNER)).body.error).toMatch(/transfer/);
      expect((await perms("u-po", { removed: [] }, OWNER)).status).toBe(200);
      // Taking grant.any from a Super Admin is fine while the Owner keeps it.
      expect((await perms("u-ps", { removed: ["grant.any"], dryRun: true }, OWNER)).status).toBe(200);
      expect((await perms("u-pm", { added: [], removed: [] }, OWNER)).status).toBe(200); // Mo back to a plain Member
    });

    it("custom roles: made from permissions you may grant; changes preview who they affect; removing one reverts people to their role", async () => {
      expect((await req("POST", `/api/orgs/${org}/roles`, { name: "Payroll clerk", permissions: ["finance.wages"] }, ADMIN)).status).toBe(403);
      expect((await req("POST", `/api/orgs/${org}/roles`, { name: "Admin", permissions: ["share.links"] }, ADMIN)).status).toBe(409);
      expect((await req("POST", `/api/orgs/${org}/roles`, { name: "Coordinator", permissions: [] }, ADMIN)).status).toBe(400);
      const made = await req("POST", `/api/orgs/${org}/roles`, { name: "Coordinator", permissions: ["plans.request", "plans.seeAll", "share.download", "ai.use"] }, ADMIN);
      expect(made.status).toBe(201);
      const id = made.body.id as string;
      expect((await perms("u-py", { customRole: id }, ADMIN)).status).toBe(200);
      // plans.seeAll: Yas now reads the first workspace's plans too.
      expect((await get(`/api/plans/${plan}`, YARD)).body.role).toBe("viewer");
      const preview = await req("PUT", `/api/orgs/${org}/roles/${id}`, { permissions: ["plans.request", "share.download", "ai.use"], dryRun: true }, ADMIN);
      expect(preview.body).toMatchObject({ dryRun: true, affects: 1, changes: { added: [], removed: ["plans.seeAll"] } });
      expect((await get(`/api/plans/${plan}`, YARD)).status).toBe(200); // nothing changed yet
      expect((await req("PUT", `/api/orgs/${org}/roles/${id}`, { permissions: ["plans.request", "share.download", "ai.use"] }, ADMIN)).body.affects).toBe(1);
      expect((await get(`/api/plans/${plan}`, YARD)).status).toBe(404);
      expect((await get(`/api/orgs/${org}/roles`, ADMIN)).body.roles).toEqual([expect.objectContaining({ name: "Coordinator", people: 1 })]);
      expect((await req("DELETE", `/api/orgs/${org}/roles/${id}?dryRun=1`, undefined, ADMIN)).body).toEqual({ dryRun: true, affects: 1 });
      expect((await req("DELETE", `/api/orgs/${org}/roles/${id}`, undefined, ADMIN)).body).toEqual({ ok: true, affects: 1 });
      const people = (await get(`/api/orgs/${org}/people`, ADMIN)).body.people as { id: string; role: string; customRole: string | null }[];
      expect(people.find((p) => p.id === "u-py")).toMatchObject({ role: "member", customRole: null });
      const actions = ((await get(`/api/orgs/${org}/audit`, OWNER)).body.items as { action: string }[]).map((i) => i.action);
      expect(actions).toEqual(expect.arrayContaining(["role.created", "role.changed", "role.deleted"]));
    });

    it("department-limited holders act only within their department, and only give department-limited access", async () => {
      // Mo is a plain Member (company-wide): giving them more would reach the whole company.
      const wide = await perms("u-pm", { added: ["plans.approve"] }, DEPT);
      expect([wide.status, wide.body.error]).toEqual([403, "You can only give access limited to your department."]);
      const yas = await perms("u-py", { added: ["plans.master"] }, DEPT);
      expect([yas.status, yas.body.error]).toEqual([403, "Outside your department's workspaces."]);
      expect((await req("POST", `/api/orgs/${org}/workspaces`, { name: "Dee's own" }, DEPT)).status).toBe(403); // company-wide, not a department's
      const inv = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "new@perm.test", workspaceId: yard }, { email: "new2@perm.test", workspaceId: ws }, { email: "new3@perm.test", workspaceId: ws, added: ["plans.approve"] }], dryRun: true }, DEPT);
      expect(inv.body.rows.map((r: { problem?: string }) => r.problem ?? "ok")).toEqual(["Outside your department's workspaces.", "ok", "You can only give access limited to your department."]);
      // Their custom roles are always limited; giving one to someone in their department works.
      const role = await req("POST", `/api/orgs/${org}/roles`, { name: "Site planner", permissions: ["plans.approve", "plans.master"], limited: false }, DEPT);
      expect(role.body).toMatchObject({ limited: true });
      expect((await req("POST", `/api/orgs/${org}/roles`, { name: "Credits", permissions: ["ai.credits"] }, DEPT)).status).toBe(403); // not department-scoped
      expect((await perms("u-pm", { customRole: role.body.id }, DEPT)).status).toBe(200);
      expect((await perms("u-pm", { customRole: null }, DEPT)).status).toBe(200);
      // Roles outside their reach: a company-wide one, and a limited one held by someone in another workspace.
      const wideRole = (await req("POST", `/api/orgs/${org}/roles`, { name: "Wide", permissions: ["plans.approve"] }, ADMIN)).body.id as string;
      expect((await req("PUT", `/api/orgs/${org}/roles/${wideRole}`, { permissions: ["plans.master"] }, DEPT)).body.error).toBe("That role isn't limited to a department.");
      expect((await req("DELETE", `/api/orgs/${org}/roles/${wideRole}`, undefined, DEPT)).status).toBe(403);
      const yardRole = (await req("POST", `/api/orgs/${org}/roles`, { name: "Yard planner", permissions: ["plans.approve", "plans.request", "ai.use"], limited: true }, OWNER)).body.id as string;
      expect((await perms("u-py", { customRole: yardRole }, OWNER)).status).toBe(200);
      const out = await req("PUT", `/api/orgs/${org}/roles/${yardRole}`, { permissions: ["plans.approve", "plans.master", "plans.request", "ai.use"] }, DEPT);
      expect([out.status, out.body.error]).toEqual([403, "Yas Yard: Outside your department's workspaces."]);
      expect((await req("DELETE", `/api/orgs/${org}/roles/${yardRole}`, undefined, DEPT)).status).toBe(403);
      expect((await perms("u-py", { customRole: null }, OWNER)).status).toBe(200);
    });

    it("the person panel learns whether the viewer may change someone (and why not), their custom role by id, and whether the viewer is department-limited", async () => {
      const panel = async (userId: string, by: string) => (await get(`/api/orgs/${org}/people/${userId}`, by)).body;
      expect((await panel("u-pm", DEPT)).edit).toEqual({ ok: true, reason: null });
      expect((await panel("u-py", DEPT)).edit).toEqual({ ok: false, reason: "Outside your department's workspaces." });
      expect((await panel("u-ps", ADMIN)).edit).toEqual({ ok: false, reason: "They hold permissions you can't give." });
      expect((await panel("u-po", ADMIN)).edit).toEqual({ ok: false, reason: "Only an Owner can change an Owner." });
      expect((await panel("u-pm", OWNER)).edit.ok).toBe(true);
      expect([(await get(`/api/orgs/${org}/permissions`, DEPT)).body.limited, (await get(`/api/orgs/${org}/permissions`, ADMIN)).body.limited]).toEqual([true, false]);
      const role = (await req("POST", `/api/orgs/${org}/roles`, { name: "Panel role", permissions: ["plans.approve"] }, OWNER)).body.id as string;
      expect((await perms("u-pm", { customRole: role }, OWNER)).status).toBe(200);
      expect((await panel("u-pm", OWNER)).person).toMatchObject({ customRole: "Panel role", customRoleId: role });
      expect((await perms("u-pm", { customRole: null }, OWNER)).status).toBe(200);
      expect((await req("DELETE", `/api/orgs/${org}/roles/${role}`, undefined, OWNER)).status).toBe(200);
      expect((await panel("u-pm", OWNER)).person.customRoleId).toBeNull();
    });

    it("invites carry extra permissions, within what the inviter may grant", async () => {
      const byAdmin = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "fin@perm.test", role: "member", added: ["finance.time"] }, { email: "fa@perm.test", role: "finance_admin" }], dryRun: true }, ADMIN);
      expect(byAdmin.body.rows.map((r: { problem?: string }) => r.problem)).toEqual(['You can\'t give "See and export everyone\'s logged time (hours)".', "You can't make someone Finance admin."]);
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "fin@perm.test", role: "member", added: ["finance.time"] }] }, OWNER);
      await req("POST", `/api/join/${(sent.body.invited[0].link as string).split("/join/")[1]}/accept`, {}, "u-pf|Fin Person|fin@perm.test");
      const p = ((await get(`/api/orgs/${org}/people`, OWNER)).body.people as { id: string; added: string[] }[]).find((x) => x.id === "u-pf");
      expect(p!.added).toEqual(["finance.time"]);
    });

    it("escalation: a stored role hidden behind a custom role counts as granted (setting it, and removing the custom role)", async () => {
      const c = (await req("POST", `/api/orgs/${org}/roles`, { name: "Cover", permissions: ["plans.request", "share.download", "ai.use"] }, ADMIN)).body.id as string;
      // Admin on themselves: refused before anything else (an Admin can't act on someone holding grant.management).
      expect((await perms("u-pa", { role: "super_admin", customRole: c }, ADMIN)).status).toBe(403);
      // On a Member they can reach: the new role's defaults count, even with the custom role on top.
      const masked = await perms("u-pm", { role: "super_admin", customRole: c }, ADMIN);
      expect([masked.status, masked.body.error]).toEqual([403, "You can't make someone Super admin."]);
      // The Owner may; then the Admin removing the custom role would give Mo Super Admin's defaults: refused.
      expect((await perms("u-pm", { role: "finance_admin", customRole: c }, OWNER)).status).toBe(200);
      const del = await req("DELETE", `/api/orgs/${org}/roles/${c}`, undefined, ADMIN);
      expect([del.status, del.body.error]).toEqual([403, 'Mo Member: You can\'t give "See and set wages and department rates".']);
      expect((await req("PUT", `/api/orgs/${org}/roles/${c}`, { permissions: ["plans.request", "ai.use"] }, ADMIN)).status).toBe(200); // a loss they may give
      expect((await perms("u-pm", { role: "member", customRole: null, added: [], removed: [] }, OWNER)).status).toBe(200);
      expect((await req("DELETE", `/api/orgs/${org}/roles/${c}`, undefined, ADMIN)).status).toBe(200);
      expect((await req("PUT", `/api/orgs/${org}/roles/${(await req("POST", `/api/orgs/${org}/roles`, { name: "Temp", permissions: ["ai.use"] }, ADMIN)).body.id}`, { name: "super admin" }, ADMIN)).status).toBe(409); // built-in name
    });

    it("escalation: a role the Owner holds can only be changed or removed by the Owner", async () => {
      const r = (await req("POST", `/api/orgs/${org}/roles`, { name: "Owner extras", permissions: ["plans.request", "ai.use"] }, SUPER)).body.id as string;
      expect((await perms("u-po", { customRole: r }, OWNER)).status).toBe(200);
      expect((await req("DELETE", `/api/orgs/${org}/roles/${r}`, undefined, SUPER)).body.error).toBe("Pat Owner: Only an Owner can change an Owner.");
      expect((await req("PUT", `/api/orgs/${org}/roles/${r}`, { permissions: ["ai.use"] }, SUPER)).status).toBe(403);
      expect((await perms("u-po", { customRole: null }, OWNER)).status).toBe(200);
      expect((await req("DELETE", `/api/orgs/${org}/roles/${r}`, undefined, SUPER)).status).toBe(200);
    });

    it("escalation: undo re-checks the grant rules for each person", async () => {
      const made = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "role", value: "finance_admin", ids: ["u-pm"] }, SUPER);
      expect(made.body.changes).toHaveLength(1);
      const undo = await req("POST", `/api/orgs/${org}/undo/${made.body.undoId}`, {}, ADMIN);
      expect(undo.body).toMatchObject({ ok: true, restored: 0, skipped: [{ id: "u-pm", reason: "They hold permissions you can't give." }] });
      expect(((await get(`/api/orgs/${org}/people`, OWNER)).body.people as { id: string; role: string }[]).find((p) => p.id === "u-pm")!.role).toBe("finance_admin");
      expect((await perms("u-pm", { role: "member" }, OWNER)).status).toBe(200);
    });

    it("escalation: Guests hold only their defaults; Security Admins can't act on Super Admins; the last grant.any holder keeps it", async () => {
      expect((await perms("u-pg", { added: ["plans.seeAll"] }, OWNER)).body.error).toBe("Guests can't be given other permissions or custom roles.");
      const guestInvite = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "g2@other.test", role: "guest", added: ["plans.seeAll"] }], dryRun: true }, OWNER);
      expect(guestInvite.body.rows[0].problem).toBe("Guests can't be given other permissions or custom roles.");
      const sec = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "deactivate", ids: ["u-ps", "u-pm"], dryRun: true }, SEC);
      expect(sec.body.skipped).toEqual([expect.objectContaining({ id: "u-ps", reason: "They hold permissions you can't give." })]);
      expect(sec.body.changes.map((c: { id: string }) => c.id)).toEqual(["u-pm"]); // a Member, yes
      // With the Owner gone (deactivated), the Super Admin is the last one who may grant anything.
      await host.sql!(`UPDATE org_members SET status = 'deactivated' WHERE org_id = ? AND user_id = 'u-po'`, [org]);
      const last = await perms("u-ps", { removed: ["grant.any"] }, SUPER);
      await host.sql!(`UPDATE org_members SET status = 'active' WHERE org_id = ? AND user_id = 'u-po'`, [org]);
      expect([last.status, last.body.error]).toEqual([403, "Someone in the company must keep Grant any permission."]);
    });

    it("people who were in the company before keep what they could do (old role names map)", async () => {
      // A row as migration 26 leaves an existing Admin: the old role name, no added or removed permissions.
      await req("GET", "/api/me", undefined, "u-pl|Lee Legacy|lee@perm.test");
      await host.sql!(`INSERT INTO org_members (org_id, user_id, role, status, department, workspaces, source, joined_at) VALUES (?, 'u-pl', 'admin', 'active', NULL, ?, 'invite', 1)`, [org, JSON.stringify([ws])]);
      await host.sql!(`INSERT INTO members (workspace_id, user_id, role) VALUES (?, 'u-pl', 'manager'), (?, 'u-pl', 'manager')`, [ws, yard]);
      const o = (await get(`/api/orgs/${org}`, "u-pl|Lee Legacy|lee@perm.test")).body;
      expect(o.can).toMatchObject({ settings: true, seats: false, people: true, audit: false, wages: false });
      expect((await get(`/api/plans/${plan}`, "u-pl|Lee Legacy|lee@perm.test")).body.role).toBe("manager");
    });

    it("escalation: a Department admin can't move people (or restore them by undo) out of their department", async () => {
      const x = (await req("POST", `/api/orgs/${org}/roles`, { name: "Site lead", permissions: ["people.edit", "plans.manageAll", "plans.approve", "share.outside"] }, DEPT)).body.id as string;
      expect((await perms("u-pm", { customRole: x }, DEPT)).status).toBe(200);
      const moved = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "workspace", value: yard, ids: ["u-pm"], dryRun: true }, DEPT);
      expect(moved.body.skipped).toEqual([expect.objectContaining({ id: "u-pm", reason: "Outside your department's workspaces." })]);
      expect((await perms("u-pm", { customRole: null }, DEPT)).status).toBe(200);
      expect((await req("DELETE", `/api/orgs/${org}/roles/${x}`, undefined, DEPT)).status).toBe(200);
      // The Owner moves Yas into Dee's workspace; Dee undoing it would put Yas back in Yard: skipped.
      const ownerMove = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "workspace", value: ws, ids: ["u-py"] }, OWNER);
      const undo = await req("POST", `/api/orgs/${org}/undo/${ownerMove.body.undoId}`, {}, DEPT);
      expect(undo.body).toMatchObject({ restored: 0, skipped: [{ id: "u-py", reason: "Outside your department's workspaces." }] });
      expect((await req("POST", `/api/orgs/${org}/undo/${ownerMove.body.undoId}`, {}, OWNER)).body).toMatchObject({ ok: true, restored: 1 });
    });

    it("escalation: offboarding someone already deactivated has the same limits", async () => {
      const off = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "deactivate", ids: ["u-ps"] }, OWNER);
      expect(off.body.changes).toHaveLength(1);
      expect((await req("POST", `/api/orgs/${org}/offboard/u-ps`, { dryRun: true }, SEC)).body.error).toBe("They hold permissions you can't give.");
      expect((await req("POST", `/api/orgs/${org}/offboard/u-ps`, { dryRun: true }, DEPT)).status).toBe(403);
      await host.sql!(`UPDATE org_members SET status = 'deactivated' WHERE org_id = ? AND user_id = 'u-po'`, [org]);
      const owner = await req("POST", `/api/orgs/${org}/offboard/u-po`, { dryRun: true }, ADMIN);
      await host.sql!(`UPDATE org_members SET status = 'active' WHERE org_id = ? AND user_id = 'u-po'`, [org]);
      expect(owner.body.error).toBe("Only an Owner can change an Owner.");
      expect((await req("POST", `/api/orgs/${org}/undo/${off.body.undoId}`, {}, OWNER)).body).toMatchObject({ ok: true, restored: 1 });
    });

    it("escalation: undoing a cancelled invite re-checks what it carries; plan owners named within the department", async () => {
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "extra@perm.test", workspaceId: ws, added: ["plans.approve"] }] }, OWNER);
      expect(sent.status).toBe(201);
      const inviteId = ((await get(`/api/orgs/${org}/people`, OWNER)).body.people as { id: string; email: string }[]).find((p) => p.email === "extra@perm.test")!.id;
      const cancel = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "cancel", ids: [inviteId] }, OWNER);
      const undo = await req("POST", `/api/orgs/${org}/undo/${cancel.body.undoId}`, {}, DEPT);
      expect(undo.body).toMatchObject({ restored: 0, skipped: [{ id: inviteId, reason: "You can only give access limited to your department." }] });
      // Changing an orphaned plan's owner: a Department admin may only name someone in their department, never themselves.
      const orphan = (await req("POST", "/api/plans", { workspaceId: ws, text: "---\nrakuplan: 1\ntitle: Left behind\n---\n## P1: Work\n- [ ] T1: Do (1d)" }, OWNER)).body.id as string;
      await host.sql!(`INSERT INTO users (id, name, email, created_at) VALUES ('u-gone', 'Gone Person', 'gone@elsewhere.test', 0)`);
      await host.sql!(`UPDATE plans SET created_by = 'u-gone' WHERE id = ?`, [orphan]);
      const outside = await req("POST", `/api/orgs/${org}/plans/${orphan}/owner`, { userId: "u-py" }, DEPT);
      expect(outside.status).toBe(400);
      expect((await req("POST", `/api/orgs/${org}/plans/${orphan}/owner`, { userId: "u-pd" }, DEPT)).status).toBe(403);
      expect((await req("POST", `/api/orgs/${org}/plans/${plan}/owner`, { userId: "u-pm" }, DEPT)).status).toBe(409); // its maker is still here
      expect((await get(`/api/orgs/${org}/orphans`, DEPT)).status).toBe(200);
    });

    it("changing someone to Guest clears what was added (bulk and per person)", async () => {
      expect((await perms("u-pm", { added: ["data.export"] }, OWNER)).status).toBe(200);
      const bulk = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "role", value: "guest", ids: ["u-pm"] }, OWNER);
      expect([bulk.body.changes.length, bulk.body.skipped.length]).toEqual([1, 0]);
      expect((await perms("u-pm", { role: "member", added: ["data.export"] }, OWNER)).status).toBe(200);
      const put = await perms("u-pm", { role: "guest" }, OWNER);
      expect([put.status, put.body.permissions]).toEqual([200, ["share.download"]]);
      expect((await perms("u-pm", { role: "member" }, OWNER)).status).toBe(200);
      const p = ((await get(`/api/orgs/${org}/people`, OWNER)).body.people as { id: string; added: string[] }[]).find((x) => x.id === "u-pm")!;
      expect(p.added).toEqual([]);
    });

    it("escalation: a Department admin's offboarding hands over only their department's plans and tasks; orphans are theirs only", async () => {
      // Members ask for company plans; approved, the plan is theirs.
      const asked = (await req("POST", `/api/workspaces/${ws}/plan-requests`, { text: "---\nrakuplan: 1\ntitle: Mo's own\n---\n## P1: Work\n- [ ] T1: Do (1d)" }, MEM)).body.id as string;
      const mine = (await req("POST", `/api/plan-requests/${asked}`, { decision: "approve" }, OWNER)).body.planId as string;
      const yardMade = (await req("POST", "/api/plans", { workspaceId: yard, text: "---\nrakuplan: 1\ntitle: Yard build\n---\n## P1: Work\n- [ ] T1: Dig (1d)" }, OWNER)).body.id as string;
      await host.sql!(`UPDATE plans SET created_by = 'u-pm' WHERE id = ?`, [yardMade]);
      const yardTask = (await req("POST", "/api/plans", { workspaceId: yard, text: "---\nrakuplan: 1\ntitle: Yard tasks\n---\n## P1: Work\n- [ ] T1: Fence (1d)\n  owner: Mo Member" }, OWNER)).body.id as string;
      const dry = await req("POST", `/api/orgs/${org}/offboard/u-pm`, { dryRun: true }, DEPT);
      expect(dry.body.plans).toEqual([{ id: mine, title: "Mo's own" }]);
      expect(dry.body.tasks).toEqual([]);
      expect(dry.body.leftForAdmin.map((p: { title: string; workspace: string }) => [p.title, p.workspace]).sort()).toEqual([["Yard build", "Yard"], ["Yard tasks", "Yard"]]);
      // Not to themselves (a plan's maker sees its budget; they don't hold finance.budgets).
      expect((dry.body.recipients as { id: string }[]).map((p) => p.id)).not.toContain("u-pd");
      const done = await req("POST", `/api/orgs/${org}/offboard/u-pm`, { transferTo: dry.body.recipients[0].id }, DEPT);
      expect(done.status).toBe(200);
      expect((await get(`/api/plans/${yardMade}`, DEPT)).status).toBe(404); // no access given outside the department
      expect((await get(`/api/plans/${yardTask}`, DEPT)).status).toBe(404);
      expect((await get(`/api/plans/${yardTask}`, OWNER)).body.plan.phases[0].tasks[0].owner).toBe("Mo Member");
      // Orphans: Mo's Yard plan is one; Dee doesn't see it, the Owner does.
      expect(((await get(`/api/orgs/${org}/orphans`, DEPT)).body.plans as { id: string }[]).map((p) => p.id)).not.toContain(yardMade);
      expect(((await get(`/api/orgs/${org}/orphans`, OWNER)).body.plans as { id: string }[]).map((p) => p.id)).toContain(yardMade);
      expect(((await get(`/api/orgs/${org}/orphans`, DEPT)).body.recipients as { id: string }[]).map((p) => p.id)).not.toContain("u-py");
      expect((await req("POST", `/api/orgs/${org}/people/bulk`, { action: "reactivate", ids: ["u-pm"] }, OWNER)).body.changes).toHaveLength(1);
    });

    it("changing an invite to Guest clears its extras rather than refusing", async () => {
      await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "later@perm.test", added: ["data.export"] }] }, OWNER);
      const id = ((await get(`/api/orgs/${org}/people`, OWNER)).body.people as { id: string; email: string }[]).find((p) => p.email === "later@perm.test")!.id;
      const r = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "role", value: "guest", ids: [id] }, OWNER);
      expect([r.body.changes.length, r.body.skipped.length]).toEqual([1, 0]);
      expect(((await get(`/api/orgs/${org}/people`, OWNER)).body.people as { id: string; added: string[] }[]).find((p) => p.id === id)!.added).toEqual([]);
    });

    it("ownership moves only by transfer: the Owner picks an active member; the old Owner becomes Super Admin", async () => {
      expect((await req("POST", `/api/orgs/${org}/transfer`, { userId: "u-pa" }, SUPER)).status).toBe(403);
      expect((await req("POST", `/api/orgs/${org}/transfer`, { userId: "u-pg" }, OWNER)).status).toBe(400); // a Guest
      const dry = await req("POST", `/api/orgs/${org}/transfer`, { userId: "u-pa", dryRun: true }, OWNER);
      expect(dry.body).toMatchObject({ dryRun: true, from: { id: "u-po", role: "super_admin" }, to: { id: "u-pa", role: "owner" } });
      expect((await get(`/api/orgs/${org}`, OWNER)).body.role).toBe("owner"); // the preview changed nothing
      expect((await req("POST", `/api/orgs/${org}/transfer`, { userId: "u-pa" }, OWNER)).status).toBe(200);
      expect([(await get(`/api/orgs/${org}`, ADMIN)).body.role, (await get(`/api/orgs/${org}`, OWNER)).body.role]).toEqual(["owner", "super_admin"]);
      expect((await get(`/api/orgs/${org}`, ADMIN)).body.can.seats).toBe(true);
      expect(((await get(`/api/orgs/${org}/audit?action=ownership.transferred`, ADMIN)).body.items as { target: string }[])[0]!.target).toBe("al@perm.test");
    });

    it("audit lines for permission changes hold keys and names, never amounts", async () => {
      const items = (await get(`/api/orgs/${org}/audit`, ADMIN)).body.items as { action: string; detail: Record<string, unknown> }[];
      const perm = items.filter((i) => i.action === "permissions.changed");
      expect(perm.length).toBeGreaterThanOrEqual(6);
      for (const i of perm) expect(JSON.stringify(i.detail)).not.toMatch(/\d/);
    });
  });
}

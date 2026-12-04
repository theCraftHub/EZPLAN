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
      ];
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people }, OWNER);
      expect(sent.status).toBe(201);
      for (const [i, u] of [SUPER, ADMIN, DEPT, MEM, YARD, AUD].entries()) {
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
      expect((await perms("u-pm", { removed: [], added: ["share.links"] }, ADMIN)).body.changes).toEqual({ added: ["share.links", "share.download"], removed: [] });
      expect((await get(`/api/plans/${plan}/export`, MEM)).status).toBe(200);
      const log = (await get(`/api/orgs/${org}/audit?action=permissions.changed`, OWNER)).body.items as { actor: string; target: string; detail: Record<string, unknown> }[];
      expect(log[0]).toMatchObject({ actor: "Al Admin", target: "mo@perm.test", detail: { added: ["share.links", "share.download"], removed: [] } });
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
      expect((await perms("u-ps", { role: "member" }, ADMIN)).body.error).toBe("You can't make someone Member."); // that takes away grant.any
      // Super Admin: anything, themselves included (audited), but never ownership.
      expect((await perms("u-ps", { added: ["finance.wages"] }, SUPER)).status).toBe(200);
      expect((await get(`/api/orgs/${org}`, SUPER)).body.can.wages).toBe(true);
      expect((await perms("u-pm", { added: ["share.links", "plans.approve", "grant.management"] }, SUPER)).status).toBe(200);
      expect((await perms("u-pm", { added: ["own"] }, SUPER)).body.error).toMatch(/transfer/); // never given
      expect((await perms("u-pa", { role: "owner" }, SUPER)).body.error).toMatch(/transfer/);
      // Only the Owner changes the Owner; the Owner always keeps ownership and Grant any permission.
      expect((await perms("u-po", { removed: ["share.links"] }, SUPER)).body.error).toBe("Only the Owner can change the Owner's permissions.");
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

    it("department-limited holders act only within their department", async () => {
      expect((await perms("u-pm", { added: ["plans.approve", "plans.master"] }, DEPT)).status).toBe(200); // same workspace, management they hold
      const yas = await perms("u-py", { added: ["plans.master"] }, DEPT);
      expect([yas.status, yas.body.error]).toEqual([403, "Outside your department's workspaces."]);
      expect((await perms("u-pm", { added: ["plans.approve", "plans.master", "share.links"] }, DEPT)).status).toBe(403); // Sharing isn't theirs to give
      expect((await req("POST", `/api/orgs/${org}/workspaces`, { name: "Dee's own" }, DEPT)).status).toBe(403); // company-wide, not a department's
      const inv = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "new@perm.test", workspaceId: yard }, { email: "new2@perm.test", workspaceId: ws }], dryRun: true }, DEPT);
      expect(inv.body.rows.map((r: { problem?: string }) => r.problem ?? "ok")).toEqual(["Outside your department's workspaces.", "ok"]);
    });

    it("invites carry extra permissions, within what the inviter may grant", async () => {
      const byAdmin = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "fin@perm.test", role: "member", added: ["finance.time"] }, { email: "fa@perm.test", role: "finance_admin" }], dryRun: true }, ADMIN);
      expect(byAdmin.body.rows.map((r: { problem?: string }) => r.problem)).toEqual(['You can\'t give "See and export everyone\'s logged time (hours)".', "You can't make someone Finance admin."]);
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people: [{ email: "fin@perm.test", role: "member", added: ["finance.time"] }] }, OWNER);
      await req("POST", `/api/join/${(sent.body.invited[0].link as string).split("/join/")[1]}/accept`, {}, "u-pf|Fin Person|fin@perm.test");
      const p = ((await get(`/api/orgs/${org}/people`, OWNER)).body.people as { id: string; added: string[] }[]).find((x) => x.id === "u-pf");
      expect(p!.added).toEqual(["finance.time"]);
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

    it("audit lines for permission changes hold keys and names, never amounts", async () => {
      const items = (await get(`/api/orgs/${org}/audit`, OWNER)).body.items as { action: string; detail: Record<string, unknown> }[];
      const perm = items.filter((i) => i.action === "permissions.changed");
      expect(perm.length).toBeGreaterThanOrEqual(6);
      for (const i of perm) expect(JSON.stringify(i.detail)).not.toMatch(/\d/);
    });
  });
}

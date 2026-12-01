/**
 * Money access, task 1: the Finance Admin company role and "Who can see the budget" per plan.
 * The plan's own managers (its maker), the company's Owner and Finance Admins always see it; chosen
 * people and departments are added per plan; everyone else doesn't. Company Admins manage every
 * workspace, but that alone doesn't show them budgets. Written once, run on both hosts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostFactory, TestHost } from "./contract";

const OWNER = "u-bo|Bea Owner|bea@budget.test";
const ADMIN = "u-ba|Abe Admin|abe@budget.test";
const FIN = "u-bf|Fay Finance|fay@budget.test";
const MEM = "u-bm|Max Member|max@budget.test"; // Field Ops
const MEM2 = "u-bn|Nia Member|nia@budget.test"; // Office
const HELP = "u-bh|Hal Help|hal@budget.test";
const AUD = "u-bu|Uma Audit|uma@budget.test";
const EDI = "u-be|Eli Editor|eli@outside.test"; // invited to one plan as editor
const SOLO = "u-bs|Sol Solo|sol@solo.test"; // personal workspace
const VIC = "u-bv|Vic Viewer|vic@solo.test";

const PLAN = "---\nrakuplan: 1\ntitle: Depot fit-out\n---\n## P1: Work\n- [ ] T1: Wiring (2d) cost: 1200/950";

export function budgetAccessContract(hostName: string, factory: HostFactory) {
  describe(`Budget access: ${hostName}`, () => {
    let host: TestHost;
    let org = "", ws = "", plan = "", solo = "";
    const req = async (method: string, path: string, body: unknown, user: string) => {
      const r = await host.fetch(path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, user);
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> };
    };
    const get = (path: string, user: string) => req("GET", path, undefined, user);
    const sees = async (user: string, id = plan) => {
      const r = await get(`/api/plans/${id}`, user);
      return r.status === 200 ? (r.body.canSeeBudget as boolean) : r.status;
    };
    const acceptPlanInvite = async (id: string, by: string, email: string, role: string, user: string) => {
      const link = (await req("POST", `/api/plans/${id}/invites`, { email, role }, by)).body.link as string;
      expect((await req("POST", `/api/invites/${link.split("/invite/")[1]}/accept`, {}, user)).status).toBe(200);
    };

    beforeAll(async () => {
      host = await factory.start({ testAuth: true });
      ({ id: org, workspaceId: ws } = (await req("POST", "/api/orgs", { name: "Budget Builders", people: 20 }, OWNER)).body as { id: string; workspaceId: string });
      const people = [
        { email: "abe@budget.test", role: "admin" },
        { email: "fay@budget.test", role: "finance_admin" },
        { email: "max@budget.test", role: "member", department: "Field Ops" },
        { email: "nia@budget.test", role: "member", department: "Office" },
        { email: "hal@budget.test", role: "helpdesk" },
        { email: "uma@budget.test", role: "auditor" },
      ];
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people }, OWNER);
      expect(sent.status).toBe(201);
      const users = [ADMIN, FIN, MEM, MEM2, HELP, AUD];
      for (const [i, inv] of (sent.body.invited as { link: string }[]).entries()) {
        expect((await req("POST", `/api/join/${inv.link.split("/join/")[1]}/accept`, {}, users[i]!)).status).toBe(200);
      }
      plan = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN }, OWNER)).body.id;
      await acceptPlanInvite(plan, OWNER, "eli@outside.test", "editor", EDI);
      solo = (await req("POST", "/api/plans", { text: PLAN }, SOLO)).body.id;
      await acceptPlanInvite(solo, SOLO, "vic@solo.test", "viewer", VIC);
    }, 90_000);
    afterAll(async () => { await host?.stop(); });

    it("Finance Admin: a company role that reads every company workspace", async () => {
      expect((await get("/api/orgs", FIN)).body.orgs[0]).toMatchObject({ role: "finance_admin", console: true });
      expect((await get(`/api/orgs/${org}`, FIN)).body.can).toMatchObject({ settings: false, seats: false, people: false, audit: false, wages: true });
      // Wages are Finance Admins' alone: not the Owner's, not Admins'.
      expect((await get(`/api/orgs/${org}`, OWNER)).body.can.wages).toBe(false);
      expect((await get(`/api/orgs/${org}`, ADMIN)).body.can.wages).toBe(false);
      expect((await get(`/api/orgs/${org}`, HELP)).body.can.wages).toBe(false);
      expect((await get(`/api/plans/${plan}`, FIN)).body.role).toBe("viewer");
      // A workspace added later reaches Finance Admins too, as viewers.
      const added = await req("POST", `/api/orgs/${org}/workspaces`, { name: "Second site" }, OWNER);
      expect(added.status).toBe(201);
      const rows = await host.sql!(`SELECT m.workspace_id, m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = 'u-bf' AND w.org_id = ?`, [org]);
      expect(rows.map((r) => [r.workspace_id, r.role]).sort()).toEqual([[added.body.id, "viewer"], [ws, "viewer"]].sort());
    });

    it("by default only the plan's maker, the Owner and Finance Admins see a new plan's budget", async () => {
      expect([await sees(OWNER), await sees(FIN)]).toEqual([true, true]);
      expect((await get(`/api/plans/${plan}`, ADMIN)).body.role).toBe("manager"); // manages the workspace as Admin...
      expect(await sees(ADMIN)).toBe(false); // ...which doesn't show the budget
      expect([await sees(MEM), await sees(MEM2), await sees(EDI)]).toEqual([false, false, false]);
      // An Admin's own plan is theirs: they made it.
      const own = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN }, ADMIN)).body.id;
      expect([await sees(ADMIN, own), await sees(OWNER, own), await sees(FIN, own), await sees(MEM, own)]).toEqual([true, true, true, false]);
      expect([await sees(HELP), await sees(AUD)]).toEqual([404, 404]); // no plan access at all
      const list = await get(`/api/plans/${plan}/budget-access`, FIN);
      expect(list.status).toBe(200);
      expect(list.body).toEqual({ canManage: true, grants: { users: [], departments: [] }, always: ["Plan managers", "Owner", "Finance admins"] });
      for (const u of [MEM, ADMIN]) {
        const denied = await get(`/api/plans/${plan}/budget-access`, u);
        expect(denied.status).toBe(403);
        expect(denied.body.error).toBeTruthy();
      }
    });

    it("only the plan's own managers, the Owner and Finance Admins change who sees it", async () => {
      for (const u of [MEM, EDI, ADMIN]) {
        const r = await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [{ id: "u-bm" }], departments: [] } }, u);
        expect(r.status).toBe(403);
        expect(r.body.error).toMatch(/budget/i);
      }
      expect((await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [{ id: "u-bm" }], departments: [] } }, HELP)).status).toBe(404);
      expect(await sees(MEM)).toBe(false);
    });

    it("a granted person sees it; a granted department's members see it; removing takes it away", async () => {
      const one = await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [{ id: "u-bm" }], departments: [] } }, FIN);
      expect(one.status).toBe(200);
      expect(one.body.grants).toEqual({ users: [{ id: "u-bm", name: "Max Member" }], departments: [] });
      expect([await sees(MEM), await sees(MEM2), await sees(EDI)]).toEqual([true, false, false]);

      const dept = await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [], departments: [" office "] } }, OWNER);
      expect(dept.status).toBe(200);
      expect(dept.body.grants).toEqual({ users: [], departments: ["Office"] });
      expect([await sees(MEM), await sees(MEM2)]).toEqual([false, true]);
      const read = await get(`/api/plans/${plan}/budget-access`, MEM2);
      expect(read.body).toMatchObject({ canManage: false, grants: { departments: ["Office"] } }); // sees it, can't change it
      expect((await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [], departments: [] } }, MEM2)).status).toBe(403);

      // An Admin added by name sees it, but still can't change who does.
      expect((await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [{ id: "u-ba" }], departments: ["Office"] } }, FIN)).status).toBe(200);
      expect(await sees(ADMIN)).toBe(true);
      expect((await get(`/api/plans/${plan}/budget-access`, ADMIN)).body.canManage).toBe(false);
      expect((await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [], departments: [] } }, ADMIN)).status).toBe(403);

      expect((await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [], departments: [] } }, OWNER)).status).toBe(200);
      expect([await sees(MEM), await sees(MEM2), await sees(ADMIN)]).toEqual([false, false, false]);
    });

    it("only people who can open the plan can be added", async () => {
      const r = await req("PUT", `/api/plans/${plan}/budget-access`, { grants: { users: [{ id: "u-bs" }], departments: [] } }, OWNER);
      expect(r.status).toBe(400);
      expect(r.body.error).toBeTruthy();
    });

    it("changes on company plans are audited without any amounts", async () => {
      const items = (await get(`/api/orgs/${org}/audit?action=budget.access`, OWNER)).body.items as { target: string; detail: Record<string, unknown> }[];
      expect(items.length).toBeGreaterThanOrEqual(4);
      expect(items.at(-1)!.target).toBe("Depot fit-out");
      for (const i of items) expect(JSON.stringify(i.detail)).not.toMatch(/\d|cost|rate/i);
    });

    it("personal plans: the manager sees it, viewers only when added, no departments", async () => {
      expect([await sees(SOLO, solo), await sees(VIC, solo)]).toEqual([true, false]);
      expect((await get(`/api/plans/${solo}/budget-access`, SOLO)).body).toEqual({ canManage: true, grants: { users: [], departments: [] }, always: ["Plan managers"] });
      expect((await req("PUT", `/api/plans/${solo}/budget-access`, { grants: { users: [], departments: ["Office"] } }, SOLO)).status).toBe(400);
      expect((await req("PUT", `/api/plans/${solo}/budget-access`, { grants: { users: [{ id: "u-bv" }], departments: [] } }, SOLO)).status).toBe(200);
      expect(await sees(VIC, solo)).toBe(true);
    });

    it("the Owner can make someone Finance Admin; the change is audited and takes effect at once", async () => {
      const made = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "role", ids: ["u-bm"], value: "finance_admin" }, OWNER);
      expect(made.status).toBe(200);
      expect(made.body.changes).toMatchObject([{ id: "u-bm", from: "Member", to: "Finance admin" }]);
      const items = (await get(`/api/orgs/${org}/audit?action=people.role`, OWNER)).body.items as { detail: Record<string, unknown> }[];
      expect(items[0]!.detail).toMatchObject({ value: "finance_admin", emails: ["max@budget.test"] });
      expect(await sees(MEM)).toBe(true);
      expect((await get(`/api/plans/${plan}`, MEM)).body.role).toBe("viewer");
      expect((await get(`/api/orgs/${org}`, MEM)).body.can.wages).toBe(true);
    });
  });
}

/**
 * "Who can see the budget" per plan, with company permissions. The plan's own managers (its maker)
 * and holders of `finance.budgets` (Owner and Finance Admin by default) always see it; chosen people
 * and departments are added per plan; everyone else doesn't. Company Admins manage every workspace,
 * but that alone doesn't show them budgets. The list is managed by the plan's managers and
 * `finance.budgetAccess` holders. Written once, run on both hosts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostFactory, TestHost } from "./contract";

const OWNER = "u-bo|Bea Owner|bea@budget.test";
const ADMIN = "u-ba|Abe Admin|abe@budget.test";
const FIN = "u-bf|Fay Finance|fay@budget.test"; // Finance Admin
const MEM = "u-bm|Max Member|max@budget.test"; // Field Ops
const MEM2 = "u-bn|Nia Member|nia@budget.test"; // Office
const HELP = "u-bh|Hal Help|hal@budget.test";
const AUD = "u-bu|Uma Audit|uma@budget.test";
const EDI = "u-be|Eli Editor|eli@outside.test"; // invited to one plan as editor
const OTO = "u-bt|Otto Other|otto@other.test"; // Owner of another company, in its "Office", viewer of the plan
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

    const put = (grants: unknown, user: string, id = plan) => req("PUT", `/api/plans/${id}/budget-access`, { grants }, user);
    const bulk = (action: string, ids: string[], value: string | undefined, user: string, dryRun = false) => req("POST", `/api/orgs/${org}/people/bulk`, { action, ids, value, dryRun }, user);

    beforeAll(async () => {
      host = await factory.start({ testAuth: true });
      ({ id: org, workspaceId: ws } = (await req("POST", "/api/orgs", { name: "Budget Builders", people: 20 }, OWNER)).body as { id: string; workspaceId: string });
      const people = [
        { email: "abe@budget.test", role: "admin" },
        { email: "fay@budget.test", role: "finance_admin", department: "Finance" },
        { email: "max@budget.test", role: "member", department: "Field  Ops" },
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
      // Another company with its own "Office" department; its Owner can view our plan.
      const other = (await req("POST", "/api/orgs", { name: "Other Co", people: 2 }, OTO)).body.id as string;
      expect((await req("POST", `/api/orgs/${other}/people/bulk`, { action: "department", ids: ["u-bt"], value: "Office" }, OTO)).status).toBe(200);
      await acceptPlanInvite(plan, OWNER, "otto@other.test", "viewer", OTO);
      solo = (await req("POST", "/api/plans", { text: PLAN }, SOLO)).body.id;
      await acceptPlanInvite(solo, SOLO, "vic@solo.test", "viewer", VIC);
    }, 90_000);
    afterAll(async () => { await host?.stop(); });

    it("Finance Admin: wages and every budget, reads every company workspace; Owner and Admin don't set wages", async () => {
      expect((await get("/api/orgs", FIN)).body.orgs[0]).toMatchObject({ role: "finance_admin", console: true });
      expect((await get(`/api/orgs/${org}`, FIN)).body.can).toMatchObject({ settings: false, seats: false, people: false, audit: false, wages: true });
      expect((await get(`/api/orgs/${org}`, OWNER)).body.can.wages).toBe(false);
      expect((await get(`/api/orgs/${org}`, ADMIN)).body.can.wages).toBe(false);
      expect((await get(`/api/plans/${plan}`, FIN)).body.role).toBe("viewer"); // plans.seeAll
      const added = await req("POST", `/api/orgs/${org}/workspaces`, { name: "Second site" }, OWNER);
      expect(added.status).toBe(201);
      const rows = await host.sql!(`SELECT m.workspace_id, m.role FROM members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = 'u-bf' AND w.org_id = ?`, [org]);
      expect(rows.map((r) => [r.workspace_id, r.role]).sort()).toEqual([[added.body.id, "viewer"], [ws, "viewer"]].sort());
    });

    it("by default only the plan's maker and finance.budgets holders (Owner, Finance Admin) see a new plan's budget", async () => {
      expect([await sees(OWNER), await sees(FIN)]).toEqual([true, true]);
      expect((await get(`/api/plans/${plan}`, ADMIN)).body.role).toBe("manager"); // manages the workspace as Admin...
      expect(await sees(ADMIN)).toBe(false); // ...which doesn't show the budget
      expect([await sees(MEM), await sees(MEM2), await sees(EDI), await sees(OTO)]).toEqual([false, false, false, false]);
      // An Admin's own plan is theirs: they made it.
      const own = (await req("POST", "/api/plans", { workspaceId: ws, text: PLAN }, ADMIN)).body.id;
      expect([await sees(ADMIN, own), await sees(OWNER, own), await sees(FIN, own), await sees(MEM, own)]).toEqual([true, true, true, false]);
      expect([await sees(HELP), await sees(AUD)]).toEqual([404, false]); // Helpdesk can't open it; the Auditor reads every plan, not its money
      const list = await get(`/api/plans/${plan}/budget-access`, FIN);
      expect(list.status).toBe(200);
      expect(list.body).toEqual({ canManage: true, grants: { users: [], departments: [] }, always: ["Plan managers", "Bea Owner", "Fay Finance"], departments: expect.any(Array) });
      for (const u of [MEM, ADMIN]) {
        const denied = await get(`/api/plans/${plan}/budget-access`, u);
        expect(denied.status).toBe(403);
        expect(denied.body.error).toBeTruthy();
      }
    });

    it("only the plan's own managers and finance.budgetAccess holders change who sees it", async () => {
      for (const u of [MEM, EDI, ADMIN]) {
        const r = await put({ users: [{ id: "u-bm" }], departments: [] }, u);
        expect(r.status).toBe(403);
        expect(r.body.error).toMatch(/budget/i);
      }
      expect((await put({ users: [{ id: "u-bm" }], departments: [] }, HELP)).status).toBe(404);
      expect(await sees(MEM)).toBe(false);
    });

    it("a granted person sees it; a granted department's members see it; removing takes it away", async () => {
      const one = await put({ users: [{ id: "u-bm" }], departments: [] }, FIN);
      expect(one.status).toBe(200);
      expect(one.body.grants).toEqual({ users: [{ id: "u-bm", name: "Max Member" }], departments: [] });
      expect([await sees(MEM), await sees(MEM2), await sees(EDI)]).toEqual([true, false, false]);

      const dept = await put({ users: [], departments: [" office "] }, OWNER);
      expect(dept.status).toBe(200);
      expect(dept.body.grants).toEqual({ users: [], departments: ["Office"] });
      expect([await sees(MEM), await sees(MEM2)]).toEqual([false, true]);
      expect(await sees(OTO)).toBe(false); // "Office" in another company doesn't count
      const read = await get(`/api/plans/${plan}/budget-access`, MEM2);
      expect(read.body).toMatchObject({ canManage: false, grants: { departments: ["Office"] } }); // sees it, can't change it
      expect((await put({ users: [], departments: [] }, MEM2)).status).toBe(403);

      // An Admin added by name sees it, but still can't change who does.
      expect((await put({ users: ["u-ba"], departments: ["Office"] }, FIN)).status).toBe(200);
      expect(await sees(ADMIN)).toBe(true);
      expect((await get(`/api/plans/${plan}/budget-access`, ADMIN)).body.canManage).toBe(false);
      expect((await put({ users: [], departments: [] }, ADMIN)).status).toBe(403);

      expect((await put({ users: [], departments: [] }, OWNER)).status).toBe(200);
      expect([await sees(MEM), await sees(MEM2), await sees(ADMIN)]).toEqual([false, false, false]);
    });

    it("departments match ignoring case and extra spaces, and follow people when they move", async () => {
      const r = await put({ users: [], departments: ["field ops"] }, OWNER);
      expect(r.status).toBe(200);
      expect(r.body.grants.departments).toEqual(["Field Ops"]); // stored "Field  Ops" in the company
      expect(await sees(MEM)).toBe(true);
      expect((await bulk("department", ["u-bm"], "Office", OWNER)).status).toBe(200);
      expect(await sees(MEM)).toBe(false);
      expect((await bulk("department", ["u-bm"], "Field Ops", OWNER)).status).toBe(200);
      expect(await sees(MEM)).toBe(true);
      expect((await put({ users: [], departments: [] }, OWNER)).status).toBe(200);
    });

    it("refuses what it can't use: unknown departments, people who can't open the plan, malformed lists", async () => {
      const unknown = await put({ users: [], departments: ["Legal"] }, OWNER);
      expect(unknown.status).toBe(400);
      expect(unknown.body.error).toMatch(/Legal/);
      const outsider = await put({ users: [{ id: "u-bs" }], departments: [] }, OWNER);
      expect(outsider.status).toBe(400);
      expect(outsider.body.error).toBeTruthy();
      for (const grants of [{ users: [123], departments: [] }, { users: [{ id: 5 }], departments: [] }, { users: [], departments: [7] }, { users: "u-bm", departments: [] }, { users: [] }, null]) {
        expect((await put(grants, OWNER)).status).toBe(400);
      }
      expect((await get(`/api/plans/${plan}/budget-access`, OWNER)).body.grants).toEqual({ users: [], departments: [] });
    });

    it("grants hundreds of people in one go", async () => {
      await host.sql!(`INSERT INTO users (id, name, email, created_at) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) SELECT 'u-g' || i, 'Grantee ' || i, 'g' || i || '@budget.test', 0 FROM n`);
      await host.sql!(`INSERT INTO plan_members (plan_id, user_id, role, added_by, added_at) SELECT ?, id, 'viewer', 'u-bs', 0 FROM users WHERE id LIKE 'u-g%'`, [solo]);
      const ids = Array.from({ length: 300 }, (_, i) => ({ id: `u-g${i + 1}` }));
      const r = await put({ users: ids, departments: [] }, SOLO, solo);
      expect(r.status).toBe(200);
      expect(r.body.grants.users).toHaveLength(300);
      expect(await sees("u-g150|Grantee 150|g150@budget.test", solo)).toBe(true);
      expect((await put({ users: [], departments: [] }, SOLO, solo)).status).toBe(200);
    });

    it("changes on company plans are audited without any amounts", async () => {
      const items = (await get(`/api/orgs/${org}/audit?action=budget.access`, OWNER)).body.items as { target: string; detail: Record<string, unknown> }[];
      expect(items.length).toBeGreaterThanOrEqual(6);
      expect(items.at(-1)).toMatchObject({ target: "Depot fit-out", detail: { added: ["Max Member"], removed: [] } });
      for (const i of items) expect(JSON.stringify(i.detail)).not.toMatch(/\d|cost|rate/i);
    });

    it("anyone given finance.budgets sees every company budget; taking it away ends that at once", async () => {
      expect(await sees(AUD)).toBe(false);
      expect((await req("PUT", `/api/orgs/${org}/people/u-bu/permissions`, { added: ["finance.budgets"] }, ADMIN)).status).toBe(403); // Finance is for global admins to give
      expect((await req("PUT", `/api/orgs/${org}/people/u-bu/permissions`, { added: ["finance.budgets"] }, OWNER)).status).toBe(200);
      expect(await sees(AUD)).toBe(true);
      expect((await get(`/api/plans/${plan}/budget-access`, AUD)).body.canManage).toBe(false); // seeing isn't managing
      expect((await req("PUT", `/api/orgs/${org}/people/u-bu/permissions`, { added: [] }, OWNER)).status).toBe(200);
      expect(await sees(AUD)).toBe(false);
    });

    it("personal plans: the manager sees it, viewers only when added, no departments", async () => {
      expect([await sees(SOLO, solo), await sees(VIC, solo)]).toEqual([true, false]);
      expect((await get(`/api/plans/${solo}/budget-access`, SOLO)).body).toEqual({ canManage: true, grants: { users: [], departments: [] }, always: ["Plan managers"] });
      expect((await put({ users: [], departments: ["Office"] }, SOLO, solo)).status).toBe(400);
      expect((await put({ users: [{ id: "u-bv" }], departments: [] }, SOLO, solo)).status).toBe(200);
      expect(await sees(VIC, solo)).toBe(true);
    });
  });
}

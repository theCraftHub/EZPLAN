/**
 * Whole-branch review of permissions and money access: the gaps it found, each pinned by a test.
 * Plan owners can't be taken over to gain a budget; live connections end when the person can no
 * longer open the plan; permissions shown in the editor are enforced (Use AI, workspace access from
 * plans.manageAll and plans.seeAll, AI credits and spending, the support inbox, safety cases);
 * calendar downloads follow the download rules; department moves say which budgets come with them;
 * ownership transfer keeps what each person holds; the "Always" list names budget-access managers;
 * leaving a plan ends a personal budget grant. Written once, run on both hosts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostFactory, TestHost } from "./contract";
import { LiveClient } from "./live.contract";
import { PUBLIC_URL } from "./signin.contract";

const OWNER = "u-qo|Quinn Owner|quinn@review.test";
const ADMIN = "u-qa|Ari Admin|ari@review.test";
const DEPT = "u-qd|Dee Dept|dee@review.test"; // Department admin of Field
const MEM = "u-qm|Moe Member|moe@review.test"; // Member in Field
const MEM2 = "u-qn|Nell Member|nell@review.test"; // Member in Office
const FIN = "u-qf|Fern Finance|fern@review.test"; // Finance admin
const HELP = "u-qh|Hugh Help|hugh@review.test"; // Helpdesk
const OUT = "u-qx|Oz Outside|oz@outside.test"; // invited to one plan as editor

const PLAN = (title: string) => `---\nrakuplan: 1\ntitle: ${title}\nstart: 2027-01-04\n---\n## P1: Work\n- [ ] T1: Wiring (2d) cost: 4321\n- [ ] T2: Paint (1d)`;
const isClient = (c: LiveClient | { status: number }): c is LiveClient => c instanceof LiveClient;

export function accessReviewContract(hostName: string, factory: HostFactory) {
  describe(`Access review fixes: ${hostName}`, () => {
    let host: TestHost;
    let org = "", ws = "";
    const sockets: LiveClient[] = [];
    const req = async (method: string, path: string, body: unknown, user: string) => {
      const r = await host.fetch(path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, user);
      const text = await r.text();
      let json: Record<string, any> = {};
      try { json = JSON.parse(text); } catch { /* files */ }
      return { status: r.status, text, body: json };
    };
    const get = (path: string, user: string) => req("GET", path, undefined, user);
    const newPlan = async (title: string, user: string, workspaceId = ws) => (await req("POST", "/api/plans", { workspaceId, text: PLAN(title) }, user)).body.id as string;
    const acceptPlanInvite = async (id: string, by: string, email: string, role: string, user: string) => {
      const link = (await req("POST", `/api/plans/${id}/invites`, { email, role }, by)).body.link as string;
      expect((await req("POST", `/api/invites/${link.split("/invite/")[1]}/accept`, {}, user)).status).toBe(200);
    };
    const perms = (userId: string, body: Record<string, unknown>, by = OWNER) => req("PUT", `/api/orgs/${org}/people/${userId}/permissions`, body, by);
    const wsRole = async (userId: string, workspaceId = ws) => (await host.sql!(`SELECT role FROM members WHERE workspace_id = ? AND user_id = ?`, [workspaceId, userId]))[0]?.role ?? null;
    const connect = async (id: string, user: string) => {
      const c = await host.live!(`/api/plans/${id}/live`, { user, origin: PUBLIC_URL });
      if (!isClient(c)) throw new Error(`refused: ${c.status}`);
      sockets.push(c);
      return c;
    };

    beforeAll(async () => {
      host = await factory.start({ testAuth: true, testAi: true });
      ({ id: org, workspaceId: ws } = (await req("POST", "/api/orgs", { name: "Review Co", people: 20 }, OWNER)).body as { id: string; workspaceId: string });
      await req("PUT", `/api/orgs/${org}/settings`, { preset: "open" }, OWNER);
      const people = [
        { email: "ari@review.test", role: "admin" },
        { email: "dee@review.test", role: "dept_admin", department: "Field" },
        { email: "moe@review.test", role: "member", department: "Field", added: ["plans.create"] },
        { email: "nell@review.test", role: "member", department: "Office", added: ["plans.create"] },
        { email: "fern@review.test", role: "finance_admin" },
        { email: "hugh@review.test", role: "helpdesk" },
      ];
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people }, OWNER);
      expect(sent.status).toBe(201);
      for (const [i, inv] of (sent.body.invited as { link: string }[]).entries()) {
        expect((await req("POST", `/api/join/${inv.link.split("/join/")[1]}/accept`, {}, [ADMIN, DEPT, MEM, MEM2, FIN, HELP][i]!)).status).toBe(200);
      }
    }, 90_000);
    afterAll(async () => {
      for (const s of sockets) s.close();
      await host?.stop();
    });

    it("1. plan owners: only orphaned plans are reassigned, and nobody names themselves without finance.budgets", async () => {
      const live = await newPlan("Live owner plan", MEM);
      // The maker is an active member: an Admin can't take it (and so its budget) over.
      const taken = await req("POST", `/api/orgs/${org}/plans/${live}/owner`, { userId: "u-qa" }, ADMIN);
      expect(taken.status).toBe(409);
      expect(taken.body.error).toMatch(/maker is still in the company/);
      expect((await host.sql!(`SELECT created_by FROM plans WHERE id = ?`, [live]))[0]!.created_by).toBe("u-qm");

      // Orphans: listed only for plans.manageAll holders (Helpdesk and Finance open the console, but no).
      expect((await get(`/api/orgs/${org}/orphans`, HELP)).status).toBe(403);
      expect((await get(`/api/orgs/${org}/orphans`, FIN)).status).toBe(403);
      const orphan = await newPlan("Orphan plan", MEM2);
      await req("POST", `/api/orgs/${org}/people/bulk`, { action: "deactivate", ids: ["u-qn"] }, OWNER);
      const listed = (await get(`/api/orgs/${org}/orphans`, ADMIN)).body;
      expect(listed.plans.map((p: { id: string }) => p.id)).toContain(orphan);
      // Recipients leave out the Admin themselves (no finance.budgets); the Owner may take it (she sees every budget anyway).
      expect(listed.recipients.map((p: { id: string }) => p.id)).not.toContain("u-qa");
      expect((await get(`/api/orgs/${org}/orphans`, OWNER)).body.recipients.map((p: { id: string }) => p.id)).toContain("u-qo");
      const self = await req("POST", `/api/orgs/${org}/plans/${orphan}/owner`, { userId: "u-qa" }, ADMIN);
      expect(self.status).toBe(403);
      expect(self.body.error).toMatch(/can't make yourself the owner/);
      expect((await req("POST", `/api/orgs/${org}/plans/${orphan}/owner`, { userId: "u-qm" }, ADMIN)).status).toBe(200);
      // No longer orphaned: not again.
      expect((await req("POST", `/api/orgs/${org}/plans/${orphan}/owner`, { userId: "u-qd" }, ADMIN)).status).toBe(409);
      await req("POST", `/api/orgs/${org}/people/bulk`, { action: "reactivate", ids: ["u-qn"] }, OWNER);
    });

    it("1. offboarding: the offboarder takes work over only with finance.budgets", async () => {
      const made = await newPlan("Leaver plan", MEM2);
      const dry = (await req("POST", `/api/orgs/${org}/offboard/u-qn`, { dryRun: true }, ADMIN)).body;
      expect(dry.plans.map((p: { id: string }) => p.id)).toEqual([made]);
      expect(dry.recipients.map((p: { id: string }) => p.id)).not.toContain("u-qa");
      expect((await req("POST", `/api/orgs/${org}/offboard/u-qn`, { transferTo: "u-qa" }, ADMIN)).status).toBe(400);
      expect((await req("POST", `/api/orgs/${org}/offboard/u-qn`, { transferTo: "u-qm", planOwners: { [made]: "u-qa" } }, ADMIN)).status).toBe(400);
      expect((await host.sql!(`SELECT status FROM org_members WHERE org_id = ? AND user_id = 'u-qn'`, [org]))[0]!.status).toBe("active");
      expect((await req("POST", `/api/orgs/${org}/offboard/u-qn`, { dryRun: true }, OWNER)).body.recipients.map((p: { id: string }) => p.id)).toContain("u-qo");
    });

    it("2. a deactivated maker's open connection ends and gets nothing more", async () => {
      const id = await newPlan("Socket plan", MEM2);
      const c = await connect(id, MEM2);
      c.send({ t: "hello" });
      expect(JSON.stringify(await c.next((m) => m.t === "welcome"))).toMatch(/4,?321/);
      expect((await req("POST", `/api/orgs/${org}/people/bulk`, { action: "deactivate", ids: ["u-qn"] }, OWNER)).status).toBe(200);
      // The next edit in the room: the connection ends instead of receiving it (cost or not).
      expect((await req("POST", `/api/plans/${id}/ops`, { opId: "rev-1", clientId: "t", op: { kind: "setField", taskId: "T2", field: "title", value: "Paint twice" } }, OWNER)).status).toBe(200);
      expect(await c.closedBy).toBe(4003);
      expect(c.received.some((m) => JSON.stringify(m).includes("Paint twice"))).toBe(false);
      expect((await host.live!(`/api/plans/${id}/live`, { user: MEM2, origin: PUBLIC_URL }) as { status: number }).status).toBe(404);
      await req("POST", `/api/orgs/${org}/people/bulk`, { action: "reactivate", ids: ["u-qn"] }, OWNER);
    });

    it("2. moving someone out of the plan's workspace ends their connection on the next message", async () => {
      const ws2 = (await req("POST", `/api/orgs/${org}/workspaces`, { name: "Second site" }, OWNER)).body.id as string;
      const id = await newPlan("Moving plan", OWNER);
      const c = await connect(id, MEM);
      c.send({ t: "hello" });
      await c.next((m) => m.t === "welcome");
      expect((await req("POST", `/api/orgs/${org}/people/bulk`, { action: "workspace", ids: ["u-qm"], value: ws2 }, OWNER)).status).toBe(200);
      c.send({ t: "hello" });
      expect(await c.closedBy).toBe(4003);
      expect(c.received.filter((m) => m.t === "welcome")).toHaveLength(1);
      await req("POST", `/api/orgs/${org}/people/bulk`, { action: "workspace", ids: ["u-qm"], value: ws }, OWNER);
    });

    it("3a. Use AI is enforced on company plans: taken away, or never held (outside people)", async () => {
      const id = await newPlan("AI plan", MEM);
      await acceptPlanInvite(id, MEM, "oz@outside.test", "editor", OUT);
      expect((await req("POST", `/api/plans/${id}/ai/check`, {}, MEM)).status).toBe(200);
      expect((await req("POST", `/api/plans/${id}/ai/check`, {}, OUT)).status).toBe(403);
      expect((await req("POST", `/api/plans/${id}/report`, { ai: true }, OUT)).status).toBe(403);
      expect((await req("POST", `/api/plans/${id}/report`, {}, OUT)).status).toBe(200); // the plain report isn't AI
      expect((await perms("u-qm", { removed: ["ai.use"] })).status).toBe(200);
      const no = await req("POST", `/api/plans/${id}/ai/check`, {}, MEM);
      expect([no.status, no.body.error]).toEqual([403, "Your company hasn't turned on AI for you."]);
      expect((await req("POST", `/api/plans/${id}/report`, { ai: true }, MEM)).status).toBe(403);
      expect((await get(`/api/plans/${id}/ai`, MEM)).body.allowed).toBe(false);
      expect((await perms("u-qm", { removed: [] })).status).toBe(200);
      // Personal plans aren't affected.
      const mine = (await req("POST", "/api/plans", { text: PLAN("Solo AI") }, OUT)).body.id as string;
      expect((await req("POST", `/api/plans/${mine}/ai/check`, {}, OUT)).status).toBe(200);
    });

    it("3b. workspace access follows plans.manageAll and plans.seeAll, not role names", async () => {
      expect(await wsRole("u-qa")).toBe("manager");
      expect((await perms("u-qa", { removed: ["plans.manageAll"] })).status).toBe(200);
      expect(await wsRole("u-qa")).not.toBe("manager");
      expect((await perms("u-qa", { removed: [] })).status).toBe(200);
      expect(await wsRole("u-qa")).toBe("manager");
      // A Member given plans.manageAll manages every company workspace; plans.seeAll alone reads them.
      expect(await wsRole("u-qn")).toBe("editor");
      expect((await perms("u-qn", { added: ["plans.create", "plans.manageAll"] })).status).toBe(200);
      expect(await wsRole("u-qn")).toBe("manager");
      expect((await perms("u-qn", { added: ["plans.create"] })).status).toBe(200);
      expect(await wsRole("u-qn")).toBe("editor");
      expect(await wsRole("u-qh")).toBe(null);
      expect((await perms("u-qh", { added: ["plans.seeAll"] })).status).toBe(200);
      expect(await wsRole("u-qh")).toBe("viewer");
      expect((await perms("u-qh", { added: [] })).status).toBe(200);
      expect(await wsRole("u-qh")).toBe(null);
    });

    it("3c. AI credits and spending in company workspaces follow ai.credits and ai.spending", async () => {
      // Finance admin: AI spending by default, not credits (and isn't a workspace manager).
      expect((await get(`/api/workspaces/${ws}/ai/spending`, FIN)).status).toBe(200);
      expect((await get(`/api/workspaces/${ws}/ai/admin`, FIN)).status).toBe(403);
      // Department admin manages the workspace but holds neither by default.
      expect((await get(`/api/workspaces/${ws}/ai/spending`, DEPT)).status).toBe(403);
      expect((await get(`/api/workspaces/${ws}/ai/admin`, ADMIN)).status).toBe(200);
      expect((await perms("u-qa", { removed: ["ai.credits", "ai.spending"] })).status).toBe(200);
      expect((await get(`/api/workspaces/${ws}/ai/admin`, ADMIN)).status).toBe(403);
      expect((await get(`/api/workspaces/${ws}/ai/spending`, ADMIN)).status).toBe(403);
      expect((await get(`/api/workspaces/${ws}/ai/requests`, MEM)).body.approvers).not.toContain("Ari Admin");
      expect((await perms("u-qa", { removed: [] })).status).toBe(200);
      expect((await get(`/api/workspaces/${ws}/ai/requests`, MEM)).body.approvers).toContain("Ari Admin");
    });

    it("3c. the company support inbox and safety cases follow support.inbox and support.safety", async () => {
      expect((await req("PUT", `/api/workspaces/${ws}/support-contact`, { team: "Review IT", email: "it@review.test", route: "it_only" }, OWNER)).status).toBe(200);
      const id = await newPlan("Support plan", MEM);
      const t = await req("POST", "/api/support/tickets", { topic: "problem", subject: "Can't sign in on my tablet", body: "It says my session ended.", planId: id }, MEM);
      expect(t.body.via).toBe("it");
      const company = async (user: string) => ((await get("/api/support/tickets", user)).body.company as { id: string }[]).map((x) => x.id);
      expect(await company(HELP)).toContain(t.body.id); // Helpdesk: support.inbox, no workspace role
      expect(await company(DEPT)).not.toContain(t.body.id); // manages the workspace, no support.inbox
      expect((await get(`/api/support/tickets/${t.body.id}`, HELP)).body.as).toBe("it");
      expect((await get(`/api/support/tickets/${t.body.id}`, DEPT)).status).toBe(404);
      // Safety cases: support.safety holders (Owner, Admin), not Helpdesk or a Department admin.
      await req("POST", "/api/support/tickets", { topic: "safety", subject: "Harassment in comments", body: "Someone keeps posting insults.", planId: id }, MEM);
      const cases = async (user: string) => ((await get("/api/safety-cases", user)).body.items as unknown[]).length;
      expect(await cases(ADMIN)).toBe(1);
      expect(await cases(HELP)).toBe(0);
      expect(await cases(DEPT)).toBe(0);
    });

    it("4. a plan's calendar file follows the download rules", async () => {
      const id = await newPlan("Calendar plan", MEM);
      expect((await get(`/api/plans/${id}/calendar.ics`, MEM)).status).toBe(200);
      expect((await perms("u-qm", { removed: ["share.download"] })).status).toBe(200);
      expect((await get(`/api/plans/${id}/calendar.ics`, MEM)).status).toBe(403);
      expect((await perms("u-qm", { removed: [] })).status).toBe(200);
      await req("PUT", `/api/orgs/${org}/settings`, { preset: "strict" }, OWNER);
      expect((await get(`/api/plans/${id}/calendar.ics`, MEM)).status).toBe(403);
      expect((await get(`/api/plans/${id}/calendar.ics`, ADMIN)).status).toBe(200);
      await req("PUT", `/api/orgs/${org}/settings`, { preset: "open" }, OWNER);
    });

    it("5. moving people into a department with budget access says so in the preview", async () => {
      const id = await newPlan("Field budget plan", OWNER);
      expect((await req("PUT", `/api/plans/${id}/budget-access`, { grants: { users: [], departments: ["Field"] } }, OWNER)).status).toBe(200);
      const dry = await req("POST", `/api/orgs/${org}/people/bulk`, { action: "department", ids: ["u-qn"], value: "field", dryRun: true }, OWNER);
      expect(dry.body.warnings).toEqual(["People moved into field will be able to see the budgets of 1 plan."]);
      expect((await req("POST", `/api/orgs/${org}/people/bulk`, { action: "department", ids: ["u-qn"], value: "Office", dryRun: true }, OWNER)).body.warnings).toEqual([]);
      const inv = await req("POST", `/api/orgs/${org}/invites`, { dryRun: true, people: [{ email: "new@review.test", department: "Field" }] }, OWNER);
      expect(inv.body.warnings).toEqual(["People joining Field will be able to see the budgets of 1 plan."]);
    });

    it("6. ownership transfer keeps what each person holds; the preview lists gains and losses", async () => {
      expect((await perms("u-qf", { added: ["people.invite"], removed: ["finance.time"] })).status).toBe(200);
      const dry = (await req("POST", `/api/orgs/${org}/transfer`, { userId: "u-qf", dryRun: true }, OWNER)).body;
      expect(dry.to.gains).toContain("own");
      expect(dry.to.loses).toEqual([]);
      expect(dry.from.loses).toEqual(["own"]);
      expect(dry.from.gains).toEqual([]);
      expect((await req("POST", `/api/orgs/${org}/transfer`, { userId: "u-qf" }, OWNER)).status).toBe(200);
      const row = (id: string) => host.sql!(`SELECT role, added, removed FROM org_members WHERE org_id = ? AND user_id = ?`, [org, id]).then((r) => ({ role: r[0]!.role, added: JSON.parse(r[0]!.added) as string[], removed: JSON.parse(r[0]!.removed) as string[] }));
      const fern = await row("u-qf");
      expect(fern.role).toBe("owner");
      // Finance admin defaults the Owner's lack are kept as added; finance.time stays removed.
      expect(fern.added).toEqual(expect.arrayContaining(["finance.wages", "finance.budgetAccess"]));
      expect(fern.added).not.toContain("finance.time");
      const quinn = await row("u-qo");
      expect(quinn.role).toBe("super_admin");
      expect(quinn.added).toContain("finance.budgets");
      // Hand it back so the rest of the file runs as before.
      expect((await req("POST", `/api/orgs/${org}/transfer`, { userId: "u-qo" }, FIN)).status).toBe(200);
    });

    it("7. the Always list names budget-access managers too", async () => {
      const id = await newPlan("Always plan", OWNER);
      expect((await perms("u-qa", { added: ["finance.budgetAccess"] })).status).toBe(200);
      const always = (await get(`/api/plans/${id}/budget-access`, OWNER)).body.always as string[];
      expect(always).toContain("Ari Admin");
      expect((await perms("u-qa", { added: [] })).status).toBe(200);
    });

    it("8. removing someone from a plan ends their personal budget grant", async () => {
      const id = await newPlan("Grant plan", OWNER);
      await acceptPlanInvite(id, OWNER, "oz@outside.test", "editor", OUT);
      expect((await req("PUT", `/api/plans/${id}/budget-access`, { grants: { users: ["u-qx"], departments: [] } }, OWNER)).status).toBe(200);
      expect((await req("DELETE", `/api/plans/${id}/members/u-qx`, undefined, OWNER)).status).toBe(200);
      expect(await host.sql!(`SELECT value FROM budget_grants WHERE plan_id = ?`, [id])).toEqual([]);
      await acceptPlanInvite(id, OWNER, "oz@outside.test", "editor", OUT);
      expect((await get(`/api/plans/${id}`, OUT)).body.canSeeBudget).toBe(false);
    });
  });
}

/**
 * Plan requests: in company workspaces, `plans.request` holders ask for a plan instead of making it;
 * `plans.approve` holders (within their department when limited) see the request, preview it and
 * approve (the plan is made with the requester as its maker) or deny with a reason. The requester
 * hears either way. `plans.create` holders make plans directly; personal workspaces are unaffected.
 * Both hosts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HostFactory, TestHost } from "./contract";

const OWNER = "u-ro|Rae Owner|rae@req.test";
const DEPT = "u-rd|Dan Dept|dan@req.test"; // Department admin of the first workspace
const PMO = "u-rp|Pia Pmo|pia@req.test";
const MEM = "u-rm|Mia Member|mia@req.test"; // first workspace
const YARD = "u-ry|Yul Yard|yul@req.test"; // Member in the Yard workspace
const OUT = "u-rx|Oz Outsider|oz@else.test";
const BOTH = "u-rb|Bo Both|bo@req.test"; // custom role: may ask for and approve plans, not make them
const LEFT = "u-rl|Lee Left|lee@req.test"; // asks, then is deactivated
const AUD = "u-ra|Ari Audit|ari@req.test"; // Auditor: views every workspace, may ask for plans
const PLAN = (title: string) => `---\nrakuplan: 1\ntitle: ${title}\n---\n## P1: Work\n- [ ] T1: Do (1d)`;

export function planRequestsContract(hostName: string, factory: HostFactory) {
  describe(`Plan requests: ${hostName}`, () => {
    let host: TestHost;
    let org = "", ws = "", yard = "";
    const req = async (method: string, path: string, body: unknown, user: string) => {
      const r = await host.fetch(path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, user);
      return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> };
    };
    const get = (path: string, user: string) => req("GET", path, undefined, user);
    const list = async (user: string) => (await get(`/api/orgs/${org}/plan-requests`, user)).body as { canApprove: boolean; requests: Record<string, any>[] };
    const notices = async (user: string) => ((await get("/api/notifications", user)).body.items as { kind: string; text: string; link: string }[]);
    const ask = (wsId: string, title: string, user: string, note?: string) => req("POST", `/api/workspaces/${wsId}/plan-requests`, { text: PLAN(title), title, ...(note ? { note } : {}) }, user);

    beforeAll(async () => {
      host = await factory.start({ testAuth: true });
      ({ id: org, workspaceId: ws } = (await req("POST", "/api/orgs", { name: "Req Co", people: 10 }, OWNER)).body as { id: string; workspaceId: string });
      yard = (await req("POST", `/api/orgs/${org}/workspaces`, { name: "Yard" }, OWNER)).body.id;
      const people = [
        { email: "dan@req.test", role: "dept_admin", workspaceId: ws }, { email: "pia@req.test", role: "pmo", workspaceId: ws },
        { email: "mia@req.test", role: "member", workspaceId: ws }, { email: "yul@req.test", role: "member", workspaceId: yard },
        { email: "bo@req.test", role: "member", workspaceId: ws }, { email: "lee@req.test", role: "member", workspaceId: ws }, { email: "ari@req.test", role: "auditor" },
      ];
      const sent = await req("POST", `/api/orgs/${org}/invites`, { people }, OWNER);
      expect(sent.status).toBe(201);
      for (const [i, u] of [DEPT, PMO, MEM, YARD, BOTH, LEFT, AUD].entries()) {
        expect((await req("POST", `/api/join/${(sent.body.invited[i].link as string).split("/join/")[1]}/accept`, {}, u)).status).toBe(200);
      }
      await get("/api/me", OUT);
      const role = await req("POST", `/api/orgs/${org}/roles`, { name: "Coordinator", permissions: ["plans.request", "plans.approve", "ai.use"] }, OWNER);
      expect(role.status).toBe(201);
      expect((await req("PUT", `/api/orgs/${org}/people/u-rb/permissions`, { customRole: role.body.id }, OWNER)).status).toBe(200);
    }, 90_000);
    afterAll(async () => { await host?.stop(); });

    it("Members can't make company plans directly; PMO and Department admins can; personal workspaces are unaffected", async () => {
      const refused = await req("POST", "/api/plans", { workspaceId: ws, text: PLAN("Direct") }, MEM);
      expect(refused.status).toBe(403);
      expect(refused.body.error).toContain("Ask for this plan instead");
      // Refused before the text is read: no parsing or moderation is spent on it.
      expect((await req("POST", "/api/plans", { workspaceId: ws, text: "not a plan at all" }, MEM)).status).toBe(403);
      expect((await req("POST", "/api/masters/import", { workspaceId: ws, text: "# Plan: A\n## P1: W\n- [ ] T1: Do (1d)" }, MEM)).status).toBe(403);
      expect((await req("POST", "/api/plans", { workspaceId: ws, text: PLAN("By PMO") }, PMO)).status).toBe(201);
      expect((await req("POST", "/api/plans", { workspaceId: ws, text: PLAN("By Dept") }, DEPT)).status).toBe(201);
      expect((await req("POST", "/api/plans", { text: PLAN("Mine alone") }, MEM)).status).toBe(201); // their own workspace
      const personal = (await get("/api/me", MEM)).body.workspaces.find((w: { org_id: string | null }) => !w.org_id).id;
      expect((await ask(personal, "Not needed", MEM)).status).toBe(400);
    });

    it("says per workspace what each person may do", async () => {
      const can = async (user: string, wsId: string) => (await get("/api/me", user)).body.workspaces.find((w: { id: string }) => w.id === wsId)?.can;
      expect(await can(MEM, ws)).toEqual({ create: false, request: true, approve: false });
      expect(await can(DEPT, ws)).toEqual({ create: true, request: true, approve: true });
      expect(await can(PMO, ws)).toEqual({ create: true, request: false, approve: true });
      expect(await can(OWNER, yard)).toEqual({ create: true, request: true, approve: true });
    });

    let mineId = "", yardId = "";
    it("a Member's request makes no plan; approvers for that workspace are told; a department-limited approver sees only its department", async () => {
      const r = await ask(ws, "Shop refit", MEM, "Needed before spring");
      expect(r.status).toBe(201);
      mineId = r.body.id;
      yardId = (await ask(yard, "Yard fence", YARD)).body.id;
      expect((await host.sql!(`SELECT COUNT(*) AS n FROM plans WHERE title IN ('Shop refit', 'Yard fence')`))[0]).toMatchObject({ n: 0 });
      expect((await ask(ws, "Not mine to ask", YARD)).status).toBe(404); // not in that workspace
      expect((await ask(ws, "Bad", MEM)).status).toBe(201);
      expect((await req("POST", `/api/workspaces/${ws}/plan-requests`, { text: "not a plan at all", title: "X" }, MEM)).status).toBe(422);

      for (const u of [OWNER, DEPT, PMO]) expect((await notices(u)).some((n) => n.kind === "plan-request" && n.text === "Mia Member asked for a plan: Shop refit")).toBe(true);
      expect((await notices(DEPT)).some((n) => n.text.includes("Yard fence"))).toBe(false);
      expect((await notices(OWNER)).some((n) => n.text.includes("Yard fence"))).toBe(true);

      const owner = await list(OWNER);
      expect(owner.canApprove).toBe(true);
      expect(owner.requests.map((x) => x.title).sort()).toEqual(["Bad", "Shop refit", "Yard fence"]);
      const dept = await list(DEPT);
      expect(dept.requests.map((x) => x.title).sort()).toEqual(["Bad", "Shop refit"]);
      expect(dept.requests.find((x) => x.id === mineId)).toMatchObject({ title: "Shop refit", note: "Needed before spring", workspaceName: "Req Co", requester: { id: "u-rm", name: "Mia Member" }, status: "pending", mayDecide: true });
      expect(dept.requests[0]!.text).toBeUndefined();
      expect((await get(`/api/plan-requests/${mineId}`, OUT)).status).toBe(404);
      expect((await get(`/api/plan-requests/${mineId}`, YARD)).status).toBe(404);
      const mine = await list(MEM);
      expect(mine.canApprove).toBe(false);
      expect(mine.requests.map((x) => x.title).sort()).toEqual(["Bad", "Shop refit"]);
      expect((await list(YARD)).requests.map((x) => x.title)).toEqual(["Yard fence"]);
      expect((await get(`/api/orgs/${org}/plan-requests`, OUT)).status).toBe(404);
    });

    it("approvers preview a request; others can't", async () => {
      const p = await get(`/api/plan-requests/${mineId}/preview`, DEPT);
      expect(p.status).toBe(200);
      expect(p.body.plan.title).toBe("Shop refit");
      expect(p.body.finish).toBeTruthy();
      expect((await get(`/api/plan-requests/${mineId}/preview`, MEM)).status).toBe(200); // their own
      expect((await get(`/api/plan-requests/${yardId}/preview`, DEPT)).status).toBe(404); // outside their department
      expect((await get(`/api/plan-requests/${mineId}/preview`, YARD)).status).toBe(404);
    });

    it("approving makes the plan with the requester as its maker, notes the approver and tells the requester", async () => {
      expect((await req("POST", `/api/plan-requests/${mineId}`, { decision: "approve" }, MEM)).status).toBe(403);
      expect((await req("POST", `/api/plan-requests/${yardId}`, { decision: "approve" }, DEPT)).status).toBe(404);
      const ok = await req("POST", `/api/plan-requests/${mineId}`, { decision: "approve" }, DEPT);
      expect(ok.status).toBe(200);
      const planId = ok.body.planId as string;
      expect((await host.sql!(`SELECT workspace_id, created_by, title FROM plans WHERE id = ?`, [planId]))[0]).toEqual({ workspace_id: ws, created_by: "u-rm", title: "Shop refit" });
      expect((await get(`/api/plans/${planId}`, MEM)).body.role).toBe("editor");
      const activity = (await get(`/api/plans/${planId}/activity`, MEM)).body.items.map((i: { summary: string }) => i.summary);
      expect(activity).toContain("Dan Dept approved Mia Member's request for this plan");
      expect((await notices(MEM)).find((n) => n.kind === "plan-request")).toMatchObject({ text: "Dan Dept approved your plan request: Shop refit", link: `/p/${planId}` });
      expect((await list(MEM)).requests.find((x) => x.id === mineId)).toMatchObject({ status: "approved", decidedBy: "Dan Dept", planId });
      expect((await list(DEPT)).requests.map((x) => x.title)).toEqual(["Bad"]); // decided ones leave the queue
      expect((await req("POST", `/api/plan-requests/${mineId}`, { decision: "approve" }, OWNER)).status).toBe(409);
      const log = (await get(`/api/orgs/${org}/audit?action=plan.request.approved`, OWNER)).body.items as { actor: string; target: string; detail: Record<string, unknown> }[];
      expect(log[0]).toMatchObject({ actor: "Dan Dept", target: "Shop refit", detail: { requester: "Mia Member" } });
    });

    it("denying needs a reason and tells the requester why", async () => {
      expect((await req("POST", `/api/plan-requests/${yardId}`, { decision: "deny" }, OWNER)).status).toBe(400);
      expect((await req("POST", `/api/plan-requests/${yardId}`, { decision: "deny", reason: "Fence is in next year's budget" }, OWNER)).status).toBe(200);
      expect((await notices(YARD)).find((n) => n.kind === "plan-request")!.text).toBe("Rae Owner turned down your plan request: Yard fence. Reason: Fence is in next year's budget");
      expect((await list(YARD)).requests[0]).toMatchObject({ status: "denied", reason: "Fence is in next year's budget", decidedBy: "Rae Owner" });
      expect((await host.sql!(`SELECT COUNT(*) AS n FROM plans WHERE title = 'Yard fence'`))[0]).toMatchObject({ n: 0 });
      expect((await get(`/api/orgs/${org}/audit?action=plan.request.denied`, OWNER)).body.items[0]).toMatchObject({ actor: "Rae Owner", target: "Yard fence" });
    });

    it("the title is always the plan's own, never a separate field", async () => {
      const r = await req("POST", `/api/workspaces/${ws}/plan-requests`, { text: PLAN("Real title"), title: "Something unchecked" }, MEM);
      expect(r.status).toBe(201);
      expect((await get(`/api/plan-requests/${r.body.id}`, MEM)).body.title).toBe("Real title");
      expect((await notices(OWNER)).some((n) => n.text.includes("Something unchecked"))).toBe(false);
      const ok = await req("POST", `/api/plan-requests/${r.body.id}`, { decision: "approve" }, OWNER);
      expect((await host.sql!(`SELECT title FROM plans WHERE id = ?`, [ok.body.planId]))[0]).toEqual({ title: "Real title" });
    });

    it("nobody approves their own request", async () => {
      expect((await get("/api/me", BOTH)).body.workspaces.find((w: { id: string }) => w.id === ws)?.can).toEqual({ create: false, request: true, approve: true });
      const own = (await ask(ws, "Bo's shelf", BOTH)).body.id as string;
      const refused = await req("POST", `/api/plan-requests/${own}`, { decision: "approve" }, BOTH);
      expect([refused.status, refused.body.error]).toEqual([403, "Someone else needs to approve your request."]);
      expect((await req("POST", `/api/plan-requests/${own}`, { decision: "deny", reason: "No" }, BOTH)).status).toBe(403);
      const list_ = await list(BOTH);
      expect(list_.requests.find((x) => x.id === own)).toMatchObject({ status: "pending", mayDecide: false });
      expect(list_.requests.find((x) => x.title === "Bad")).toMatchObject({ mayDecide: true }); // others' requests, yes
      expect((await req("POST", `/api/plan-requests/${own}`, { decision: "approve" }, OWNER)).status).toBe(200);
    });

    it("someone who left can't be given the plan; a viewer who asked gets to edit it", async () => {
      const gone = (await ask(ws, "Lee's leftover", LEFT)).body.id as string;
      expect((await req("POST", `/api/orgs/${org}/people/bulk`, { action: "deactivate", ids: ["u-rl"] }, OWNER)).status).toBe(200);
      expect((await req("POST", `/api/plan-requests/${gone}`, { decision: "approve" }, OWNER)).status).toBe(409);
      expect((await req("POST", `/api/plan-requests/${gone}`, { decision: "deny", reason: "They left" }, OWNER)).status).toBe(200);

      expect((await get("/api/me", AUD)).body.workspaces.find((w: { id: string }) => w.id === ws)).toMatchObject({ role: "viewer", can: { create: false, request: true, approve: false } });
      const asked = (await ask(ws, "Audit plan", AUD)).body.id as string;
      const ok = await req("POST", `/api/plan-requests/${asked}`, { decision: "approve" }, OWNER);
      expect(ok.status).toBe(200);
      expect((await get(`/api/plans/${ok.body.planId}`, AUD)).body.role).toBe("editor");
    });

    it("caps waiting requests at 20 a person", async () => {
      for (let i = 1; i <= 20; i++) expect((await ask(yard, `Yard job ${i}`, YARD)).status).toBe(201);
      const over = await ask(yard, "Yard job 21", YARD);
      expect([over.status, over.body.error]).toEqual([429, "You have 20 requests waiting. Wait for a decision on some first."]);
    }, 60_000);
  });
}

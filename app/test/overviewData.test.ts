/** The Overview's "Needs attention" and "Coming up" lists. */
import { describe, expect, it } from "vitest";
import { parsePlan, type Plan } from "@rakuplan/shared";
import { planMath } from "../src/pages/plan/math";
import { comingUp, needsAttention } from "../src/pages/plan/overviewData";

const ctx = (today: string) => ({ workWeek: { days: [1, 2, 3, 4, 5], hours: 8 } as never, today, people: {} });
const build = (body: string, today = "2027-01-04", front = "") => {
  const plan = parsePlan(`---\nrakuplan: 1\ntitle: Heading\nstart: 2026-12-01\n${front}---\n${body}`).plan as Plan;
  return { plan, math: planMath(plan, ctx(today))! };
};
const base = { planId: "p1", statusUpdateOverdue: false, openIssues: 0, overBy: 0, currency: "USD" as string | null };

describe("needsAttention", () => {
  it("lists overdue tasks, capped at 5 with an and-more line", () => {
    const body = "## P1: A\n" + Array.from({ length: 7 }, (_, i) => `- [ ] T${i + 1}: Job ${i + 1} (1d) @Kim`).join("\n");
    const { plan, math } = build(body);
    const items = needsAttention({ ...base, plan, math });
    expect(items.filter((i) => i.kind === "overdue")).toHaveLength(6);
    expect(items[0]).toMatchObject({ kind: "overdue", text: "Job 1 is overdue (Kim)", to: "/p/p1/checklist?task=T1", taskId: "T1" });
    expect(items[5].text).toBe("and 2 more overdue tasks");
    expect(items.some((i) => i.text.includes("—"))).toBe(false);
  });

  const approvalBody = "## P1: A\n- [x] T1: Pick colors (1d) @Kim approver: Kim\n";
  it("approval for the approver, a count for managers, nothing for others", () => {
    const { plan, math } = build(approvalBody, "2026-12-01");
    expect(needsAttention({ ...base, plan, math, me: "Kim Park" })).toEqual([{ kind: "approval", text: "Pick colors waits for your approval", to: "/p/p1/checklist?task=T1", taskId: "T1" }]);
    expect(needsAttention({ ...base, plan, math, me: "Ana", manager: true })).toEqual([{ kind: "approvals", text: "1 task waits for approval", to: "/p/p1/checklist" }]);
    expect(needsAttention({ ...base, plan, math, me: "Ana" })).toEqual([]);
  });

  it("slipped tasks, budget, update, issues and problems", () => {
    const body = "## P1: A\n" + [1, 2, 3].map((i) => `- [ ] T${i}: Job ${i} (3d) @Kim\n  planned: 2026-12-01 → 2026-12-01`).join("\n");
    const { plan, math } = build(body, "2026-12-01", "baseline_set: 2026-12-01\n");
    const items = needsAttention({ ...base, plan, math, overBy: 200, statusUpdateOverdue: true, openIssues: 2 });
    expect(items.find((i) => i.kind === "slipped")).toMatchObject({ text: "3 tasks are behind the baseline", to: "/p/p1/checklist" });
    expect(items.find((i) => i.kind === "budget")).toMatchObject({ text: "Heading $200 over budget", to: "#section-budget" });
    expect(items.find((i) => i.kind === "update")).toMatchObject({ text: "A status update is due", to: "/p/p1/report" });
    expect(items.find((i) => i.kind === "issues")).toMatchObject({ text: "2 open issues in the risk log", to: "/p/p1/risks" });
    expect(needsAttention({ ...base, plan, math }).some((i) => i.kind === "budget")).toBe(false);
    const withProblem = { ...math, check: { score: 50, findings: [{ code: "x", severity: "problem" as const, message: "Task T1 loops", taskIds: [] }, { code: "y", severity: "tip" as const, message: "meh", taskIds: [] }] } };
    const probs = needsAttention({ ...base, plan, math: withProblem });
    expect(probs.filter((i) => i.kind === "problem")).toEqual([{ kind: "problem", text: "Task T1 loops", to: "#section-check" }]);
  });

  it("is empty when everything is done", () => {
    const { plan, math } = build("## P1: A\n- [x] T1: One (1d)\n- [x] T2: Two (1d)");
    expect(needsAttention({ ...base, plan, math })).toEqual([]);
  });
});

describe("comingUp", () => {
  it("caps at 8 and counts the rest on a big plan", () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `- [ ] T${i + 1}: Job ${i + 1} (1d)${i ? ` depends: T${i}` : ""}`);
    lines[0] = "- [x] T1: Job 1 (1d)";
    lines[1] = "- [ ] T2: Gate (milestone) depends: T1";
    const { plan, math } = build("## P1: A\n" + lines.join("\n"), "2027-01-04");
    const r = comingUp(plan, math, "2027-01-04");
    expect(r.items).toHaveLength(8);
    expect(r.more).toBeGreaterThan(0);
    expect(r.items.some((i) => i.id === "T1")).toBe(false);
    for (const i of r.items) expect(i.critical).toBe(math.schedule.tasks.get(i.id)!.critical);
    const sorted = [...r.items].sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
    expect(r.items).toEqual(sorted);
  });
  it("flags milestones", () => {
    const { plan, math } = build("## P1: A\n- [ ] T1: Start (1d)\n- [ ] T2: Gate (milestone) depends: T1", "2026-12-01");
    expect(comingUp(plan, math, "2026-12-01").items.find((i) => i.id === "T2")?.milestone).toBe(true);
  });
});

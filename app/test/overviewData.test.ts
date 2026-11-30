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
    const body = "## P1: A\n" + [1, 2, 3].map((i) => `- [ ] T${i}: Job ${i} (3d) @${["Kim", "Ana", "Joe"][i - 1]}\n  planned: 2026-12-01 → 2026-12-01`).join("\n");
    const { plan, math } = build(body, "2026-12-01", "baseline_set: 2026-12-01\n");
    const items = needsAttention({ ...base, plan, math, overBy: 200, statusUpdateOverdue: true, openIssues: 2 });
    expect(items.find((i) => i.kind === "slipped")).toMatchObject({ text: "3 tasks are behind the baseline, finish +2 working days", to: "/p/p1/checklist" });
    expect(items.find((i) => i.kind === "budget")).toMatchObject({ text: "Heading $200 over budget", to: "#section-budget" });
    expect(items.find((i) => i.kind === "update")).toMatchObject({ text: "A status update is due", to: "/p/p1/report" });
    expect(items.find((i) => i.kind === "issues")).toMatchObject({ text: "2 open issues in the risk log", to: "/p/p1/risks" });
    expect(needsAttention({ ...base, plan, math }).some((i) => i.kind === "budget")).toBe(false);
    const withProblem = { ...math, check: { score: 50, findings: [{ code: "x", severity: "problem" as const, message: "Task T1 loops", taskIds: [] }, { code: "y", severity: "tip" as const, message: "meh", taskIds: [] }] } };
    const probs = needsAttention({ ...base, plan, math: withProblem });
    expect(probs.filter((i) => i.kind === "problem")).toEqual([{ kind: "problem", text: "Task T1 loops", to: "#section-check" }]);
  });

  it("singular slip, and no suffix when the finish has not slipped", () => {
    const one = build("## P1: A\n- [ ] T1: Job (3d) @Kim\n  planned: 2026-12-01 → 2026-12-02", "2026-12-01", "baseline_set: 2026-12-01\n");
    expect(needsAttention({ ...base, ...one }).find((i) => i.kind === "slipped")?.text).toBe("1 task is behind the baseline, finish +1 working day");
    // T1 slipped but a later, longer task keeps the plan finish at or before its baseline.
    const flat = build("## P1: A\n- [ ] T1: Job (3d) @Kim\n  planned: 2026-12-01 → 2026-12-01\n- [ ] T2: Other (1d) @Ana\n  planned: 2026-12-01 → 2026-12-30", "2026-12-01", "baseline_set: 2026-12-01\n");
    expect(needsAttention({ ...base, ...flat }).find((i) => i.kind === "slipped")?.text).toBe("1 task is behind the baseline");
  });

  it("no baseline means no slipped item", () => {
    const { plan, math } = build("## P1: A\n- [ ] T1: Job (3d)", "2026-12-01");
    expect(needsAttention({ ...base, plan, math }).some((i) => i.kind === "slipped")).toBe(false);
  });

  it("exactly 5 overdue tasks has no overflow line, and skipped tasks are never overdue", () => {
    const body = "## P1: A\n" + Array.from({ length: 5 }, (_, i) => `- [ ] T${i + 1}: Job ${i + 1} (1d)`).join("\n") + "\n- [-] T6: Dropped (1d)";
    const { plan, math } = build(body);
    const items = needsAttention({ ...base, plan, math });
    expect(items).toHaveLength(5);
    expect(items.some((i) => i.text.startsWith("and "))).toBe(false);
  });

  it("no item text has an em dash, whatever the kind", () => {
    const body = "## P1: A\n" + [1, 2].map((i) => `- [ ] T${i}: Job ${i} (3d) @Kim approver: Kim\n  planned: 2026-12-01 → 2026-12-01`).join("\n") + "\n- [x] T3: Signed (1d) approver: Kim";
    const { plan, math } = build(body, "2027-01-04", "baseline_set: 2026-12-01\n");
    const withProblem = { ...math, check: { score: 1, findings: [{ code: "x", severity: "problem" as const, message: "A problem", taskIds: [] }] } };
    const items = needsAttention({ ...base, plan, math: withProblem, me: "Kim", manager: true, overBy: 5, statusUpdateOverdue: true, openIssues: 1 });
    expect(new Set(items.map((i) => i.kind))).toEqual(new Set(["overdue", "approval", "slipped", "budget", "update", "issues", "problem"]));
    for (const i of items) expect(i.text).not.toContain("\u2014");
    const mgr = needsAttention({ ...base, plan, math, me: "Ana", manager: true });
    expect(mgr.some((i) => i.kind === "approvals")).toBe(true);
    for (const i of mgr) expect(i.text).not.toContain("\u2014");
  });

  it("leaves out Plan Check problems the person chose not to see again", () => {
    const { plan, math } = build("## P1: A\n- [ ] T1: One (1d)", "2026-12-01");
    const findings = [
      { code: "a", severity: "problem" as const, message: "Task T1 has no owner assigned yet", taskIds: ["T1"] },
      { code: "b", severity: "problem" as const, message: "Nothing depends on the final handover", taskIds: [] },
    ];
    const m = { ...math, check: { score: 50, findings } };
    expect(needsAttention({ ...base, plan, math: m }).filter((i) => i.kind === "problem")).toHaveLength(2);
    const hidden = needsAttention({ ...base, plan, math: m, suppressions: [{ kind: "tip", text: "Task T1 has no owner assigned yet", taskIds: ["T1"] }] }).filter((i) => i.kind === "problem");
    expect(hidden.map((i) => i.text)).toEqual(["Nothing depends on the final handover"]);
  });

  it("does not count slipped milestones, like the Baseline section", () => {
    const body = "## P1: A\n- [ ] T1: Job (3d) @Kim\n  planned: 2026-12-01 → 2026-12-01\n- [ ] M1: Gate (milestone) depends: T1\n  planned: 2026-12-01 → 2026-12-01";
    const { plan, math } = build(body, "2026-12-01", "baseline_set: 2026-12-01\n");
    expect((math.variance.get("M1") ?? 0) > 0).toBe(true);
    expect(needsAttention({ ...base, plan, math }).find((i) => i.kind === "slipped")?.text).toMatch(/^1 task is behind/);
  });

  it("lists the most overdue first", () => {
    const body = "## P1: A\n- [ ] T1: Newer (1d) due: 2026-12-20\n- [ ] T2: Oldest (1d) due: 2026-12-05\n- [ ] T3: Middle (1d) due: 2026-12-10";
    const { plan, math } = build(body, "2027-01-04");
    expect(needsAttention({ ...base, plan, math }).map((i) => i.taskId)).toEqual(["T2", "T3", "T1"]);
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
  it("sees both critical and non-critical tasks, and leaves out skipped and finished-before-today ones", () => {
    const body = "## P1: A\n- [ ] T1: Long (10d)\n- [ ] T2: Short (1d)\n- [-] T3: Dropped (1d)";
    const { plan, math } = build(body, "2026-12-01");
    const r = comingUp(plan, math, "2026-12-01");
    const ids = r.items.map((i) => i.id);
    expect(ids).not.toContain("T3");
    expect(r.items.find((i) => i.id === "T1")?.critical).toBe(true);
    expect(r.items.find((i) => i.id === "T2")?.critical).toBe(false);
    // A day later, T2 (ended 2026-12-01) is behind us.
    expect(comingUp(plan, planMath(plan, ctx("2026-12-02")), "2026-12-02").items.map((i) => i.id)).toEqual(["T1"]);
  });
  it("flags work past its due date as overdue", () => {
    const { plan, math } = build("## P1: A\n- [ ] T1: Late (1d) due: 2027-01-01\n- [ ] T2: Fine (1d)", "2027-01-04", "start: 2027-01-04\n");
    const r = comingUp(plan, math, "2027-01-04").items;
    expect(r.find((i) => i.id === "T1")?.overdue).toBe(true);
    expect(r.find((i) => i.id === "T2")?.overdue).toBe(false);
  });
  it("flags milestones", () => {
    const { plan, math } = build("## P1: A\n- [ ] T1: Start (1d)\n- [ ] T2: Gate (milestone) depends: T1", "2026-12-01");
    expect(comingUp(plan, math, "2026-12-01").items.find((i) => i.id === "T2")?.milestone).toBe(true);
  });
});

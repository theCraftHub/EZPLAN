/** The plain-language status update: headline, Summary, Completed so far, Next steps, Also worth knowing. */
import { describe, expect, it } from "vitest";
import { joinAnd, levelPlan, onlyKnownNumbers, parsePlan, progressOf, reportAsText, statusFacts, templateReport, type Plan } from "../src";

const plan = (body: string, header = "", start = "2027-02-01") => parsePlan(`---\nrakuplan: 1\ntitle: Office move\nstart: ${start}\n${header}---\n${body}`).plan as Plan;
const update = (p: Plan, today: string, since?: string) => {
  const s = levelPlan(p, { today });
  const facts = statusFacts(p, s, progressOf(p, s, { today }), { today, ...(since ? { since } : {}) });
  const text = templateReport(facts);
  const section = (title: string) => text.sections.find((x) => x.title === title)?.text ?? "";
  return { facts, text, section };
};

const OFFICE = `## P1: Lease
- [x] T1: Sign the lease (2d) @Kim done: 2027-02-03 by Kim
- [x] T2: Approve floor plan (2d) @Ana done: 2027-02-04 by Ana
## P2: Fit-out
- [x] T3: Order furniture (2d) @Kim depends: T1 done: 2027-02-05 by Kim
- [x] T4: Choose paint colors (1d) @Ana approver: Pat depends: T2 done: 2027-02-04 by Ana
- [/] T5: Cabling quote (3d) @Ana depends: T4
- [ ] T6: Book movers (1d) @Kim depends: T3
- [ ] T7: Install network (5d) depends: T5
- [ ] M1: Keys handed over (milestone) depends: T6, T7
`;
/** Work starts Feb 8; the lease and the furniture order were done the week before. */
const office = (today: string) => update(plan(OFFICE, "", "2027-02-08"), today, "2027-02-05");

describe("status update", () => {
  it("reads as plain sentences, in the agreed order, for someone who never opens the plan", () => {
    const { text, section, facts } = office("2027-02-08");
    expect(text.headline).toBe("Office move: on track, 10% done, finishing Feb 16.");
    expect(text.sections.map((s) => s.title)).toEqual(["Summary", "Completed so far", "Next steps", "Also worth knowing"]);
    // Summary: how it's going, how much is done, and the one thing to watch.
    expect(section("Summary")).toBe('The project is on schedule to finish Feb 16. 3 of 7 tasks are done, 1 of them since Feb 5. The main thing to watch is "Choose paint colors", which is done but waiting for Pat to approve it.');
    expect(facts.watch).toEqual({ kind: "approval", title: "Choose paint colors", approver: "Pat" });
    // Completed so far: the whole plan, recent wins on top, by name; phases that are finished.
    expect(section("Completed so far")).toBe("Since Feb 5: Kim finished Order furniture. Before that: Approve floor plan and Sign the lease. Phase finished: Lease. 3 of 7 tasks done in all.");
    // Next steps: who does what and when, and the approval being waited on.
    expect(section("Next steps")).toBe("Ana is working on Cabling quote (until Feb 9). Kim starts Book movers today. Ready to start with nobody assigned yet: Install network (Feb 9). Waiting on: Pat to approve Choose paint colors.");
    expect(section("Also worth knowing")).toBe("Next milestone: Keys handed over, Feb 16.");
    // The AI check knows every number in the plain version, and there are no em dashes.
    expect(onlyKnownNumbers(text, facts)).toBe(true);
    expect(reportAsText(text)).not.toContain(String.fromCharCode(0x2014));
  });

  it("when work runs late, says so first and points at the overdue work", () => {
    const { text, section, facts } = office("2027-02-12");
    expect(text.headline).toMatch(/^Office move: off track, /);
    expect(facts.watch).toMatchObject({ kind: "overdue", count: 2, title: "Cabling quote", owner: "Ana" });
    expect(section("Summary")).toMatch(/^The project is off track: at the current pace it would finish [A-Z][a-z]{2} \d+, not Feb 16\./);
    expect(section("Summary")).toMatch(/The main thing to watch is 2 overdue tasks, starting with "Cabling quote" \(Ana\)\.$/);
    expect(section("Next steps")).toContain("Ana is working on Cabling quote (overdue).");
    expect(section("Also worth knowing")).toMatch(/^2 tasks are overdue: Cabling quote \(Ana\) and Book movers \(Kim\)\. At the current pace the work would finish /);
    expect(onlyKnownNumbers(text, facts)).toBe(true);
  });

  it("calls out a slip against the baseline", () => {
    const p = plan(`## P1: Work\n- [ ] T1: Install network (5d) @IT\n  planned: 2027-02-01 → 2027-02-03`, "baseline_set: 2027-02-01\n");
    const { section, facts } = update(p, "2027-02-01");
    expect(facts.watch).toMatchObject({ kind: "slipped", title: "Install network" });
    expect(section("Summary")).toMatch(/The main thing to watch is "Install network", which has slipped \d+ working days? against the plan\./);
    expect(section("Also worth knowing")).toMatch(/Running late against the baseline: Install network \(\d+ working days?\)\./);
  });

  it("says plainly when nothing is finished, nothing needs attention, or nothing is left", () => {
    const fresh = update(plan(`## P1: Work\n- [ ] T1: First step (1d) @Ana`), "2027-02-01");
    expect(fresh.section("Summary")).toBe("The project is on schedule to finish Feb 1. Nothing is finished yet. Nothing needs special attention right now.");
    expect(fresh.section("Completed so far")).toBe("Nothing is finished yet.");
    expect(fresh.section("Next steps")).toBe("Ana starts First step today.");
    expect(fresh.section("Also worth knowing")).toBe("Nothing else to flag.");

    const done = update(plan(`## P1: Work\n- [x] T1: Only step (1d) @Ana done: 2027-02-01 by Ana`), "2027-02-03");
    expect(done.text.headline).toMatch(/^Office move: complete, 100% done, finished /);
    expect(done.section("Summary")).toBe("All the work is done: 1 task finished.");
    expect(done.section("Next steps")).toBe("Nothing left to do.");
  });

  it("lists people without an owner separately and keeps long lists short", () => {
    const tasks = Array.from({ length: 9 }, (_, i) => `- [x] T${i + 1}: Step ${i + 1} (1h) done: 2027-02-01`).join("\n");
    const { section } = update(plan(`## P1: Work\n${tasks}\n- [ ] T10: Unowned (1d)`, "", "2027-02-02"), "2027-02-02", "2027-01-25");
    expect(section("Completed so far")).toMatch(/^Since Jan 25: Step 1, Step 2, Step 3, Step 4, Step 5, Step 6 and 3 more were also finished\./);
    expect(section("Next steps")).toMatch(/with nobody assigned/);
  });

  it("shows the year only when the date isn't in the current one", () => {
    const { text } = update(plan(`## P1: Work\n- [ ] T1: Long job (30d) @Ana`, "", "2027-12-01"), "2027-12-01");
    expect(text.headline).toMatch(/finishing Jan \d+, 2028\.$/);
  });

  it("joins lists the way people write them", () => {
    expect(joinAnd([])).toBe("");
    expect(joinAnd(["A"])).toBe("A");
    expect(joinAnd(["A", "B"])).toBe("A and B");
    expect(joinAnd(["A", "B", "C"])).toBe("A, B and C");
    expect(joinAnd(["A", "B", "C", "D"], 2)).toBe("A, B and 2 more");
  });
});

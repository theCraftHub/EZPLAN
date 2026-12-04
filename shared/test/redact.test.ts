import { describe, expect, it } from "vitest";
import { allTasks, budgetOf, messageFor, moneyOutsideBudget, type StatusFacts, opWithoutMoney, parsePlan, peopleWithoutRates, sectionsWithoutBudget, touchesMoney, wageTotalsOf, withoutMoney, type Applied, type Plan } from "../src";

const FILE = `---\nrakuplan: 1\ntitle: Kitchen\ncurrency: USD\n---\n## P1: Build\n- [x] T1: Cabinets (2d) @Jo cost: 987654/1350\n- [ ] T2: Paint (1d) @Ana\n## P2: Finish\n- [ ] T3: Clean (1d) @Ana cost: /80`;
const plan = () => parsePlan(FILE).plan as Plan;
const week = { hoursPerWeek: 40, workdays: [1, 2, 3, 4, 5] };

describe("money redaction", () => {
  it("withoutMoney removes every task cost and keeps everything else identical", () => {
    const p = plan();
    const r = withoutMoney(p);
    expect(JSON.stringify(r)).not.toContain("987654");
    expect(allTasks(r).every((t) => !("cost" in t))).toBe(true);
    const strip = (x: Plan) => JSON.parse(JSON.stringify(x, (k, v) => (k === "cost" ? undefined : v)));
    expect(r).toEqual(strip(p));
    expect(r.currency).toBe("USD");
    expect(allTasks(p)[0]!.cost).toEqual({ planned: 987654, actual: 1350 }); // the original is untouched
  });

  it("peopleWithoutRates keeps availability and drops the rate", () => {
    const people = { Ana: { hoursPerWeek: 20, rate: 123457 }, Jo: { hoursPerWeek: 40 } };
    expect(peopleWithoutRates(people)).toEqual({ Ana: { hoursPerWeek: 20 }, Jo: { hoursPerWeek: 40 } });
    expect(people.Ana.rate).toBe(123457);
  });

  it("cost edits reach people without access without the amount; other edits unchanged", () => {
    const cost = { kind: "setField" as const, taskId: "T1", field: "cost" as const, value: { planned: 987654 } };
    expect(touchesMoney(cost)).toBe(true);
    expect(opWithoutMoney(cost)).toEqual({ kind: "setField", taskId: "T1", field: "cost" });
    expect("value" in opWithoutMoney(cost)).toBe(false);
    const add = { kind: "addTask" as const, phaseId: "P1", task: { ...allTasks(plan())[0]!, id: "T9" } };
    expect(touchesMoney(add)).toBe(true);
    expect(JSON.stringify(opWithoutMoney(add))).not.toContain("987654");
    const title = { kind: "setField" as const, taskId: "T1", field: "title" as const, value: "New" };
    expect(touchesMoney(title)).toBe(false);
    expect(opWithoutMoney(title)).toBe(title);

    const applied: Applied = { seq: 4, env: { opId: "o", clientId: "c", op: cost }, effective: cost, actor: { userId: "u", name: "U" }, at: "2027-01-04" };
    const none = messageFor({ t: "applied", applied, version: 4 }, "none");
    expect(JSON.stringify(none)).not.toContain("987654");
    expect(none).toMatchObject({ t: "applied", version: 4, applied: { seq: 4 } });
    expect(messageFor({ t: "applied", applied, version: 4 }, "budget")).toMatchObject({ applied: { effective: { value: { planned: 987654 } } } });
    expect(JSON.stringify(messageFor({ t: "welcome", version: 1, plan: plan(), restoredForReview: [] }, "none"))).not.toContain("987654");
    expect(JSON.stringify(messageFor({ t: "welcome", version: 4, missed: [applied] }, "none"))).not.toContain("987654");
    const people = { t: "people" as const, people: { Ana: { hoursPerWeek: 20, rate: 123457 } } };
    expect(JSON.stringify(messageFor(people, "budget"))).not.toContain("123457");
    expect(JSON.stringify(messageFor(people, "wages"))).toContain("123457");
  });

  it("wage-based cost as totals only: totals match the full budget, tasks show only set costs", () => {
    const opts = { rates: { Ana: 50 }, time: [{ taskId: "T2", minutes: 600 }], workWeek: week };
    const full = budgetOf(plan(), opts);
    const w = wageTotalsOf(plan(), opts)!;
    expect(w).toEqual({ planned: 800, actual: 500, forecast: 820, byPhase: { P1: { planned: 400, actual: 500 }, P2: { planned: 400, actual: 0 } } });
    const partial = budgetOf(plan(), { time: opts.time, workWeek: week, wageTotals: w });
    expect([partial.planned, partial.actual, partial.forecast]).toEqual([full.planned, full.actual, full.forecast]);
    expect(partial.byPhase).toEqual(full.byPhase);
    expect(partial.tasks.get("T2")!.planned).toBeNull();
    expect(partial.tasks.get("T1")!.planned).toBe(987654);
    expect(wageTotalsOf(plan(), { workWeek: week })).toBeNull();
  });

  it("drops the Budget section of a report", () => {
    expect(sectionsWithoutBudget([{ title: "Done", text: "x" }, { title: "Budget", text: "$987,654" }])).toEqual([{ title: "Done", text: "x" }]);
  });

  it("finds money outside a report's Budget section", () => {
    const facts = { budget: { currency: "USD", planned: 1200, actual: 950, forecast: 1300, overBy: 100 } } as StatusFacts;
    const r = (headline: string, ...sections: [string, string][]) => ({ headline, sections: sections.map(([title, text]) => ({ title, text })) });
    expect(moneyOutsideBudget(r("A steady week: 40% done."), facts)).toBe(false);
    expect(moneyOutsideBudget(r("Fine.", ["Budget", "$950 spent of $1,200."]), facts)).toBe(false);
    expect(moneyOutsideBudget(r("Spent 950 so far."), facts)).toBe(true);
    expect(moneyOutsideBudget(r("Fine.", ["Done", "Paid 1,200 to the tiler."]), facts)).toBe(true);
    expect(moneyOutsideBudget(r("Saved $5 on paint."), { } as StatusFacts)).toBe(true);
    expect(moneyOutsideBudget(r("Over by 100 USD."), facts)).toBe(true);
    // Any grouping or decimal convention, and other money figures the caller passes (phase or wage totals).
    const eur = { budget: { currency: "EUR", planned: 98765, actual: 1200, forecast: 98765, overBy: 0 } } as StatusFacts;
    for (const say of ["Spent 1.200 so far.", "Planned 98.765 in all.", "Spent 1 200 so far.", "Spent 1'200 so far.", "Spent 1\u202f200.", "Spent \u20ac1.200,00 so far.", "Spent 1.200,00 so far.", "Spent 1,200.00."]) {
      expect([say, moneyOutsideBudget(r("Fine.", ["Progress", say]), eur)]).toEqual([say, true]);
    }
    expect(moneyOutsideBudget(r("Fine.", ["Progress", "3 tasks left, 40% done."]), eur)).toBe(false);
    expect(moneyOutsideBudget(r("Fine.", ["Progress", "Phase one at 4.500."]), eur, [4500])).toBe(true);
    // Neighbouring numbers are read one by one too (never only merged).
    for (const say of ["T3 1200 spent.", "Spent 1200, 98765 planned.", "Done: T3, 1200 spent so far.", "Week 2 1.200 spent.", "Spent 1200,98765."]) {
      expect([say, moneyOutsideBudget(r("Fine.", ["Progress", say]), eur)]).toEqual([say, true]);
    }
  });
});

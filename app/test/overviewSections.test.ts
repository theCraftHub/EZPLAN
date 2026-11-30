/** The Overview's collapsible sections: a saved preference, made safe. */
import { describe, expect, it } from "vitest";
import { normalizeSections, SECTIONS } from "../src/pages/plan/overviewSections";

const ids = SECTIONS.map((s) => s.id);

describe("normalizeSections", () => {
  it("lists the sections in the agreed order", () => {
    expect(SECTIONS.map((s) => s.label)).toEqual(["Milestones", "Workload", "Budget", "Baseline", "Latest status update", "Plan Check", "Try a change", "Recent activity"]);
  });

  it("nothing saved: default order, nothing hidden, nothing open", () => {
    for (const v of [undefined, null, "junk", 3, [], {}]) expect(normalizeSections(v)).toEqual({ order: ids, hidden: [], open: [] });
  });

  it("drops unknown ids and appends missing ones in default order", () => {
    const r = normalizeSections({ order: ["budget", "nope"], open: ["budget"] });
    expect(r.order).toEqual(["budget", ...ids.filter((x) => x !== "budget")]);
    expect(r.open).toEqual(["budget"]);
    expect(r.hidden).toEqual([]);
  });

  it("removes duplicates and ignores non-strings", () => {
    const r = normalizeSections({ order: ["workload", "workload", 7, "milestones"], hidden: ["activity", "activity", "x"], open: ["check", null, "check"] });
    expect(r.order.slice(0, 2)).toEqual(["workload", "milestones"]);
    expect(r.order).toHaveLength(ids.length);
    expect(new Set(r.order).size).toBe(ids.length);
    expect(r.hidden).toEqual(["activity"]);
    expect(r.open).toEqual(["check"]);
  });

  it("ignores the old dashboard layout shape", () => {
    expect(normalizeSections({ order: ["kpis", "critical"], hidden: ["upnext"], sizes: { kpis: 12 } })).toEqual({ order: ids, hidden: [], open: [] });
  });
});

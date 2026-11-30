/** The Overview's collapsible sections, and each person's saved choices for them (order, hidden, open). */
export const SECTIONS = [
  { id: "milestones", label: "Milestones" },
  { id: "workload", label: "Workload" },
  { id: "budget", label: "Budget" },
  { id: "baseline", label: "Baseline" },
  { id: "update", label: "Latest status update" },
  { id: "check", label: "Plan Check" },
  { id: "whatif", label: "Try a change" },
  { id: "activity", label: "Recent activity" },
] as const;

export type SectionId = (typeof SECTIONS)[number]["id"];
export type SectionPrefs = { order: SectionId[]; hidden: SectionId[]; open: SectionId[] };

/** Saved to the account, so it follows the person across devices. */
export const SECTIONS_PREF = "overview.sections";

const IDS = new Set<string>(SECTIONS.map((s) => s.id));
const DEFAULT_ORDER: SectionId[] = SECTIONS.map((s) => s.id);

const ids = (v: unknown): SectionId[] => {
  const list = (Array.isArray(v) ? v : []).filter((x): x is SectionId => typeof x === "string" && IDS.has(x));
  return list.filter((x, i) => list.indexOf(x) === i);
};

/** A saved preference, made safe: unknown ids dropped, duplicates removed, missing sections added in the default order. Default: all closed. */
export function normalizeSections(v: unknown): SectionPrefs {
  const raw = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as { order?: unknown; hidden?: unknown; open?: unknown };
  const order = ids(raw.order);
  return { order: [...order, ...DEFAULT_ORDER.filter((x) => !order.includes(x))], hidden: ids(raw.hidden), open: ids(raw.open) };
}

export const sectionLabel = (id: SectionId) => SECTIONS.find((s) => s.id === id)!.label;

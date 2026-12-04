/**
 * Money redaction (money access): what the server sends people by how much of a plan's money they
 * may see. One set of helpers, used by every path that sends plan data (plan page, live room,
 * History, downloads, share links, master plans, reports, AI prompts).
 *
 * - "none": no budget access. No task costs, no hourly rates, no totals.
 * - "budget": sees the budget, but not wages (company plans without `finance.wages`). Costs set
 *   directly on tasks stay per task; hourly rates are removed, so cost worked out from rates is only
 *   sent as plan and phase totals (see `wageTotalsOf` in budget.ts).
 * - "wages": everything, rates included (personal plans: anyone with budget access).
 */
import type { Applied, Op } from "./ops";
import type { Plan, Task } from "./schema";
import type { PersonAvailability } from "./level";
import type { ServerMessage } from "./live";

export type MoneyLevel = "none" | "budget" | "wages";

const taskWithoutCost = (t: Task): Task => {
  if (!("cost" in t)) return t;
  const { cost: _cost, ...rest } = t;
  return rest as Task;
};

/** The plan without any task cost; everything else (currency included, which says nothing) is identical. */
export function withoutMoney(plan: Plan): Plan {
  return { ...plan, phases: plan.phases.map((ph) => ({ ...ph, tasks: ph.tasks.map(taskWithoutCost) })) };
}

/** Plan people without hourly rates (availability, days off and busy times stay). */
export function peopleWithoutRates(people: Record<string, PersonAvailability>): Record<string, PersonAvailability> {
  return Object.fromEntries(
    Object.entries(people).map(([name, a]) => {
      if (!a || a.rate === undefined) return [name, a];
      const { rate: _rate, ...rest } = a;
      return [name, rest as PersonAvailability];
    }),
  );
}

/** Plan people as this level may see them. */
export function peopleFor(people: Record<string, PersonAvailability>, level: MoneyLevel): Record<string, PersonAvailability> {
  return level === "wages" ? people : peopleWithoutRates(people);
}

/** The plan as this level may see it (rates are never in the plan itself). */
export function planFor(plan: Plan, level: MoneyLevel): Plan {
  return level === "none" ? withoutMoney(plan) : plan;
}

/** Whether an edit writes money (refused for people without budget access). */
export function touchesMoney(op: Op): boolean {
  if (op.kind === "setField") return op.field === "cost";
  if (op.kind === "addTask") return op.task.cost !== undefined && op.task.cost !== null;
  // replacePlan is server-only (Version history restore keeps current costs; see app.ts).
  return false;
}

/**
 * An edit as someone without budget access receives it. A cost edit still arrives (so everyone's
 * version numbers stay in step) but carries no amount: no `value` at all, which on their copy (that
 * never had the cost) leaves the task without one, as it was.
 */
export function opWithoutMoney(op: Op): Op {
  if (op.kind === "setField" && op.field === "cost") return { kind: op.kind, taskId: op.taskId, field: op.field } as Op;
  if (op.kind === "addTask" && "cost" in op.task) return { ...op, task: taskWithoutCost(op.task) };
  if (op.kind === "replacePlan") return { ...op, plan: withoutMoney(op.plan) };
  return op;
}

export function appliedWithoutMoney(a: Applied): Applied {
  return { ...a, env: { ...a.env, op: opWithoutMoney(a.env.op) }, effective: opWithoutMoney(a.effective) };
}

/** A live message as a connection at this level receives it. */
export function messageFor(m: ServerMessage, level: MoneyLevel): ServerMessage {
  if (level === "wages") return m;
  if (m.t === "people") return { ...m, people: peopleWithoutRates(m.people) };
  if (level === "budget") return m;
  if (m.t === "applied") return { ...m, applied: appliedWithoutMoney(m.applied) };
  if (m.t === "welcome") return "plan" in m ? { ...m, plan: withoutMoney(m.plan) } : { ...m, missed: m.missed.map(appliedWithoutMoney) };
  return m;
}

/** Report or status update sections without the Budget section (for people without budget access). */
export function sectionsWithoutBudget<S extends { title: string }>(sections: S[]): S[] {
  return sections.filter((s) => s.title.trim().toLowerCase() !== "budget");
}

/**
 * A restore made by someone without budget access: everything comes back from the snapshot except
 * costs, which keep their current values (they can't see them, so they mustn't change them). A task
 * that exists now (in the plan or the Trash) keeps its current cost, or stays without one; a task
 * that exists only in the snapshot keeps the snapshot's cost.
 */
export function withCurrentCosts(snapshot: Plan, current: Task[]): Plan {
  const now = new Map(current.map((t) => [t.id, t]));
  return {
    ...snapshot,
    phases: snapshot.phases.map((ph) => ({
      ...ph,
      tasks: ph.tasks.map((t) => {
        const c = now.get(t.id);
        if (!c) return t;
        const rest = taskWithoutCost(t);
        return c.cost ? { ...rest, cost: structuredClone(c.cost) } : rest;
      }),
    })),
  };
}

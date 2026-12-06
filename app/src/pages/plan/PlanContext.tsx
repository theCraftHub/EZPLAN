/** What every part of an open plan needs to know about comments, without threading props. */
import { createContext, useContext } from "react";
import type { MoneyLevel, PersonAvailability, WorkWeek } from "@rakuplan/shared";

export interface PlanCtx {
  planId: string;
  canComment: boolean;
  /** Live comment counts per task. */
  counts: Record<string, number>;
  /** Bumped whenever any task's comments change (open threads reload). */
  tick: number;
  /** The signed-in person's name, and whether they manage the plan (managers may approve any task). */
  me?: string;
  manager?: boolean;
  /** Hourly rates and the work week, for budgets and time (step N4). */
  people?: Record<string, PersonAvailability>;
  workWeek?: WorkWeek;
  /**
   * How much of the plan's money this person gets (the server sends only that): "none" hides every
   * money control (time is hours only); "budget" shows costs and totals but no rates; "wages" all.
   */
  money?: MoneyLevel;
  /** Wage holders on company plans (only): people whose rate is the plan's own, not the company's. */
  planRates?: string[];
  /** After saving a person: whether their rate is now the plan's own. */
  setPlanRate?: (name: string, own: boolean) => void;
}

export const PlanContext = createContext<PlanCtx>({ planId: "", canComment: false, counts: {}, tick: 0 });
export const usePlanCtx = () => useContext(PlanContext);

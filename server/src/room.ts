/**
 * A live plan room: applies edits in order using the shared rules (shared/src/ops.ts) and
 * saves the result. Both hosts use this unchanged: the cloud inside a Durable Object, the
 * self-hosted server in memory.
 */
import { allTasks, awaitingApproval, describeOp, sameName, newRoom, serverApply, taskBefore, type Actor, type Applied, type OpEnvelope, type Plan, type RoomState } from "@rakuplan/shared";
import { recordActivity } from "./activity";
import { moneyLevel } from "./budgetAccess";
import { strongest } from "./invites";
import { notify, userForName } from "./notify";
import type { ApplyResult, Clock, Db } from "./ports";
import type { Role } from "./roles";

/** How many recent edit IDs a room remembers to ignore replays (sent again after a reconnect). */
const REMEMBERED_OP_IDS = 2000;
/** How many recent applied edits a room keeps so reconnecting clients can catch up. */
export const CATCH_UP_EDITS = 500;

/** What a room stores: the shared state plus recent applied edits for catch-up. */
export interface StoredRoomState extends RoomState {
  log: Applied[];
}

interface StoredRoomJson extends Omit<StoredRoomState, "appliedOpIds"> {
  appliedOpIds: string[];
}

export function roomToJson(state: StoredRoomState | RoomState): string {
  const ids = [...state.appliedOpIds].slice(-REMEMBERED_OP_IDS);
  const log = "log" in state ? state.log.slice(-CATCH_UP_EDITS) : [];
  const stored: StoredRoomJson = { ...state, appliedOpIds: ids, log };
  return JSON.stringify(stored);
}

export function roomFromJson(json: string): StoredRoomState {
  const stored = JSON.parse(json) as StoredRoomJson;
  return { ...stored, appliedOpIds: new Set(stored.appliedOpIds), log: stored.log ?? [] };
}

export function newRoomJson(plan: Plan): string {
  return roomToJson({ ...newRoom(plan), log: [] });
}

export async function loadRoom(db: Db, planId: string): Promise<StoredRoomState | null> {
  const row = await db.first<{ room: string }>(`SELECT room FROM plans WHERE id = ?`, [planId]);
  return row ? roomFromJson(row.room) : null;
}

export async function saveRoom(db: Db, planId: string, state: StoredRoomState, now: number): Promise<void> {
  await db.run(`UPDATE plans SET room = ?, title = ?, version = ?, updated_at = ? WHERE id = ?`, [roomToJson(state), state.plan.title, state.seq, now, planId]);
}

export type CatchUp = { version: number; missed: Applied[] } | { version: number; plan: Plan; restoredForReview: string[] };

/** One plan's room. Not safe for concurrent use: callers give each room one caller at a time. */
export class PlanRoomCore {
  private state: StoredRoomState | null = null;

  constructor(
    private readonly db: Db,
    readonly planId: string,
    private readonly clock: Clock,
  ) {}

  private async loaded(): Promise<StoredRoomState | null> {
    if (!this.state) this.state = await loadRoom(this.db, this.planId);
    return this.state;
  }

  async apply(envelope: OpEnvelope, from: Actor): Promise<ApplyResult> {
    // The manager flag is only for the permission check below; history keeps just who did it.
    const actor: Actor = { userId: from.userId, name: from.name };
    const state = await this.loaded();
    if (!state) return { status: "missing" };
    const before = taskBefore(envelope.op, state.plan);
    // Only the named approver (or a plan manager) approves.
    if (envelope.op.kind === "approve" && !state.appliedOpIds.has(envelope.opId)) {
      const task = allTasks(state.plan).find((t) => t.id === (envelope.op as { taskId: string }).taskId);
      const theirs = !!task?.approver && (sameName(task.approver, actor.name) || (await userForName(this.db, this.planId, task.approver)) === actor.userId);
      if (!from.approveAny && !theirs) return { status: "denied", error: task?.approver ? `Only ${task.approver} or a manager can approve this.` : "This task doesn't need an approval." };
    }
    const applied = serverApply(state, envelope, actor, this.clock.today());
    if (!applied) return { status: "duplicate", version: state.seq };
    state.log.push(applied);
    if (state.log.length > CATCH_UP_EDITS) state.log.splice(0, state.log.length - CATCH_UP_EDITS);
    await saveRoom(this.db, this.planId, state, this.clock.now());
    // Activity comes from the edit as applied and the signed-in person (never from the client).
    // Bulk changes (AI update, version restore) write one summary line from their endpoint instead.
    if (envelope.clientId !== "update" && envelope.clientId !== "restore") {
      const line = describeOp(applied.effective, before, state.plan, applied.actor.name);
      await recordActivity(this.db, this.planId, applied.actor, line, this.clock.now());
      const now = this.clock.now();
      const op = applied.effective;
      const t = "taskId" in op ? allTasks(state.plan).find((x) => x.id === op.taskId) : undefined;
      const link = t ? `/p/${this.planId}/checklist?task=${encodeURIComponent(t.id)}` : "";
      // Done and waiting: the approver hears about it. Approved or sent back: the owner does.
      if (t && op.kind === "setStatus" && op.status === "done" && awaitingApproval(t)) {
        const to = await userForName(this.db, this.planId, t.approver);
        if (to) await notify(this.db, now, { userId: to, planId: this.planId, kind: "assigned", text: `${t.title} is done and waiting for your approval (${state.plan.title})`, link }, applied.actor.userId);
      }
      if (t && op.kind === "approve") {
        const to = await userForName(this.db, this.planId, t.owner);
        if (to) await notify(this.db, now, { userId: to, planId: this.planId, kind: "assigned", text: op.decision === "approve" ? `${applied.actor.name} approved ${t.title}` : `${applied.actor.name} sent ${t.title} back${op.note ? `: ${op.note}` : ""}`, link }, applied.actor.userId);
      }
      // "Assigned to you": the new owner's name is linked to an account on this plan.
      if (line?.owner && line.taskId) {
        const to = await userForName(this.db, this.planId, line.owner);
        const title = allTasks(state.plan).find((t) => t.id === line.taskId)?.title ?? line.taskId;
        if (to) await notify(this.db, this.clock.now(), { userId: to, planId: this.planId, kind: "assigned", text: `${applied.actor.name} gave you ${title} on ${state.plan.title}`, link: `/p/${this.planId}/checklist?task=${encodeURIComponent(line.taskId)}` }, applied.actor.userId);
      }
    }
    return { status: "applied", applied, version: state.seq };
  }

  /**
   * Changes whenever anyone's money level on this plan may have changed: any company change (each is
   * in the company's audit log: permissions, roles, departments, people), the plan's maker, its budget list.
   */
  moneyEpoch(): Promise<string> {
    return moneyEpochOf(this.db, this.planId);
  }

  /** This person's role on the plan now, as opening it would give them (null: they can't open it). */
  roleOf(userId: string): Promise<Role | null> {
    return planRoleOf(this.db, this.planId, userId, this.clock.now());
  }

  moneyLevelOf(userId: string) {
    return moneyLevel(this.db, this.planId, userId);
  }

  /** What a client that last saw `since` needs: the missed edits, or the whole plan. */
  async catchUp(since: number | undefined): Promise<CatchUp | null> {
    const state = await this.loaded();
    if (!state) return null;
    const oldest = state.log[0]?.seq ?? state.seq + 1;
    if (since !== undefined && since > 0 && since <= state.seq && since >= oldest - 1) {
      return { version: state.seq, missed: state.log.filter((a) => a.seq > since) };
    }
    return { version: state.seq, plan: state.plan, restoredForReview: state.restoredForReview };
  }
}

/**
 * The role someone has on a plan, by the same rules as opening it (app.ts access()): through its
 * workspace or an unexpired plan invite, the stronger wins; archived plans are read-only. Null when
 * they can't open it, or are deactivated in the plan's company.
 */
export async function planRoleOf(db: Db, planId: string, userId: string, now: number): Promise<Role | null> {
  const r = await db.first<{ ws_role: Role | null; plan_role: Role | null; state: string }>(
    `SELECT m.role AS ws_role, pm.role AS plan_role, p.state FROM plans p JOIN workspaces w ON w.id = p.workspace_id
     LEFT JOIN members m ON m.workspace_id = p.workspace_id AND m.user_id = ?
     LEFT JOIN plan_members pm ON pm.plan_id = p.id AND pm.user_id = ? AND (pm.expires_at IS NULL OR pm.expires_at > ?)
     WHERE p.id = ? AND (m.user_id IS NOT NULL OR pm.user_id IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = w.org_id AND om.user_id = ? AND om.status != 'active')`,
    [userId, userId, now, planId, userId],
  );
  if (!r) return null;
  return r.state === "archived" ? "viewer" : strongest<Role>(r.ws_role, r.plan_role);
}

/** See PlanRoomCore.moneyEpoch. */
export async function moneyEpochOf(db: Db, planId: string): Promise<string> {
  const r = await db.first<{ a: number | null; maker: string; g: string | null; wv: number | null }>(
    `SELECT (SELECT MAX(l.seq) FROM audit_log l WHERE l.org_id = w.org_id) AS a, p.created_by AS maker,
            (SELECT o.wages_seq FROM organizations o WHERE o.id = w.org_id) AS wv,
            (SELECT COUNT(*) || ':' || COALESCE(MAX(added_at), 0) FROM budget_grants g WHERE g.plan_id = p.id) AS g
     FROM plans p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?`,
    [planId],
  );
  // The wage mark comes first ("w<seq>|"): live.ts ends money connections when only it moved (wages.ts).
  return r ? `w${r.wv ?? ""}|${r.a ?? 0}|${r.maker}|${r.g ?? ""}` : "";
}

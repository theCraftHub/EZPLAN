/**
 * Live connections to a plan room, the same on both hosts. A host supplies the open connections
 * (Durable Object sockets in the cloud, `ws` sockets self-hosted); this class handles messages,
 * applies edits through PlanRoomCore one at a time, confirms them to the sender, broadcasts
 * them to everyone, and keeps presence up to date.
 *
 * Money: each connection knows its person's money level (shared/src/redact.ts), worked out when it
 * opened (a reconnect works it out again; budget access changes end open connections). Every message
 * is sent at the receiver's level: without budget access the welcome plan has no costs, and a cost
 * edit arrives as the same edit with no amount (no `value`), so everyone's version numbers stay in
 * step; without wages, people's hourly rates are left out.
 *
 * Levels change without anyone reconnecting (a grant removed, a department move, a permission or
 * owner change). Each connection keeps the plan's "money epoch" (moneyEpochOf in room.ts: the
 * company's audit log position, the plan's maker and its budget list) as it was when its level was
 * worked out. Before anything goes out, the room reads the epoch; every connection with an older one
 * has its level worked out again, and is ended (ACCESS_CHANGED) when it changed, so it reconnects at
 * its new level. Nothing is sent to it before that. A level worked out just before an epoch move
 * (while connecting) carries the old epoch, so it is checked again on its first message.
 *
 * Access is checked the same way: with each epoch move the room also asks whether the person can
 * still open the plan, and with which role (room.ts planRoleOf, the rules opening it uses). Someone
 * deactivated, moved out of the workspace or given a new role is ended before anything else is sent.
 */
import { LIVE_MAX_MESSAGE, messageFor, parseOp, touchesMoney, type Actor, type ClientMessage, type MoneyLevel, type OpEnvelope, type PresencePerson, type ServerMessage } from "@rakuplan/shared";
import { PlanRoomCore } from "./room";
import type { ApplyResult } from "./ports";

import { canEdit, type Role } from "./roles";
export type LiveRole = Role;

export interface Peer {
  actor: Actor;
  role: LiveRole;
  /** How much money this connection may receive; missing means none (connections from before money access). */
  money?: MoneyLevel;
  /** The plan's money epoch when `money` was worked out (read before it); a different epoch means check again. */
  epoch?: string;
  /** Keeps a newer epoch on the connection (hosts that rebuild connections store it with the socket). */
  setEpoch?(epoch: string): void;
  send(message: string): void;
  /** Ends this connection (access removed or role changed). */
  close?(code: number, reason: string): void;
}

/** Why a cost edit is refused (live and over HTTP). */
export const NO_MONEY_WRITE = "Only people who can see this plan's budget can change costs.";

/** The wages part of a money epoch ("w<seq>|..." from moneyEpochOf); empty for epochs without one. */
const wageMark = (epoch: string | undefined) => (epoch && /^w\d*\|/.test(epoch) ? epoch.slice(0, epoch.indexOf("|")) : "");

/** What a check found for one person: their role on the plan now (null: they can't open it) and money level. */
type Seen = { role: LiveRole | null; level: MoneyLevel };

/** Close code telling the app its access changed: it reloads the plan (or shows it's gone). */
export const ACCESS_CHANGED = 4003;

export class LiveRoom {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly core: PlanRoomCore,
    /** The open connections right now (a function, because hibernating hosts rebuild the list). */
    private readonly peers: () => Peer[],
  ) {}

  /** Runs `fn` after everything queued before it, so edits apply strictly in order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** A message for everyone in the room (e.g. availability changed). */
  notify(message: ServerMessage): Promise<void> {
    return this.serial(async () => {
      this.broadcast(message, await this.fresh());
    });
  }

  /** Ends a person's connections here; they reconnect with their new role, or are refused. */
  kick(userId: string): void {
    for (const p of this.peers()) if (p.actor.userId === userId) p.close?.(ACCESS_CHANGED, "Access changed");
  }

  /** Ends every connection here (one call however many people: e.g. the budget list changed). */
  kickAll(): void {
    for (const p of this.peers()) this.end(p);
  }

  private end(p: Peer) {
    p.money = "none"; // nothing more with money, even before the host drops it
    try {
      p.close?.(ACCESS_CHANGED, "Access changed");
    } catch {
      // already closed
    }
  }

  /**
   * Checks one connection against `epoch`: ends it when the person can no longer open the plan (or
   * their role on it changed: deactivated, moved out of the workspace, a new role), when its money
   * level changed, or when the company's wages changed and it gets money (it reloads with the new
   * rates and totals); else records the epoch.
   */
  private async check(p: Peer, epoch: string, levels: Map<string, Seen>, ended?: Set<string>): Promise<MoneyLevel> {
    const id = p.actor.userId;
    if (!levels.has(id)) {
      const role = await this.core.roleOf(id);
      levels.set(id, { role, level: role ? await this.core.moneyLevelOf(id) : "none" });
    }
    const { role, level } = levels.get(id)!;
    if (role !== p.role || level !== (p.money ?? "none") || (level !== "none" && wageMark(p.epoch) !== wageMark(epoch))) {
      this.end(p);
      ended?.add(id);
      return "none";
    }
    else {
      p.epoch = epoch;
      p.setEpoch?.(epoch);
    }
    return level;
  }

  /**
   * Ends connections whose money level changed (see the note at the top). Returns the epoch it checked
   * against and the levels it worked out again, by person. Connections that attach while this runs
   * aren't in it: broadcast() treats any connection not at this epoch as having no money access.
   */
  private async fresh(): Promise<{ epoch: string; levels: Map<string, Seen>; ended: Set<string> }> {
    const levels = new Map<string, Seen>();
    const ended = new Set<string>();
    // Nobody here: nothing to check (a connection attaching later isn't at this made-up epoch).
    if (!this.peers().length) return { epoch: "\u0000nobody", levels, ended };
    const epoch = await this.core.moneyEpoch();
    for (const p of this.peers()) if (p.epoch !== epoch) await this.check(p, epoch, levels, ended);
    return { epoch, levels, ended };
  }

  /**
   * This connection's level now, or `ended` when the check just ended it (it gets nothing more). The
   * host may hand us a copy of the connection, so ask by person.
   */
  private async levelOf(peer: Peer): Promise<MoneyLevel | "ended"> {
    const { epoch, levels, ended } = await this.fresh();
    // Ended just now (this connection, as it was before the check).
    if (ended.has(peer.actor.userId) && peer.epoch !== epoch) return "ended";
    if (peer.epoch === epoch) return peer.money ?? "none";
    const was = new Set<string>();
    const level = await this.check(peer, epoch, levels, was); // attached while fresh() ran
    return was.size ? "ended" : level;
  }

  /**
   * Sends a message to every connection at its level. `at`: the epoch the levels were checked against;
   * a connection not at it (attached since, or checked under an older epoch) gets the money-free
   * variant now and is checked again right after. `null`: the message carries no money (presence).
   */
  private broadcast(message: ServerMessage, at: { epoch: string } | null, except?: Peer) {
    // One text per money level, made once.
    const texts = new Map<MoneyLevel, string>();
    let recheck = false;
    for (const p of this.peers()) {
      if (p === except) continue;
      let level = p.money ?? "none";
      if (at && p.epoch !== at.epoch) {
        level = "none";
        recheck = true;
      }
      let text = texts.get(level);
      if (text === undefined) texts.set(level, (text = JSON.stringify(messageFor(message, level))));
      try {
        p.send(text);
      } catch {
        // A connection that just closed; the host removes it.
      }
    }
    if (recheck) void this.serial(() => this.fresh()).catch(() => undefined);
  }

  presence(): void {
    const people = new Map<string, PresencePerson>();
    for (const p of this.peers()) {
      const known = people.get(p.actor.userId);
      if (known) known.connections++;
      else people.set(p.actor.userId, { userId: p.actor.userId, name: p.actor.name, connections: 1 });
    }
    this.broadcast({ t: "presence", people: [...people.values()] }, null);
  }

  /** An edit from the HTTP API: applied in the same queue and broadcast to every connection. */
  applyFromApi(envelope: OpEnvelope, actor: Actor): Promise<ApplyResult> {
    return this.serial(async () => {
      const result = await this.core.apply(envelope, actor);
      if (result.status === "applied") this.broadcast({ t: "applied", applied: result.applied, version: result.version }, await this.fresh());
      return result;
    });
  }

  /** A message from one connection. */
  message(peer: Peer, raw: string | ArrayBuffer): Promise<void> {
    const reply = (m: ServerMessage) => peer.send(JSON.stringify(m));
    const size = typeof raw === "string" ? raw.length : raw.byteLength;
    if (typeof raw !== "string" || size > LIVE_MAX_MESSAGE) {
      reply({ t: "error", error: "Messages must be text under 256 KB." });
      return Promise.resolve();
    }
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      reply({ t: "error", error: "That message isn't valid JSON." });
      return Promise.resolve();
    }
    return this.serial(async () => {
      // Checked again first: a connection whose person can't open the plan any more gets nothing.
      const level = await this.levelOf(peer);
      if (level === "ended") return;
      if (msg.t === "hello") {
        const since = typeof msg.since === "number" ? msg.since : undefined;
        const c = await this.core.catchUp(since);
        if (!c) return reply({ t: "error", error: "This plan no longer exists." });
        return reply(messageFor({ t: "welcome", ...c }, level));
      }
      if (msg.t === "edit") {
        const opId = typeof msg.opId === "string" ? msg.opId : "";
        const op = parseOp(msg.op);
        // Approving needs only a voice on the plan (commenters can be approvers); everything else needs edit rights.
        if (op?.kind === "approve" ? peer.role === "viewer" : !canEdit(peer.role)) return reply({ t: "ack", opId, status: "rejected", version: -1, error: "You can view this plan but not change it." });
        const okId = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 64;
        if (!op || !okId(msg.opId) || !okId(msg.clientId)) return reply({ t: "ack", opId, status: "rejected", version: -1, error: "This edit isn't valid." });
        if (touchesMoney(op) && level === "none") return reply({ t: "ack", opId, status: "rejected", version: -1, error: NO_MONEY_WRITE });
        // "Done by" comes from the connection's signed-in person, never the message.
        const result = await this.core.apply({ opId: msg.opId, clientId: msg.clientId, op }, peer.actor);
        if (result.status === "missing") return reply({ t: "error", error: "This plan no longer exists." });
        if (result.status === "denied") return reply({ t: "ack", opId, status: "rejected", version: -1, error: result.error });
        reply({ t: "ack", opId, status: result.status, version: result.version });
        if (result.status === "applied") this.broadcast({ t: "applied", applied: result.applied, version: result.version }, await this.fresh());
        return;
      }
      reply({ t: "error", error: "Unknown message." });
    });
  }
}

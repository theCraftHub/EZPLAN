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
 * owner change). Before anything goes out, the room compares the plan's "money epoch" (core.moneyEpoch:
 * the company's audit log position, the plan's maker and its budget list) with the one it last saw;
 * when it moved, every connection's level is worked out again and any connection whose level changed
 * is ended (ACCESS_CHANGED), so it reconnects at its new level. Nothing is sent to it before that.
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
  send(message: string): void;
  /** Ends this connection (access removed or role changed). */
  close?(code: number, reason: string): void;
}

/** Why a cost edit is refused (live and over HTTP). */
export const NO_MONEY_WRITE = "Only people who can see this plan's budget can change costs.";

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
      await this.fresh();
      this.broadcast(message);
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

  private epoch: string | null = null;

  /** Ends connections whose money level changed since the room last looked (see the note at the top). */
  private async fresh(): Promise<Map<string, MoneyLevel> | null> {
    const peers = this.peers();
    if (!peers.length) return null;
    const now = await this.core.moneyEpoch();
    if (now === this.epoch) return null;
    const levels = new Map<string, MoneyLevel>();
    for (const p of peers) {
      const id = p.actor.userId;
      if (!levels.has(id)) levels.set(id, await this.core.moneyLevelOf(id));
      if (levels.get(id) !== (p.money ?? "none")) this.end(p);
    }
    this.epoch = now;
    return levels;
  }

  /** This connection's level now (the host may hand us a copy of the connection, so ask by person). */
  private async levelOf(peer: Peer): Promise<MoneyLevel> {
    return (await this.fresh())?.get(peer.actor.userId) ?? peer.money ?? "none";
  }

  private broadcast(message: ServerMessage, except?: Peer) {
    // One text per money level, made once.
    const texts = new Map<MoneyLevel, string>();
    for (const p of this.peers()) {
      if (p === except) continue;
      const level = p.money ?? "none";
      let text = texts.get(level);
      if (text === undefined) texts.set(level, (text = JSON.stringify(messageFor(message, level))));
      try {
        p.send(text);
      } catch {
        // A connection that just closed; the host removes it.
      }
    }
  }

  presence(): void {
    const people = new Map<string, PresencePerson>();
    for (const p of this.peers()) {
      const known = people.get(p.actor.userId);
      if (known) known.connections++;
      else people.set(p.actor.userId, { userId: p.actor.userId, name: p.actor.name, connections: 1 });
    }
    this.broadcast({ t: "presence", people: [...people.values()] });
  }

  /** An edit from the HTTP API: applied in the same queue and broadcast to every connection. */
  applyFromApi(envelope: OpEnvelope, actor: Actor): Promise<ApplyResult> {
    return this.serial(async () => {
      const result = await this.core.apply(envelope, actor);
      if (result.status === "applied") {
        await this.fresh();
        this.broadcast({ t: "applied", applied: result.applied, version: result.version });
      }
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
      if (msg.t === "hello") {
        const level = await this.levelOf(peer);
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
        if (touchesMoney(op) && (await this.levelOf(peer)) === "none") return reply({ t: "ack", opId, status: "rejected", version: -1, error: NO_MONEY_WRITE });
        // "Done by" comes from the connection's signed-in person, never the message.
        const result = await this.core.apply({ opId: msg.opId, clientId: msg.clientId, op }, peer.actor);
        if (result.status === "missing") return reply({ t: "error", error: "This plan no longer exists." });
        if (result.status === "denied") return reply({ t: "ack", opId, status: "rejected", version: -1, error: result.error });
        reply({ t: "ack", opId, status: result.status, version: result.version });
        if (result.status === "applied") await this.fresh();
        if (result.status === "applied") this.broadcast({ t: "applied", applied: result.applied, version: result.version });
        return;
      }
      reply({ t: "error", error: "Unknown message." });
    });
  }
}

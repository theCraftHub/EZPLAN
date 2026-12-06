/** The live room's money check: a level worked out before an epoch move is checked again before anything is sent. */
import { describe, expect, it } from "vitest";
import { parsePlan, type Plan, type ServerMessage } from "@rakuplan/shared";
import { LiveRoom, type Peer } from "../src/live";
import type { PlanRoomCore } from "../src/room";

const plan = parsePlan("---\nrakuplan: 1\ntitle: P\n---\n## P1: Work\n- [ ] T1: Buy (1d) cost: 987654").plan as Plan;

function room(level: "none" | "wages", epoch = "e2") {
  const core = { moneyEpoch: async () => epoch, roleOf: async () => "editor", moneyLevelOf: async () => level, catchUp: async () => ({ version: 1, plan, restoredForReview: [] }) } as unknown as PlanRoomCore;
  const peers: (Peer & { got: ServerMessage[]; closed: number | null })[] = [];
  const add = (money: "none" | "wages", peerEpoch: string) => {
    const p = { actor: { userId: "u1", name: "U" }, role: "editor" as const, money, epoch: peerEpoch, got: [] as ServerMessage[], closed: null as number | null, send(m: string) { this.got.push(JSON.parse(m)); }, close(code: number) { this.closed = code; } };
    peers.push(p);
    return p;
  };
  return { live: new LiveRoom(core, () => peers.filter((p) => p.closed === null)), add };
}

describe("live money levels", () => {
  it("a connection whose level was worked out before the epoch moved is checked again and ended, with no money sent", async () => {
    const { live, add } = room("none");
    // The room has already seen the new epoch (another connection's message)...
    const other = add("none", "e2");
    await live.message(other, JSON.stringify({ t: "hello" }));
    // ...when a connection whose level was worked out just before the move sends its first message.
    const stale = add("wages", "e1");
    await live.message(stale, JSON.stringify({ t: "hello" }));
    expect(stale.closed).toBe(4003);
    expect(JSON.stringify(stale.got)).not.toContain("987654");
  });

  it("a current connection keeps its level; a stale one at the same level is kept and remembers the epoch", async () => {
    const { live, add } = room("wages");
    const current = add("wages", "e2");
    await live.message(current, JSON.stringify({ t: "hello" }));
    expect(current.closed).toBeNull();
    expect(JSON.stringify(current.got)).toContain("987654");
    const older = add("wages", "e1");
    await live.message(older, JSON.stringify({ t: "hello" }));
    expect(older.closed).toBeNull();
    expect(older.epoch).toBe("e2");
  });

  it("a wage change (the epoch's wage mark) ends connections with money at the same level, not those without", async () => {
    const { live, add } = room("wages", "w9|5|u-m|0:0");
    const paid = add("wages", "w7|4|u-m|0:0");
    await live.message(paid, JSON.stringify({ t: "hello" }));
    expect(paid.closed).toBe(4003);
    expect(JSON.stringify(paid.got)).not.toContain("987654");
    const same = add("wages", "w9|4|u-m|0:0"); // another audit row only: kept
    await live.message(same, JSON.stringify({ t: "hello" }));
    expect(same.closed).toBeNull();
    const none = room("none", "w9|5|u-m|0:0");
    const free = none.add("none", "w7|4|u-m|0:0");
    await none.live.message(free, JSON.stringify({ t: "hello" }));
    expect(free.closed).toBeNull();
  });

  it("a connection whose person can't open the plan any more (or has a new role) is ended, money or not", async () => {
    for (const now of [null, "viewer"] as const) {
      const core = { moneyEpoch: async () => "e2", roleOf: async () => now, moneyLevelOf: async () => "none", catchUp: async () => ({ version: 1, plan, restoredForReview: [] }) } as unknown as PlanRoomCore;
      const p = { actor: { userId: "u1", name: "U" }, role: "editor" as const, money: "none" as const, epoch: "e1", got: [] as ServerMessage[], closed: null as number | null, send(m: string) { this.got.push(JSON.parse(m)); }, close(code: number) { this.closed = code; } };
      const live = new LiveRoom(core, () => (p.closed === null ? [p] : []));
      await live.message(p, JSON.stringify({ t: "hello" }));
      expect(p.closed).toBe(4003);
      expect(p.got).toEqual([]);
    }
  });

  for (const during of ["moneyEpoch", "moneyLevelOf"] as const) {
    it(`a connection that attaches during ${during} never gets the amount: the cost edit arrives without it, or it is ended first`, async () => {
      let attach: (() => void) | null = null;
      const pause = async () => { await new Promise((r) => setTimeout(r, 5)); attach?.(); attach = null; };
      const core = {
        moneyEpoch: async () => { if (during === "moneyEpoch") await pause(); return "e2"; },
        roleOf: async () => "editor",
        moneyLevelOf: async () => { if (during === "moneyLevelOf") await pause(); return "none"; },
      } as unknown as PlanRoomCore;
      const peers: (Peer & { got: string[]; closed: number | null })[] = [];
      const mk = (userId: string, money: "none" | "wages", epoch: string) => ({ actor: { userId, name: userId }, role: "editor" as const, money, epoch, got: [] as string[], closed: null as number | null, send(m: string) { this.got.push(m); }, close(code: number) { this.closed = code; } });
      const live = new LiveRoom(core, () => peers.filter((p) => p.closed === null));
      // An existing connection checked under an older epoch (so its level is worked out again).
      peers.push(mk("a", "none", "e1"));
      const late = mk("b", "wages", "e1");
      attach = () => peers.push(late);
      const op = { kind: "setField" as const, taskId: "T1", field: "cost" as const, value: { planned: 987654 } };
      await live.notify({ t: "applied", applied: { seq: 1, env: { opId: "o", clientId: "c", op }, effective: op, actor: { userId: "x", name: "X" }, at: "2027-01-04" }, version: 1 });
      expect(late.got.join("")).not.toContain("987654");
      if (during === "moneyLevelOf") {
        expect(late.got).toHaveLength(1);
        expect(JSON.parse(late.got[0]!).applied.effective).toEqual({ kind: "setField", taskId: "T1", field: "cost" });
      }
      await new Promise((r) => setTimeout(r, 40)); // the re-check that follows
      expect(late.closed).toBe(4003);
    });
  }
});

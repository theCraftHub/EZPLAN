/** The live room's money check: a level worked out before an epoch move is checked again before anything is sent. */
import { describe, expect, it } from "vitest";
import { parsePlan, type Plan, type ServerMessage } from "@rakuplan/shared";
import { LiveRoom, type Peer } from "../src/live";
import type { PlanRoomCore } from "../src/room";

const plan = parsePlan("---\nrakuplan: 1\ntitle: P\n---\n## P1: Work\n- [ ] T1: Buy (1d) cost: 987654").plan as Plan;

function room(level: "none" | "wages", epoch = "e2") {
  const core = { moneyEpoch: async () => epoch, moneyLevelOf: async () => level, catchUp: async () => ({ version: 1, plan, restoredForReview: [] }) } as unknown as PlanRoomCore;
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
});

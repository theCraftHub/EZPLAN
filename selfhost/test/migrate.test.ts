/** Migration 7 rebuilds two tables to add the Commenter role: every existing row must survive. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "@rakuplan/server";
import { NodeSqliteDb } from "../src/adapters";

describe("migration 7 keeps plan members and invites", () => {
  it("copies rows and then accepts the commenter role", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mig-"));
    const db = new NodeSqliteDb(join(dir, "db.sqlite"));
    await db.run(`CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
    for (const m of MIGRATIONS.filter((x) => x.id <= 6)) await db.batch([...m.statements.map((sql) => ({ sql })), { sql: `INSERT INTO schema_migrations VALUES (?, ?, 0)`, params: [m.id, m.name] }]);
    await db.batch([
      { sql: `INSERT INTO users (id, name, email, created_at) VALUES ('u1', 'Alex', 'a@x.com', 0), ('u2', 'Sam', 's@x.com', 0)` },
      { sql: `INSERT INTO workspaces (id, name, work_week, created_at) VALUES ('w1', 'W', '{}', 0)` },
      { sql: `INSERT INTO plans (id, workspace_id, title, state, room, version, created_by, created_at, updated_at) VALUES ('p1', 'w1', 'P', 'active', '{}', 0, 'u1', 0, 0)` },
      { sql: `INSERT INTO plan_members VALUES ('p1', 'u2', 'viewer', 'u1', 5)` },
      { sql: `INSERT INTO invites (id, token_hash, plan_id, email, role, created_by, created_at, expires_at) VALUES ('i1', 'h', 'p1', 's@x.com', 'editor', 'u1', 1, 2)` },
    ]);
    expect(await migrate(db, 0)).toContain(7);
    expect(await db.all(`SELECT plan_id, user_id, role, added_at FROM plan_members`)).toEqual([{ plan_id: "p1", user_id: "u2", role: "viewer", added_at: 5 }]);
    expect((await db.first<{ role: string }>(`SELECT role FROM invites WHERE id = 'i1'`))?.role).toBe("editor");
    await db.run(`UPDATE plan_members SET role = 'commenter'`);
    await expect(db.run(`UPDATE plan_members SET role = 'owner'`)).rejects.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("migration 26 keeps company members and maps their old roles", () => {
  it("copies every org_members row with empty added and removed lists, then accepts the new roles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mig-"));
    const db = new NodeSqliteDb(join(dir, "db.sqlite"));
    await db.run(`CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
    for (const m of MIGRATIONS.filter((x) => x.id <= 25)) await db.batch([...m.statements.map((sql) => ({ sql })), { sql: `INSERT INTO schema_migrations VALUES (?, ?, 0)`, params: [m.id, m.name] }]);
    const roles = ["owner", "admin", "dept_admin", "helpdesk", "auditor", "member", "guest"];
    await db.batch([
      { sql: `INSERT INTO users (id, name, email, created_at) VALUES ${roles.map((r) => `('u-${r}', '${r}', '${r}@x.com', 0)`).join(", ")}` },
      { sql: `INSERT INTO organizations (id, name, industry, seats, settings, onboarding, created_by, created_at) VALUES ('o1', 'Co', NULL, 10, '{}', '{}', 'u-owner', 0)` },
      { sql: `INSERT INTO workspaces (id, name, work_week, created_at, org_id) VALUES ('w1', 'W', '{}', 0, 'o1')` },
      ...roles.map((r, i) => ({ sql: `INSERT INTO org_members (org_id, user_id, role, status, department, workspaces, source, joined_at, last_active_at, deactivated_at) VALUES ('o1', ?, ?, ?, ?, '["w1"]', 'invite', ?, ?, ?)`, params: [`u-${r}`, r, i === 6 ? "deactivated" : "active", i % 2 ? "Yard" : null, i, i * 10, i === 6 ? 99 : null] })),
      { sql: `INSERT INTO org_invites (id, org_id, token_hash, email, role, created_by, created_at, expires_at) VALUES ('i1', 'o1', 'h', 'n@x.com', 'auditor', 'u-owner', 0, 1)` },
    ]);
    const before = await db.all(`SELECT org_id, user_id, role, status, department, workspaces, source, joined_at, last_active_at, deactivated_at FROM org_members ORDER BY user_id`);
    expect(await migrate(db, 0)).toContain(26);
    expect(await db.all(`SELECT org_id, user_id, role, status, department, workspaces, source, joined_at, last_active_at, deactivated_at FROM org_members ORDER BY user_id`)).toEqual(before);
    expect(await db.all(`SELECT DISTINCT added, removed, custom_role FROM org_members`)).toEqual([{ added: "[]", removed: "[]", custom_role: null }]);
    expect((await db.first<{ added: string }>(`SELECT added FROM org_invites WHERE id = 'i1'`))?.added).toBe("[]");
    // Old role names are the new roles' keys, so each keeps its defaults; the new roles are accepted.
    for (const r of ["super_admin", "finance_admin", "security_admin", "pmo"]) await db.run(`UPDATE org_members SET role = ? WHERE user_id = 'u-member'`, [r]);
    await expect(db.run(`UPDATE org_members SET role = 'boss'`)).rejects.toThrow();
    expect(await db.all(`SELECT name FROM sqlite_master WHERE name IN ('org_roles', 'budget_grants', 'org_members_user') ORDER BY name`)).toEqual([{ name: "budget_grants" }, { name: "org_members_user" }, { name: "org_roles" }]);
    rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * Company permissions in the admin console (permissions spec): the person panel's permission editor
 * (a role or custom role, then every permission by group, showing what comes from the role, what was
 * added and what was taken away; switches only for what the viewer may grant; a preview before
 * saving) and the Roles page (built-in roles' defaults, custom roles made, changed and removed with
 * an "affects N people" preview). The server checks every rule again.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { BASELINE_PERMISSIONS, BASELINE_ROLES, DEPARTMENT_SCOPED, effectivePermissions, mayGrant, NOT_ENFORCED_YET, type PermissionKey } from "@rakuplan/shared";
import { api, ApiError, type CustomRole, type OrgDetail, type OrgPerson, type OrgRole, type PermissionCatalog, type PermissionChange } from "../../lib/api";
import { plural } from "../../lib/format";
import { Button, Card, Notice, Spinner } from "../../ui/kit";

const msg = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);
const input = "min-h-11 rounded-xl border border-line bg-surface px-3 text-base font-normal";

/** Whether this person may give or take away permissions at all (and so sees the Roles page). */
export const mayGrantAny = (org: OrgDetail) => !!org.can.permissions?.some((k) => k === "grant.any" || k === "grant.management");

const GLOBAL_ONLY = "Only people who can give any permission can give this.";
const notYours = (p: { key: PermissionKey; group: string }) => (p.group === "Finance" || p.key.startsWith("grant.") ? GLOBAL_ONLY : "You can only give permissions you hold.");
/** Department-limited viewers give only department-scoped (or baseline) permissions. */
const withinLimit = (k: PermissionKey, limited: boolean) => !limited || DEPARTMENT_SCOPED.has(k) || BASELINE_PERMISSIONS.has(k);

/**
 * Why the viewer can't change this permission for this person, or null when they can. `role`: the
 * role chosen in the form (a Guest made a Member can be given more before saving). Whether the
 * viewer may act on the person at all comes from the server (department, someone more powerful).
 */
function lockReason(p: PermissionCatalog["catalog"][number], role: OrgRole, limited: boolean): string | null {
  if (p.key === "own") return "Moves to someone else only by transfer.";
  if (role === "owner" && p.key === "grant.any") return "The Owner always keeps this.";
  if (role === "guest") return "Guests can't be given permissions.";
  if (!p.grantable) return notYours(p);
  if (!withinLimit(p.key, limited)) return "You can only give access limited to your department.";
  return null;
}

/** A small muted tag for permissions nothing checks yet (shared NOT_ENFORCED_YET), so nobody relies on them. */
const NotYet = ({ k }: { k: PermissionKey }) => (NOT_ENFORCED_YET.has(k) ? <span className="shrink-0 rounded-full px-2 py-0.5 text-xs text-muted ring-1 ring-line">Not enforced yet</span> : null);

const nameOf = (cat: PermissionCatalog, k: PermissionKey) => cat.catalog.find((p) => p.key === k)?.name ?? k;
const list = (cat: PermissionCatalog, keys: PermissionKey[]) => keys.map((k) => `“${nameOf(cat, k)}”`).join(", ");

/** The changes a preview found, in words. */
function ChangesText({ cat, changes, empty }: { cat: PermissionCatalog; changes: { added: PermissionKey[]; removed: PermissionKey[] }; empty: string }) {
  if (!changes.added.length && !changes.removed.length) return <span>{empty}</span>;
  return (
    <span className="flex flex-col gap-1">
      {changes.added.length > 0 && <span><strong>Gives:</strong> {list(cat, changes.added)}</span>}
      {changes.removed.length > 0 && <span><strong>Takes away:</strong> {list(cat, changes.removed)}</span>}
    </span>
  );
}

// ---------------------------------------------------------------- one person's permissions

export function PermissionEditor({ org, person, access, onSaved }: { org: OrgDetail; person: OrgPerson; access: { ok: boolean; reason: string | null }; onSaved: () => void }) {
  const [cat, setCat] = useState<PermissionCatalog | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { api.permissions(org.id).then(setCat).catch((e) => setError(msg(e, "Couldn't load permissions."))); }, [org.id]);
  if (error) return <Notice tone="bad">{error}</Notice>;
  if (!cat) return <Spinner label="Loading permissions" />;
  return <Editor key={person.id} org={org} cat={cat} person={person} access={access} onSaved={onSaved} />;
}

function Editor({ org, cat, person, access, onSaved }: { org: OrgDetail; cat: PermissionCatalog; person: OrgPerson; access: { ok: boolean; reason: string | null }; onSaved: () => void }) {
  const mine = useMemo(() => new Set(cat.mine), [cat.mine]);
  const limited = !!cat.limited;
  const startCustom = person.customRoleId ?? null;
  const savedNote = useRef<HTMLParagraphElement>(null);
  const [role, setRole] = useState<OrgRole>(person.role);
  const [custom, setCustom] = useState<string | null>(startCustom);
  const [added, setAdded] = useState<Set<PermissionKey>>(() => new Set((person.added ?? []) as PermissionKey[]));
  const [removed, setRemoved] = useState<Set<PermissionKey>>(() => new Set((person.removed ?? []) as PermissionKey[]));
  const [preview, setPreview] = useState<PermissionChange | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const customRole = cat.customRoles.find((r) => r.id === custom) ?? null;
  const base = new Set(customRole ? customRole.permissions : cat.roles.find((r) => r.key === role)?.defaults ?? []);
  const held = effectivePermissions({ role, added: [...added], removed: [...removed], custom: customRole });
  // The server says whether the viewer may change this person at all (and why not).
  const canEdit = access.ok;
  /** Roles the viewer may give: the baseline ones, or ones made only of permissions they may give. */
  const mayGive = (perms: readonly PermissionKey[], roleLimited: boolean) => perms.every((k) => mayGrant(mine, k) && withinLimit(k, limited)) && (!limited || roleLimited);
  useEffect(() => { if (done) savedNote.current?.focus(); }, [done]);
  const dirty = role !== person.role || custom !== startCustom || [...added].sort().join() !== [...(person.added ?? [])].sort().join() || [...removed].sort().join() !== [...(person.removed ?? [])].sort().join();
  const from = customRole ? `From ${customRole.name}` : "From role";

  const changed = () => { setPreview(null); setError(""); setDone(false); };
  const toggle = (k: PermissionKey, on: boolean) => {
    const a = new Set(added), r = new Set(removed);
    if (on) { r.delete(k); if (!base.has(k)) a.add(k); } else { a.delete(k); if (base.has(k)) r.add(k); }
    setAdded(a); setRemoved(r); changed();
  };
  const pick = (v: string) => {
    if (v.startsWith("custom:")) setCustom(v.slice(7));
    else { setCustom(null); setRole(v.slice(5) as OrgRole); }
    changed();
  };
  const body = (dryRun: boolean) => ({ role, customRole: custom, added: [...added], removed: [...removed], dryRun });
  const run = (dryRun: boolean) => {
    setBusy(true); setError("");
    api.setPermissions(org.id, person.id, body(dryRun))
      .then((r) => { if (dryRun) setPreview(r); else { setPreview(null); setDone(true); onSaved(); } })
      .catch((e) => { setError(msg(e, "That change isn't allowed.")); setPreview(null); })
      .finally(() => setBusy(false));
  };

  return (
    <section aria-label="Permissions" className="flex flex-col gap-3">
      <h3 className="m-0 text-[17px] font-bold">Permissions</h3>
      {!canEdit && <p className="m-0 rounded-xl bg-surface-2 p-3 text-sm text-ink-2 ring-1 ring-line"><strong>You can't change their permissions.</strong> {access.reason ?? ""} This is what they have.</p>}
      <label className="flex flex-col gap-1.5 text-sm font-semibold">Role
        <select aria-label="Role" value={custom ? `custom:${custom}` : `role:${role}`} disabled={!canEdit || person.role === "owner"} onChange={(e) => pick(e.target.value)} className={input}>
          <optgroup label="Built-in roles">
            {cat.roles.filter((r) => r.key !== "owner" || person.role === "owner").map((r) => {
              const ok = r.key === person.role || BASELINE_ROLES.includes(r.key) || mayGive(r.defaults, false);
              return <option key={r.key} value={`role:${r.key}`} disabled={!ok}>{r.name}{ok ? "" : " (you can't give this)"}</option>;
            })}
          </optgroup>
          {cat.customRoles.length > 0 && (
            <optgroup label="Custom roles">
              {cat.customRoles.map((r) => {
                const ok = r.id === startCustom || mayGive(r.permissions, r.limited);
                return <option key={r.id} value={`custom:${r.id}`} disabled={!ok}>{r.name}{r.limited ? " (their department)" : ""}{ok ? "" : " (you can't give this)"}</option>;
              })}
            </optgroup>
          )}
        </select>
        <span className="font-normal text-ink-2">{person.role === "owner" ? "Ownership moves only by transfer (below)." : customRole ? `${customRole.name} replaces the role's defaults. Their role stays ${cat.roles.find((r) => r.key === role)?.name ?? role} for workspaces.` : "A role is a starting set. Add or take away single permissions below."}</span>
      </label>
      {cat.groups.map((g) => {
        const perms = cat.catalog.filter((p) => p.group === g);
        return (
          <fieldset key={g} className="m-0 flex flex-col rounded-xl border border-line p-0">
            <legend className="ml-3 px-1 text-sm font-bold">{g}</legend>
            {perms.map((p) => {
              const on = held.has(p.key);
              const state = on ? (added.has(p.key) ? "Added" : base.has(p.key) || p.key === "own" || p.key === "grant.any" ? from : "") : removed.has(p.key) ? "Removed" : "";
              const lock = canEdit ? lockReason(p, role, limited) : null;
              const editable = canEdit && !lock;
              const chip = state && <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-bold ${state === "Added" ? "bg-good-soft text-good" : state === "Removed" ? "bg-warn-soft text-warn" : "bg-surface-2 text-ink-2 ring-1 ring-line"}`}>{state}</span>;
              const row = "flex min-h-11 items-center gap-3 border-t border-line px-3 py-1.5 first-of-type:border-t-0";
              // An editable row is one label: the whole row toggles the switch (a 44px target).
              return editable ? (
                <label key={p.key} className={`${row} cursor-pointer hover:bg-surface-2`}>
                  <span id={`perm-${p.key}`} className={`min-w-0 flex-1 text-[14px] ${on ? "font-semibold" : "text-ink-2"}`}>{p.name}</span>
                  <NotYet k={p.key} />
                  {chip}
                  <input type="checkbox" role="switch" aria-checked={on} aria-labelledby={`perm-${p.key}`} checked={on} onChange={(e) => toggle(p.key, e.target.checked)} className="h-6 w-6 shrink-0" />
                </label>
              ) : (
                <div key={p.key} className={row}>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className={`text-[14px] ${on ? "font-semibold" : "text-ink-2"}`}>{p.name}</span>
                    {lock && p.key !== "own" && <span className="text-xs text-muted">{lock}</span>}
                  </span>
                  <NotYet k={p.key} />
                  {chip}
                  <span className="sr-only">{on ? "Has it" : "Doesn't have it"}</span>
                </div>
              );
            })}
          </fieldset>
        );
      })}
      {canEdit && (
        <div className="sticky -bottom-5 -mb-5 flex flex-col gap-2 bg-surface pt-2 pb-5">
          {preview && (
            <div role="status" aria-label="Preview of the change" className="flex flex-col gap-1 rounded-xl bg-surface-2 p-3 text-sm ring-1 ring-line">
              <ChangesText cat={cat} changes={preview.changes} empty="Nothing they can do changes." />
              {preview.role !== person.role && <span>Their role becomes {cat.roles.find((r) => r.key === preview.role)?.name}.</span>}
            </div>
          )}
          {error && <Notice tone="bad">{error}</Notice>}
          {done && !dirty && <p ref={savedNote} tabIndex={-1} role="status" className="m-0 text-sm font-semibold text-good outline-none">Permissions saved. They apply from their next action.</p>}
          {dirty && (
            <div className="flex flex-wrap gap-2">
              {/* One button whose words change, so focus stays on it from preview to save. */}
              <Button disabled={busy} onClick={() => run(!preview)}>{preview ? (busy ? "Saving…" : "Save permissions") : "Preview changes"}</Button>
              <Button variant="secondary" onClick={() => { setRole(person.role); setCustom(startCustom); setAdded(new Set((person.added ?? []) as PermissionKey[])); setRemoved(new Set((person.removed ?? []) as PermissionKey[])); changed(); }}>Undo my changes</Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- roles

type Draft = { id: string | null; name: string; permissions: Set<PermissionKey>; limited: boolean };

export function Roles({ org }: { org: OrgDetail }) {
  const [cat, setCat] = useState<PermissionCatalog | null>(null);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<{ role: CustomRole; affects: number } | null>(null);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState("");
  const noteRef = useRef<HTMLDivElement>(null);
  // After saving or deleting, focus goes to what happened.
  useEffect(() => { if (note) noteRef.current?.focus(); }, [note]);
  const load = () => api.permissions(org.id).then(setCat).catch((e) => setError(msg(e, "Couldn't load roles.")));
  useEffect(() => { void load(); }, [org.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!mayGrantAny(org)) return <Notice tone="warn">Only people who can give permissions see roles.</Notice>;
  if (error) return <Notice tone="bad">{error}</Notice>;
  if (!cat) return <Spinner label="Loading roles" />;
  // Department-limited viewers (by role or by custom role) only make roles limited to the department.
  const limitedMe = !!cat.limited;
  return (
    <>
      <Card aria-label="Custom roles" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="m-0 text-lg font-bold">Custom roles</h2>
          {!draft && <Button onClick={() => { setNote(""); setProblem(""); setDraft({ id: null, name: "", permissions: new Set(), limited: limitedMe }); }}><Plus aria-hidden size={18} /> New role</Button>}
        </div>
        <p className="m-0 text-sm text-ink-2">A custom role is a named set of permissions you give in place of a role's defaults. Changing one changes it for everyone who has it.</p>
        {note && <div ref={noteRef} tabIndex={-1} className="outline-none"><Notice tone="good">{note}</Notice></div>}
        {problem && <Notice tone="bad">{problem}</Notice>}
        {draft && <RoleForm org={org} cat={cat} draft={draft} limitedMe={limitedMe} onDone={(text) => { setDraft(null); setNote(text); void load(); }} onCancel={() => setDraft(null)} />}
        {cat.customRoles.length === 0 && !draft && <p className="m-0 text-[15px] text-muted">No custom roles yet.</p>}
        {cat.customRoles.length > 0 && (
          <ul className="m-0 flex list-none flex-col p-0" aria-label="Custom roles list">
            {cat.customRoles.map((r) => (
              <li key={r.id} className="flex flex-col gap-2 border-t border-line py-3 first:border-t-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="flex min-w-0 flex-1 flex-col"><strong className="text-[15px]">{r.name}</strong><span className="text-sm text-ink-2">{plural(r.permissions.length, "permission")} · {plural(r.people, "person", "people")}{r.limited ? " · limited to their department" : ""}</span></span>
                  <Button variant="secondary" aria-label={`Edit ${r.name}`} onClick={() => { setNote(""); setProblem(""); setRemoving(null); setDraft({ id: r.id, name: r.name, permissions: new Set(r.permissions), limited: r.limited }); }}><Pencil aria-hidden size={16} /> Edit</Button>
                  <Button variant="ghost" aria-label={`Delete ${r.name}`} onClick={() => { setNote(""); setProblem(""); api.deleteRole(org.id, r.id, true).then((x) => setRemoving({ role: r, affects: x.affects })).catch((e) => setProblem(msg(e, "You can't delete this role."))); }}><Trash2 aria-hidden size={16} /></Button>
                </div>
                {removing?.role.id === r.id && (
                  <div role="status" className="flex flex-col gap-2 rounded-xl bg-warn-soft/50 p-3 text-sm ring-1 ring-warn/30">
                    <span>{removing.affects ? `${plural(removing.affects, "person", "people")} go back to their role's defaults (their own added and removed permissions stay).` : "Nobody has this role."}</span>
                    <div className="flex flex-wrap gap-2">
                      <Button variant="danger" onClick={() => api.deleteRole(org.id, r.id, false).then(() => { setRemoving(null); setNote(`Deleted ${r.name}.`); void load(); }).catch((e) => setProblem(msg(e, "Couldn't delete it.")))}>Delete {r.name}</Button>
                      <Button variant="secondary" onClick={() => setRemoving(null)}>Cancel</Button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card aria-label="Built-in roles" className="flex flex-col gap-2">
        <h2 className="m-0 text-lg font-bold">Built-in roles</h2>
        <p className="m-0 text-sm text-ink-2">Each role's starting permissions. They can't be changed, but you can add or take away permissions for one person in their panel on People.</p>
        <ul className="m-0 flex list-none flex-col p-0">
          {cat.roles.map((r) => (
            <li key={r.key} className="border-t border-line first:border-t-0">
              <details className="group">
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 py-2 text-[15px]">
                  <ChevronRight aria-hidden size={16} className="shrink-0 text-muted group-open:rotate-90" />
                  <strong className="flex-1">{r.name}</strong>
                  <span className="text-sm text-ink-2">{plural(r.defaults.length, "permission")}{r.limitedToDepartment ? " · their department" : ""}</span>
                </summary>
                <ul className="m-0 mb-3 ml-6 flex list-disc flex-col gap-0.5 pl-4 text-sm text-ink-2">{r.defaults.map((k) => <li key={k}>{nameOf(cat, k)}</li>)}</ul>
              </details>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

function RoleForm({ org, cat, draft, limitedMe, onDone, onCancel }: { org: OrgDetail; cat: PermissionCatalog; draft: Draft; limitedMe: boolean; onDone: (note: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(draft.name);
  const [perms, setPerms] = useState(draft.permissions);
  const [limited, setLimited] = useState(draft.limited);
  const [preview, setPreview] = useState<{ affects: number; changes: { added: PermissionKey[]; removed: PermissionKey[] } } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const edited = () => { setPreview(null); setError(""); };
  const ready = name.trim() && perms.size > 0;
  const body = { name: name.trim(), permissions: [...perms], limited };
  const save = (dryRun: boolean) => {
    setBusy(true); setError("");
    const go = draft.id
      ? api.updateRole(org.id, draft.id, { ...body, dryRun }).then((r) => (dryRun ? setPreview({ affects: r.affects, changes: r.changes }) : onDone(`Saved ${r.name}${r.affects ? ` for ${plural(r.affects, "person", "people")}` : ""}.`)))
      : dryRun ? Promise.resolve(setPreview({ affects: 0, changes: { added: [...perms], removed: [] } })) : api.createRole(org.id, body).then((r) => onDone(`Made ${r.name}. Give it to people from their panel on People.`));
    go.catch((e) => { setError(msg(e, "Couldn't save the role.")); setPreview(null); }).finally(() => setBusy(false));
  };
  return (
    <form aria-label={draft.id ? `Edit ${draft.name}` : "New role"} className="flex flex-col gap-3 rounded-2xl bg-surface-2 p-4 ring-1 ring-line" onSubmit={(e) => { e.preventDefault(); save(!preview); }}>
      <label className="flex flex-col gap-1.5 text-sm font-semibold">Role name<input value={name} maxLength={60} onChange={(e) => { setName(e.target.value); edited(); }} placeholder="For example: Payroll clerk" className={input} /></label>
      <label className="flex min-h-11 items-center gap-3 text-[15px]"><input type="checkbox" className="h-5 w-5" checked={limited || limitedMe} disabled={limitedMe} aria-describedby={limitedMe ? "role-limited-note" : undefined} onChange={(e) => { setLimited(e.target.checked); edited(); }} /> Limited to their department</label>
      {limitedMe && <p id="role-limited-note" className="m-0 -mt-2 text-sm text-ink-2">You give access only within your department, so roles you make are always limited to it.</p>}
      {cat.groups.map((g) => {
        const list = cat.catalog.filter((p) => p.group === g && p.key !== "own");
        if (!list.length) return null;
        return (
          <fieldset key={g} className="m-0 flex flex-col rounded-xl border border-line bg-surface p-0">
            <legend className="ml-3 px-1 text-sm font-bold">{g}</legend>
            {list.map((p) => (
              <label key={p.key} className="flex min-h-11 items-center gap-3 border-t border-line px-3 py-1.5 first-of-type:border-t-0">
                <input type="checkbox" className="h-5 w-5 shrink-0" checked={perms.has(p.key)} disabled={!p.grantable || !withinLimit(p.key, limitedMe)} onChange={(e) => { const n = new Set(perms); if (e.target.checked) n.add(p.key); else n.delete(p.key); setPerms(n); edited(); }} />
                <span className="flex min-w-0 flex-col"><span className={`text-[14px] ${p.grantable && withinLimit(p.key, limitedMe) ? "" : "text-muted"}`}>{p.name}</span>{!p.grantable ? <span className="text-xs text-muted">{notYours(p)}</span> : !withinLimit(p.key, limitedMe) && <span className="text-xs text-muted">You can only give access limited to your department.</span>}</span>
                <span className="ml-auto"><NotYet k={p.key} /></span>
              </label>
            ))}
          </fieldset>
        );
      })}
      {preview && (
        <div role="status" aria-label="Preview of the role" className="flex flex-col gap-1 rounded-xl bg-surface p-3 text-sm ring-1 ring-line">
          <strong>{draft.id ? (preview.affects ? `This changes ${plural(preview.affects, "person", "people")} with this role.` : "Nobody has this role yet.") : "A new role: nobody has it yet."}</strong>
          {draft.id && <ChangesText cat={cat} changes={preview.changes} empty="No permissions change." />}
        </div>
      )}
      {error && <Notice tone="bad">{error}</Notice>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!ready || busy}>{preview ? (busy ? "Saving…" : "Save role") : "Preview"}</Button>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

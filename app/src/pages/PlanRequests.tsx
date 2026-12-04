/**
 * Plan requests in the app: one request (its preview, then approve or turn down with a reason),
 * the Home cards ("Plan requests" for approvers, "Your requests" for the people who asked) and the
 * admin console's list.
 */
import { useEffect, useState } from "react";
import { Check, ClipboardList, X } from "lucide-react";
import { api, ApiError, type ImportPreview, type Me, type PlanRequest } from "../lib/api";
import { Link } from "../lib/router";
import { Button, Card, Notice, PageTitle, Spinner } from "../ui/kit";
import { PlanPreviewCard } from "./NewPlan";

const msg = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);
const when = (at: number) => new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const STATUS: Record<PlanRequest["status"], { word: string; cls: string }> = {
  pending: { word: "Waiting", cls: "bg-warn-soft text-warn" },
  approved: { word: "Approved", cls: "bg-good-soft text-good" },
  denied: { word: "Turned down", cls: "bg-bad-soft text-bad" },
};
function StatusChip({ status }: { status: PlanRequest["status"] }) {
  return <span className={`rounded-full px-2.5 py-1 text-xs font-bold ${STATUS[status].cls}`}>{STATUS[status].word}</span>;
}

/** One request: who asked, for where, their note; the plan's preview; approve or turn down. */
export function PlanRequestPage({ id }: { id: string }) {
  const [r, setR] = useState<PlanRequest | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => {
    api.planRequest(id).then(setR).catch((e) => setError(msg(e, "Couldn't load this request.")));
    api.planRequestPreview(id).then(setPreview).catch((e) => setPreviewError(msg(e, "Couldn't show this plan.")));
  };
  useEffect(load, [id]);
  const decide = async (decision: "approve" | "deny") => {
    setBusy(true);
    setError("");
    try {
      await api.decidePlanRequest(id, decision, decision === "deny" ? reason.trim() : undefined);
      setDenying(false);
      setR(await api.planRequest(id));
    } catch (e) { setError(msg(e, "Couldn't save the decision.")); } finally { setBusy(false); }
  };
  if (!r) return error ? <Notice tone="bad">{error}</Notice> : <Spinner label="Loading the request" />;
  return (
    <>
      <PageTitle title="Plan request" sub={`${r.title} · ${r.workspaceName}`} />
      {error && <Notice tone="bad">{error}</Notice>}
      <Card aria-label="Request" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2"><StatusChip status={r.status} /><span className="text-sm text-ink-2">Asked by {r.requester.name} on {when(r.createdAt)} for {r.workspaceName}</span></div>
        {r.note && <p className="m-0 rounded-xl bg-surface-2 px-3 py-2 text-[15px]"><span className="font-semibold">Note: </span>{r.note}</p>}
        {r.status === "approved" && <p className="m-0 text-[15px]">Approved by {r.decidedBy}{r.decidedAt ? ` on ${when(r.decidedAt)}` : ""}.{r.planId && <> <Link to={`/p/${r.planId}`} className="font-semibold text-primary-ink underline">Open the plan</Link></>}</p>}
        {r.status === "denied" && <p className="m-0 text-[15px]">Turned down by {r.decidedBy}{r.decidedAt ? ` on ${when(r.decidedAt)}` : ""}. Reason: {r.reason}</p>}
        {r.mayDecide && !denying && (
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void decide("approve")} disabled={busy || !preview} title={preview ? undefined : "Approve once the plan's preview has loaded"}><Check aria-hidden size={18} /> Approve</Button>
            <Button variant="secondary" onClick={() => setDenying(true)} disabled={busy}><X aria-hidden size={18} /> Turn down</Button>
          </div>
        )}
        {r.mayDecide && denying && (
          <div className="flex flex-col gap-2">
            <label className="flex flex-col gap-1.5 text-sm font-semibold">Reason ({r.requester.name} sees it)
              <textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} placeholder="For example: let's wait for next quarter's budget" className="rounded-xl border border-line bg-surface px-3 py-2 text-base font-normal" />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void decide("deny")} disabled={busy || !reason.trim()}>Turn down</Button>
              <Button variant="secondary" onClick={() => setDenying(false)} disabled={busy}>Cancel</Button>
            </div>
          </div>
        )}
      </Card>
      {previewError && <Notice tone="warn">{previewError}</Notice>}
      {!preview && !previewError && <Spinner label="Loading the plan" />}
      {preview && <PlanPreviewCard preview={preview} kicker={r.status === "approved" ? "The plan as asked for" : "Preview · not made yet"} />}
    </>
  );
}

/** Every company I'm in: the requests I may decide and my own. */
function useRequests(me: Me) {
  const [list, setList] = useState<PlanRequest[] | null>(null);
  useEffect(() => {
    const orgs = me.orgs ?? [];
    if (!orgs.length) return setList([]);
    Promise.all(orgs.map((o) => api.planRequests(o.id).then((r) => r.requests).catch(() => [] as PlanRequest[]))).then((all) => setList(all.flat()));
  }, [me]);
  return list;
}

function RequestRow({ r, mine }: { r: PlanRequest; mine?: boolean }) {
  return (
    <li>
      <Link to={`/plan-requests/${r.id}`} className="flex min-h-11 flex-wrap items-center gap-2 rounded-xl bg-surface-2 px-3 py-2 text-[15px] hover:ring-1 hover:ring-primary/50">
        <span className="min-w-0 flex-1"><span className="font-semibold">{r.title}</span><span className="block text-sm text-ink-2">{mine ? r.workspaceName : `${r.requester.name} · ${r.workspaceName}`} · {when(r.createdAt)}</span></span>
        <StatusChip status={r.status} />
      </Link>
    </li>
  );
}

/** Home: "Plan requests" (approvers, waiting ones) and "Your requests" (recent ones I asked for). */
export function PlanRequestsHome({ me }: { me: Me }) {
  const list = useRequests(me);
  if (!list) return null;
  const toDecide = list.filter((r) => r.mayDecide);
  const mine = list.filter((r) => r.requester.id === me.user.id).slice(0, 5);
  return (
    <>
      {toDecide.length > 0 && (
        <Card aria-label="Plan requests" className="flex flex-col gap-2">
          <h2 className="m-0 flex items-center gap-2 text-lg font-bold"><ClipboardList aria-hidden size={20} className="text-primary" /> Plan requests · {toDecide.length}</h2>
          <p className="m-0 text-sm text-ink-2">Plans people asked for. Open one to see it, then approve or turn it down.</p>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">{toDecide.slice(0, 5).map((r) => <RequestRow key={r.id} r={r} />)}</ul>
        </Card>
      )}
      {mine.length > 0 && (
        <Card aria-label="Your requests" className="flex flex-col gap-2">
          <h2 className="m-0 text-lg font-bold">Your requests</h2>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">{mine.map((r) => <RequestRow key={r.id} r={r} mine />)}</ul>
        </Card>
      )}
    </>
  );
}

/** The admin console's "Plan requests" section: everything waiting for me in this company. */
export function ConsolePlanRequests({ orgId }: { orgId: string }) {
  const [list, setList] = useState<PlanRequest[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { api.planRequests(orgId).then((r) => setList(r.requests.filter((x) => x.mayDecide))).catch((e) => setError(msg(e, "Couldn't load plan requests."))); }, [orgId]);
  if (error) return <Notice tone="bad">{error}</Notice>;
  if (!list) return <Spinner label="Loading plan requests" />;
  return (
    <Card aria-label="Plan requests" className="flex flex-col gap-2">
      <p className="m-0 text-[15px] text-ink-2">People who can't make company plans directly ask for them here. Open one to see the plan, then approve it (it's made with them as its maker) or turn it down with a reason.</p>
      {list.length === 0 ? <p className="m-0 text-[15px]">Nothing waiting.</p> : <ul className="m-0 flex list-none flex-col gap-2 p-0">{list.map((r) => <RequestRow key={r.id} r={r} />)}</ul>}
    </Card>
  );
}

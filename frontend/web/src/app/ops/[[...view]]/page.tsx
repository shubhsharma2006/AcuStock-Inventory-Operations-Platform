"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";

type Failure = {
  requestId: string; module: string; route: string; code: string; status: number;
  spans?: { operation: string; durationMs: number; endMs: number; failed: boolean }[];
  frames: string[]; createdAt: string; release: string; durationMs: number; traceId: string;
};
type Group = { _id: string; count: number; latest: Failure; releases: string[] };
type Incident = { status: string; severity: string; assignee: string; history: { at: string; status: string; note: string }[] };
type Summary = {
  dbStats: Record<string, number>;
  database: boolean; uptime: number; failures: number; release: string;
  performance: { name: string; total: number; p50: number; p95: number; p99: number }[];
};
const field = "rounded border border-slate-600 bg-slate-900 px-3 py-2 text-sm";
const button = "rounded bg-emerald-300 px-4 py-2 font-semibold text-slate-950 disabled:opacity-50";

function IncidentForm({ id, incident, reload }: { id: string; incident: Incident | null; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <section className="space-y-3">
    <h2 className="text-xl font-semibold">Incident history</h2>
    {incident?.history.map((row, index) => <p key={index}>{new Date(row.at).toLocaleString()} · {row.status} · {row.note}</p>)}
    <form className="flex flex-wrap gap-3" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = Object.fromEntries(new FormData(form));
      setBusy(true);
      setError("");
      try {
        await apiFetch('/ops/errors/' + id, { method: "PATCH", body: JSON.stringify(data) });
        form.reset();
        reload();
      } catch (e) { setError(e instanceof Error ? e.message : "Update failed"); }
      finally { setBusy(false); }
    }}>
      <select aria-label="Status" className={field} defaultValue={incident?.status} name="status">
        {["open","investigating","resolved","reopened"].map(s => <option key={s}>{s}</option>)}
      </select>
      <select aria-label="Severity" className={field} defaultValue={incident?.severity || "medium"} name="severity">
        {["low","medium","high","critical"].map(s => <option key={s}>{s}</option>)}
      </select>
      <input className={field} name="assignee" defaultValue={incident?.assignee} placeholder="Engineer alias" maxLength={60}/>
      <input className={field + " grow"} required name="note" placeholder="Technical note only. Omit customer data." maxLength={500}/>
      <button disabled={busy} className={button}>Save update</button>
    </form>
    {error && <p role="alert">{error}</p>}
  </section>;
}

function Jobs() {
  const [message, setMessage] = useState("");
  const jobs = useQuery<{ pending: number; retrying: number; failed: number;
    jobs: { _id: string; requestId?: string; attempts: number; release: string }[] }>({
    queryKey: ["ops", "jobs"], queryFn: () => apiFetch("/ops/jobs"), gcTime: 0, retry: false, refetchInterval: 15000,
  });
  if (!jobs.data) return <p>{jobs.error?.message || "Loading jobs…"}</p>;
  return <section className="space-y-4">
    <p>Shift sales reports · {jobs.data.pending} pending · {jobs.data.retrying} retrying · {jobs.data.failed} failed</p>
    <p role="status">{message}</p>
    {jobs.data.jobs.map(job => <div className="flex flex-wrap items-center justify-between gap-3" key={job._id}>
      <span>{job.requestId || job._id} · {job.release} · {job.attempts} attempts</span>
      <button className={button} onClick={async () => {
        try {
          await apiFetch("/ops/jobs/" + job._id + "/retry", { method: "POST" });
          setMessage("Queued for retry.");
          await jobs.refetch();
        } catch (e) { setMessage(e instanceof Error ? e.message : "Retry failed"); }
      }}>Retry job</button>
    </div>)}
  </section>;
}

function Incidents() {
  const list = useQuery<{ incidents: (Incident & { fingerprint: string; updatedAt: string })[] }>({
    queryKey: ["ops", "incidents"], queryFn: () => apiFetch("/ops/incidents"), gcTime: 0, retry: false,
  });
  if (!list.data) return <p>{list.error?.message || "Loading incidents…"}</p>;
  return <section>{!list.data.incidents.length && "No incidents recorded."}
    {list.data.incidents.map(row => <Link className="block border-t border-slate-700 py-4" key={row.fingerprint}
      href={"/ops/errors/" + row.fingerprint}>{row.severity} · {row.status} · {row.assignee || "Unassigned"} · {new Date(row.updatedAt).toLocaleString()} · {row.fingerprint}</Link>)}
  </section>;
}

const titles: Record<string, string> = { overview: "Service health", errors: "Errors", performance: "API latency",
  jobs: "Background jobs", incidents: "Incidents", database: "MongoDB activity" };

export default function Operations() {
  const { view = [] } = useParams<{ view?: string[] }>();
  const [page = "overview", id] = view;
  const [reference, setReference] = useState("");
  const summary = useQuery<Summary>({ queryKey: ["ops", "overview"], queryFn: () => apiFetch("/ops/overview"),
    retry: false, gcTime: 0, refetchInterval: 30000 });
  const groups = useQuery<{ groups: Group[] }>({ queryKey: ["ops", "errors", reference],
    queryFn: () => apiFetch("/ops/errors?requestId=" + encodeURIComponent(reference)),
    enabled: summary.isSuccess && !id && ["overview", "errors"].includes(page), retry: false, gcTime: 0 });
  const search = typeof window === "undefined" ? "" : window.location.search;
  const detail = useQuery<{ events: Failure[]; incident: Incident | null }>({
    queryKey: ["ops", id, "detail", search], enabled: Boolean(summary.isSuccess && id), gcTime: 0, retry: false,
    queryFn: () => apiFetch("/ops/errors/" + encodeURIComponent(id) + search),
  });
  const info = summary.data;
  const error = summary.error || groups.error || detail.error;
  if (error) return <main className="p-10" role="alert">{error.message}</main>;
  if (!info) return <main className="p-10">Checking engineering access…</main>;
  return <main className="min-h-screen bg-slate-950 text-slate-100">
    <div className="mx-auto max-w-6xl space-y-7 px-5 py-10">
      <nav className="flex flex-wrap gap-5 text-sm text-emerald-300">
        <Link href="/ops/overview">AcuStock Operations</Link>
        <Link href="/ops/errors">Errors</Link>
        <Link href="/ops/performance">Performance</Link>
        <Link href="/ops/database">Database</Link>
        <Link href="/ops/jobs">Jobs</Link>
        <Link href="/ops/incidents">Incidents</Link>
      </nav>
      <h1 className="text-3xl font-semibold">{id ? "Error details" : titles[page] || "Unknown page"}</h1>
      <p>Release {info.release} · MongoDB {info.database ? "connected" : "offline"} · Process uptime {info.uptime}s · {info.failures} server errors in the last hour</p>
      {page === "jobs" ? <Jobs/> : page === "incidents" ? <Incidents/> : page === "database" ? <section>
        <p className="mb-4">Current API instance since startup · Slow operations take at least 250 ms</p>
        {Object.entries(info.dbStats).map(([key, count]) => <p className="border-t border-slate-800 py-3" key={key}>{key} · {count}</p>)}
      </section> : page === "performance" ? <div className="overflow-auto">
        <p className="mb-4">Current process since startup · Upper bounds in milliseconds</p>
        <table className="w-full text-left text-sm"><thead><tr>{["Endpoint","Calls","p50","p95","p99"].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{info.performance.map(row => <tr key={row.name} className="border-t border-slate-800">
            <td className="py-3">{row.name}</td><td>{row.total}</td><td>{row.p50}</td><td>{row.p95}</td><td>{row.p99}</td>
          </tr>)}</tbody></table></div> : id ? <>
        {detail.data && <IncidentForm key={id + detail.data.incident?.history.length} id={id} incident={detail.data.incident} reload={detail.refetch}/>}
        {detail.data?.events.map(event => <article key={event.requestId} className="space-y-2 border-t border-slate-700 pt-4">
          <h2 className="font-mono text-amber-300">{event.code} · {event.status}</h2>
          <p>{event.module} {event.route} · {event.durationMs}ms · {event.release} · {new Date(event.createdAt).toLocaleString()}</p>
          <p className="break-all">Reference {event.requestId} · Trace {event.traceId}</p>
          {event.spans?.map((span, i) => <p key={i} className="font-mono text-sm">+{span.endMs}ms · MongoDB {span.operation} · {span.durationMs}ms {span.failed && "failed"}</p>)}
          <pre className="overflow-auto text-sm">{event.frames.join("\n")}</pre>
        </article>)}
      </> : <>
        <form className="flex gap-2" onSubmit={event => {
          event.preventDefault();
          setReference(String(new FormData(event.currentTarget).get("reference")).trim());
        }}>
          <input className={field + " min-w-0 grow"} name="reference" placeholder="Support reference" aria-label="Support reference"/>
          <button className={button}>Search</button>
        </form>
        <h2 className="text-lg">{reference ? "Matching request" : "Errors in the last 24 hours"}</h2>
        {groups.data?.groups.length === 0 && <p>No matching errors.</p>}
        {groups.data?.groups.map(group => <Link key={group._id} className="block border-t border-slate-800 py-3 hover:text-emerald-300"
          href={'/ops/errors/' + group._id + (reference ? '?requestId=' + encodeURIComponent(reference) : '')}>
          {group.latest.module} · {group.latest.code} · {group.count} occurrences · {group.releases.join(", ")}
          <div className="break-all text-sm text-slate-400">{group.latest.requestId} · {new Date(group.latest.createdAt).toLocaleString()}</div>
        </Link>)}
      </>}
    </div>
  </main>;
}

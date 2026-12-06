import { useEffect, useRef, useState } from "react";
import type { ObservationDetail, ObservationSummary, PolicyCatalogEntry } from "../../../src/types.ts";
import { errorMessage, getArchive, getArchiveDetail } from "../lib/api.ts";
import { Badge, formatDate } from "./Shared.tsx";

type ArchiveList =
  | { kind: "loading" }
  | { kind: "loaded"; rows: ObservationSummary[] }
  | { kind: "error"; message: string };

export function ArchivePanel({ baseUrl, policies, onSelect, selectedId }: {
  baseUrl: string;
  policies: PolicyCatalogEntry[];
  onSelect: (observation: ObservationDetail) => void;
  selectedId: string | undefined;
}) {
  const [feed, setFeed] = useState("");
  const [revision, setRevision] = useState(0);
  const [list, setList] = useState<ArchiveList>({ kind: "loading" });
  const [selection, setSelection] = useState<{ kind: "loading"; id: string } | { kind: "error"; message: string }>();
  const currentLoad = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void getArchive(baseUrl, { feed: feed || undefined, limit: 50 }, controller.signal).then(
      (rows) => { if (!controller.signal.aborted) setList({ kind: "loaded", rows }); },
      (error: unknown) => { if (!controller.signal.aborted) setList({ kind: "error", message: errorMessage(error) }); },
    );
    return () => controller.abort();
  }, [baseUrl, feed, revision]);

  useEffect(() => () => currentLoad.current?.abort(), []);

  function refresh(nextFeed: string) {
    setList({ kind: "loading" });
    setFeed(nextFeed);
    setRevision((value) => value + 1);
  }

  async function open(id: string) {
    currentLoad.current?.abort();
    const controller = new AbortController();
    currentLoad.current = controller;
    setSelection({ kind: "loading", id });
    try {
      const observation = await getArchiveDetail(baseUrl, id, controller.signal);
      if (controller.signal.aborted) return;
      setSelection(undefined);
      onSelect(observation);
    } catch (error) {
      if (!controller.signal.aborted) setSelection({ kind: "error", message: errorMessage(error) });
    }
  }

  return (
    <section className="panel" aria-labelledby="archive-title">
      <header className="panel-header">
        <p className="eyebrow">D1 index / R2 evidence</p>
        <h2 id="archive-title">Archive replay</h2>
        <p className="muted">Open a saved observation without running the prover.</p>
      </header>
      <div className="panel-body flow">
        <div className="row input-row">
          <div className="field flow-small">
            <label htmlFor="archive-feed">Filter by feed</label>
            <select id="archive-feed" value={feed} onChange={(event) => refresh(event.target.value)}>
              <option value="">All feeds</option>
              {policies.map((policy) => <option key={policy.name} value={policy.name}>{policy.name}</option>)}
            </select>
          </div>
          <button className="button" type="button" onClick={() => refresh(feed)} disabled={list.kind === "loading"}>Reload archive</button>
        </div>
        {list.kind === "loading" && <p className="muted" role="status">Loading saved observations…</p>}
        {list.kind === "error" && <p className="inline-error" role="alert">{list.message}</p>}
        {selection?.kind === "error" && <p className="inline-error" role="alert">{selection.message}</p>}
        {list.kind === "loaded" && (list.rows.length ? (
          <div className="table-scroll">
            <table className="archive-table">
              <thead><tr><th scope="col">Observation</th><th scope="col">Observed at</th><th scope="col">Evidence</th></tr></thead>
              <tbody>
                {list.rows.map((row) => (
                  <tr key={row.observationId} className={selectedId === row.observationId ? "selected" : undefined}>
                    <th scope="row">
                      <button className="text-button" type="button" onClick={() => void open(row.observationId)}
                        aria-current={selectedId === row.observationId ? "true" : undefined}>
                        {row.feedName ?? "Custom policy"}
                      </button>
                      <p className="muted"><code>{row.observationId}</code></p>
                    </th>
                    <td>{formatDate(row.observedAtMs)}</td>
                    <td><Badge>{selection?.kind === "loading" && selection.id === row.observationId ? "Loading…" : row.evidenceKind}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="muted">No saved observations match this filter.</p>)}
      </div>
    </section>
  );
}

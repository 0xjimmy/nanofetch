import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { useEffect, useRef, useState } from "react";
import type { ObservationDetail, ObservationSummary, PolicyCatalogEntry } from "../../../src/types.ts";
import { errorMessage, getArchive, getArchiveDetail } from "../lib/api.ts";
import { LoadingStatus, Spinner } from "./Activity.tsx";
import { RefreshIcon } from "./Icons.tsx";
import { Badge, formatDate } from "./Shared.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table.tsx";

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

  const latest = list.kind === "loaded" ? list.rows[0] : undefined;

  return (
    <Card aria-labelledby="archive-title" className="bg-card/85 py-0 backdrop-blur-sm">
      <CardHeader className="border-b border-border/60 px-5 py-4 sm:px-6">
        <p className="font-mono text-xs tracking-wide text-muted-foreground uppercase">Saved evidence</p>
        <CardTitle id="archive-title" className="font-display text-xl tracking-tight">Archive replay</CardTitle>
      </CardHeader>

      <CardContent className="grid min-w-0 content-start gap-4 px-5 py-5 sm:px-6">
        <GlassSelect
          label="Filter by feed"
          placeholder="All feeds"
          className="w-full sm:max-w-xs"
          tempo="quick"
          value={feed || "__all__"}
          options={[
            { value: "__all__", label: "All feeds" },
            ...policies.map((policy) => ({ value: policy.name, label: policy.name })),
          ]}
          onValueChange={(next) => refresh(!next || next === "__all__" ? "" : next)}
        />

        {list.kind === "loading" && <LoadingStatus>Loading saved observations…</LoadingStatus>}
        {list.kind === "error" && (
          <Alert variant="destructive">
            <AlertDescription>{list.message}</AlertDescription>
          </Alert>
        )}
        {selection?.kind === "error" && (
          <Alert variant="destructive">
            <AlertDescription>{selection.message}</AlertDescription>
          </Alert>
        )}

        {list.kind === "loaded" && (list.rows.length ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Observation</TableHead>
                <TableHead scope="col">Observed at</TableHead>
                <TableHead scope="col">Evidence</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.rows.map((row) => (
                <TableRow key={row.observationId} data-state={selectedId === row.observationId ? "selected" : undefined}>
                  <TableCell className="font-medium">
                    <Button
                      variant="link"
                      className="h-auto whitespace-normal p-0 text-left font-medium"
                      type="button"
                      onClick={() => void open(row.observationId)}
                      aria-current={selectedId === row.observationId ? "true" : undefined}
                    >
                      {row.feedName ?? "Custom policy"}
                    </Button>
                    <p className="wrap-anywhere text-xs text-muted-foreground"><code>{row.observationId}</code></p>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{formatDate(row.observedAtMs)}</TableCell>
                  <TableCell>
                    <Badge>{selection?.kind === "loading" && selection.id === row.observationId ? "Loading…" : row.evidenceKind}</Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : <p className="wrap-anywhere text-sm text-muted-foreground">No saved observations match this filter.</p>)}
      </CardContent>

      <CardFooter className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 px-5 py-4 sm:px-6">
        <GlassButton size="md" material="clear" icon={<RefreshIcon />} type="button" onClick={() => refresh(feed)} disabled={list.kind === "loading"}>
          Reload archive
        </GlassButton>
        {latest && (
          <GlassButton
            size="md"
            material="tinted"
            className="bg-primary text-primary-foreground"
            type="button"
            disabled={selection?.kind === "loading"}
            onClick={() => void open(latest.observationId)}
          >
            {selection?.kind === "loading" && <Spinner />} Open latest
          </GlassButton>
        )}
      </CardFooter>
    </Card>
  );
}

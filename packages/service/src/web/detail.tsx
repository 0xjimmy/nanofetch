import { island } from "../../lib/preact/server";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Chart } from "@/components/ui/chart";
import { CodeBlock } from "@/components/ui/code-block";
import { TableCell, TableRow } from "@/components/ui/table";
import { decodePayload, type PolicyV1, type PublicFeedValue, type TrackedFeed } from "@/sdk";
import { DataTable, formatValue, Panel, PublicBadge, schemaText } from "./common";
import { CopyHash } from "./controls";

const Copy = island("copy", CopyHash);

export function FeedDetail({ feed, policy, rows }: { feed: TrackedFeed; policy: PolicyV1; rows: PublicFeedValue[] }) {
  const series = rows.toReversed().map(row => ({
    time: new Date(row.observedAtMs).toISOString().slice(11, 19),
    value: Number(decodePayload(row.payload).price) / 1e8,
  }));
  return <section class="section">
    <Breadcrumb><BreadcrumbList>
      <BreadcrumbItem><BreadcrumbLink href="/feeds">Feeds</BreadcrumbLink></BreadcrumbItem>
      <BreadcrumbSeparator>/</BreadcrumbSeparator><BreadcrumbItem><BreadcrumbPage>{feed.label}</BreadcrumbPage></BreadcrumbItem>
    </BreadcrumbList></Breadcrumb>
    <div class="actions justify-between">
      <h1>{feed.label}</h1><Button asChild><a href={"/playground?policyHash=" + feed.policyHash}>Use this feed</a></Button>
    </div>
    <div class="actions"><span class="eyebrow">policyHash</span><code class="break-all text-xs">{feed.policyHash}</code>
      <Copy props={{ hash: feed.policyHash }} /></div>
    <div class="grid items-start gap-6 lg:grid-cols-[3fr_2fr]">
      <Panel title="Public observation history">
        <PublicBadge />
        <Chart data={series} xKey="time" series={[{ key: "value", label: feed.label + " · UTC" }]} type="area" />
        <h3 class="font-semibold">Recent public observations</h3>
        <DataTable headings={["observedAtMs", "Value", "tradeTimeMs"]}>
          {rows.slice(0, 8).map(row => <TableRow key={row.observedAtMs} class="font-mono text-xs">
            <TableCell>{row.observedAtMs}</TableCell><TableCell>{formatValue(feed, row)}</TableCell>
            <TableCell>{decodePayload(row.payload).tradeTimeMs}</TableCell>
          </TableRow>)}
        </DataTable>
      </Panel>
      <Panel title="Policy &amp; output schema">
        <p class="muted break-all">{policy.transport.method} {policy.transport.url}</p>
        <code class="block text-sm">{schemaText(feed.schema)}</code>
        <CodeBlock code={JSON.stringify(policy, null, 2)} size="sm" wrap copyable={false} />
      </Panel>
    </div>
  </section>;
}

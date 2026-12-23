import { useState } from "preact/hooks";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { CardLink, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { TableCell, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { PublicFeedValue, TrackedFeed } from "@/sdk";
import { DataTable, formatValue, PublicBadge, schemaText } from "./common";
import { type browserClient, usePublicData } from "./refresh";

const categories = ["All", "Crypto", "FX", "Stocks", "Commodities", "Weather", "Other"];
type Preview = { feed: TrackedFeed; latest?: PublicFeedValue };

export async function loadFeeds(api: ReturnType<typeof browserClient>): Promise<Preview[]> {
  const feeds = await api.getFeeds();
  return Promise.all(feeds.map(async feed => {
    const latest = await api.getFeedLatest(feed.policyHash);
    return { feed, latest };
  }));
}

function Value({ feed, latest }: Preview) {
  return <div class="space-y-1">
    <strong class="font-mono">{latest ? formatValue(feed, latest) : "—"}</strong>
    <p class="font-mono text-xs text-muted-foreground">observedAtMs · {latest?.observedAtMs ?? "—"}</p>
    <PublicBadge />
  </div>;
}

export default function Feeds({ initial, query }: { initial: Preview[]; query: string }) {
  const { data, failed } = usePublicData(initial, loadFeeds);
  const [search, setSearch] = useState(query);
  const [category, setCategory] = useState("All");
  const [grid, setGrid] = useState(false);
  const matches = data.filter(({ feed }) =>
    (category === "All" || feed.category === category) &&
    [feed.label, feed.source, feed.policyHash, feed.category].some(value => value.toLowerCase().includes(search.trim().toLowerCase())));
  return <section class="section">
    <p class="eyebrow">Feeds // Public data</p>
    <div class="actions justify-between">
      <h1>Feed collections</h1><Button asChild><a href="/playground?url=https%3A%2F%2Foracle.example%2Fprice%3Fasset%3DBTC">Use custom API</a></Button>
    </div>
    <div class="actions">
      <Input type="search" aria-label="Search feeds" placeholder="Search feeds, sources or hashes" class="min-w-48 flex-1"
        value={search} onInput={event => setSearch(event.currentTarget.value)} />
      {["List", "Grid"].map(view => <Button key={view} type="button" aria-pressed={grid === (view === "Grid")}
        variant={grid === (view === "Grid") ? "default" : "outline"} onClick={() => setGrid(view === "Grid")}>{view}</Button>)}
    </div>
    {failed && <p role="alert">The gateway did not refresh the public values. Retrying in 10 seconds.</p>}
    <Tabs value={category} onValueChange={setCategory}>
      <div class="overflow-x-auto"><TabsList variant="line" aria-label="Category">
        {categories.map(name => <TabsTrigger key={name} value={name}>{name}</TabsTrigger>)}
      </TabsList></div>
      <TabsContent value={category} class="pt-4">
        {!matches.length ? <p>No feeds match this search.</p> : grid ?
          <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {matches.map(item => <CardLink key={item.feed.policyHash} href={"/feeds/" + item.feed.policyHash}>
              <CardContent class="space-y-3">
                <div class="actions justify-between"><strong>{item.feed.label}</strong><Badge variant="secondary">{item.feed.category}</Badge></div>
                <p class="muted">{item.feed.source}</p>
                <code class="block truncate font-mono text-xs text-muted-foreground" title={item.feed.policyHash}>{item.feed.policyHash}</code>
                <code class="text-xs">{schemaText(item.feed.schema)}</code>
                <Value {...item} />
              </CardContent>
            </CardLink>)}
          </div> :
          <DataTable headings={["Feed", "Policy hash", "Source", "Output schema", "Latest value"]}>
            {matches.map(item => {
              const { feed } = item;
              return <TableRow key={feed.policyHash}>
                <TableCell><a class="link mb-1 block" href={"/feeds/" + feed.policyHash}>{feed.label} →</a>
                  <Badge variant="secondary">{feed.category}</Badge></TableCell>
                <TableCell><code class="block max-w-40 truncate font-mono text-xs text-muted-foreground" title={feed.policyHash}>{feed.policyHash}</code></TableCell>
                <TableCell>{feed.source}</TableCell><TableCell><code class="text-xs">{schemaText(feed.schema)}</code></TableCell>
                <TableCell><Value {...item} /></TableCell>
              </TableRow>;
            })}
          </DataTable>}
      </TabsContent>
    </Tabs>
  </section>;
}

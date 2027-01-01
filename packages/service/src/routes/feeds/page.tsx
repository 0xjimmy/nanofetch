import { batch, useSignal, useSignalEffect } from "@preact/signals";
import { useRef } from "preact/hooks";
import { LayoutGrid, List, Plus } from "@/lib/icons";
import { FeedGlyph } from "@/components/feed-glyph";
import { FeedPicker } from "@/components/feed-picker";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { AreaGradient } from "@/components/ui/charts/gradient";
import { InspectableSparkline } from "@/components/ui/charts/sparklines";
import { Empty, EmptyTitle } from "@/components/ui/empty";
import { TableCell, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { DataTable, usePublicData } from "@/layout";
import { feedTitle, feedType, feedUnit, formatValue, matchesFeed, sourceName } from "../../feed-meta";
import { feedNumber, loadFeeds, type Preview } from "./data";
import { areaHeights } from "./series";
import { ObservedTime, UseFeed } from "./shared";

const categories = ["All", "Crypto", "FX", "Stocks", "Commodities", "Weather", "Other"];
type FeedsProps = { initial: Preview[]; query: string; initialGrid?: boolean; initialCategory?: string };

function CollectionItem({ item, grid }: { item: Preview; grid: boolean }) {
  const { feed, trend, latest } = item;
  const plot = useRef<HTMLDivElement>(null);
  const index = useSignal(Math.max(0, trend.length - 1));
  const hovered = useSignal(false);
  const focused = useSignal(false);
  const inspecting = hovered.value || focused.value;
  const sample = inspecting ? trend[Math.min(index.value, trend.length - 1)] : undefined;
  const unit = feedUnit(feed.label);
  const type = feedType(feed.label);
  const source = <Badge variant="secondary">{sourceName(feed)}</Badge>;
  function price(value: number | null) {
    return value === null ? "Missing" : formatValue(feed.label, value);
  }
  const name = <a class="inline-flex min-w-0 items-center gap-3" href={"/feeds/" + feed.policyHash}>
    <FeedGlyph feed={feed} /><span class="link">{feedTitle(feed.label)}</span>
  </a>;
  const reading = <div class="space-y-1 font-mono tabular-nums">
    <strong key={latest?.observedAtMs} class={"feed-value block " + (grid ? "break-all text-lg" : "text-sm")}>
      {sample ? price(sample.value) : latest ? price(feedNumber(latest, feed)) : "—"}
    </strong>
    <div class="text-muted-foreground">
      {!sample && item.stale && <span>Stale · </span>}
      {sample ? <ObservedTime ms={sample.time} /> : latest && <ObservedTime ms={latest.observedAtMs} />}
    </div>
  </div>;
  const chart = !trend.length ? <span class="muted">No observations</span> :
    <div class="feed-trend min-w-28" ref={plot} data-inspecting={inspecting || undefined}
      onFocusIn={() => {
        if (!hovered.value) index.value = trend.length - 1;
        focused.value = true;
      }} onFocusOut={() => { focused.value = false; }}
      onPointerEnter={() => { hovered.value = true; }} onPointerLeave={() => { hovered.value = false; }}>
      <InspectableSparkline variant="area" curve="smooth" values={areaHeights(trend)} index={index}
        aria-label={feed.label + " recent observations, oldest to newest"} format={(_, i) => {
          const point = trend[i]!;
          return price(point.value) + " · " + new Date(point.time).toISOString();
        }} />
    </div>;

  if (grid) return <Card class="min-w-0">
    <CardContent class="space-y-4">
      {name}
      <div class="actions">{source}{type && <Badge variant="secondary">{type}</Badge>}{unit && <Badge variant="secondary">{unit}</Badge>}</div>
      {reading}
      {chart}
      <UseFeed feed={feed} />
    </CardContent>
  </Card>;

  // The stretched row link receives mouse events over the chart. Keep its native
  // click behavior and map the pointer to the sparkline's 2–98% plot bounds.
  return <TableRow class="feed-row" onPointerLeave={() => { hovered.value = false; }} onPointerMove={event => {
    if (!plot.current || event.pointerType !== "mouse") return;
    const box = plot.current.getBoundingClientRect();
    const x = (event.clientX - box.left) / box.width;
    const inside = x >= 0 && x <= 1 && event.clientY >= box.top && event.clientY <= box.bottom;
    batch(() => {
      hovered.value = inside;
      if (inside) index.value = Math.round(Math.min(1, Math.max(0, (x - .02) / .96)) * (trend.length - 1));
    });
  }}>
    <TableCell>{name}</TableCell>
    <TableCell>{source}</TableCell>
    <TableCell>{reading}</TableCell>
    <TableCell>{chart}</TableCell>
    <TableCell><UseFeed feed={feed} /></TableCell>
  </TableRow>;
}

function Collection({ items, grid }: { items: Preview[]; grid: boolean }) {
  const entries = items.map(item => <CollectionItem key={item.feed.policyHash} item={item} grid={grid} />);
  return grid ? <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{entries}</div>
    : <DataTable headings={["Feed", "Source", "Value", "Recent trend", ""]}>{entries}</DataTable>;
}

export default function Feeds({ initial, query, initialGrid = false, initialCategory = "All" }: FeedsProps) {
  const { data, failed } = usePublicData(initial, loadFeeds);
  const search = useSignal(query);
  const category = useSignal(categories.includes(initialCategory) ? initialCategory : "All");
  const grid = useSignal(initialGrid);

  useSignalEffect(() => {
    const url = new URL(location.href);
    const term = search.value;
    if (term && !term.includes("://")) url.searchParams.set("q", term);
    else url.searchParams.delete("q");
    if (category.value !== "All") url.searchParams.set("category", category.value);
    else url.searchParams.delete("category");
    if (grid.value) url.searchParams.set("view", "grid");
    else url.searchParams.delete("view");
    history.replaceState(history.state, "", url);
  });

  const matches = data.value.filter(({ feed }) => matchesFeed(feed, search.value, category.value));
  return <section class="section" id="collections">
    <svg aria-hidden="true" class="absolute size-0">
      <AreaGradient id="feed-trend-fill" color="currentColor" />
    </svg>
    <header class="actions justify-between">
      <h1>Curated Feeds</h1>
      <div class="actions ml-auto justify-end">
        <ToggleGroup aria-label="Feed layout" variant="outline" value={grid.value ? "grid" : "list"}
          onValueChange={view => { if (view === "list" || view === "grid") grid.value = view === "grid"; }}>
          <ToggleGroupItem value="list"><List aria-hidden="true" />List</ToggleGroupItem>
          <ToggleGroupItem value="grid"><LayoutGrid aria-hidden="true" />Grid</ToggleGroupItem>
        </ToggleGroup>
        <Button asChild><a href="/playground?custom=1"><Plus aria-hidden="true" />Custom feed</a></Button>
      </div>
    </header>
    <div id="filters" class="space-y-4">
      <FeedPicker feeds={data.value.map(item => item.feed)} query={search} category={category.value} />
      <div class="overflow-x-auto p-1">
        <ToggleGroup aria-label="Category" value={category.value} spacing={1}
          onValueChange={value => { if (typeof value === "string" && value) category.value = value; }}>
          {categories.map(name => <ToggleGroupItem key={name} value={name}>{name}</ToggleGroupItem>)}
        </ToggleGroup>
      </div>
    </div>
    <section id="results" class="min-w-0 space-y-4 [&_tr>:nth-child(3)]:table-cell!">
      <h2 class="eyebrow" aria-live="polite">{matches.length} {matches.length === 1 ? "feed" : "feeds"}</h2>
      {failed.value && <Alert variant="destructive"><AlertDescription>Could not refresh values. Retrying in 10 seconds.</AlertDescription></Alert>}
      {!matches.length ? <Empty>
        <EmptyTitle>No feeds match this search.</EmptyTitle>
        <Button variant="outline" onClick={() => batch(() => { search.value = ""; category.value = "All"; })}>Clear filters</Button>
      </Empty> : <Collection items={matches} grid={grid.value} />}
    </section>
  </section>;
}

import { useSignal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { LayoutGrid, List, Plus } from "@/lib/icons";
import { feedUnit, matchesFeed } from "@/lib/feeds";
import { FeedGlyph } from "@/components/feed-glyph";
import { FeedPicker } from "@/components/feed-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { AreaGradient } from "@/components/ui/charts/gradient";
import { InspectableSparkline } from "@/components/ui/charts/sparklines";
import { Empty, EmptyTitle } from "@/components/ui/empty";
import { TableCell, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { TrackedFeed } from "@nanofetch/sdk";
import { DataTable, formatDecodedValue, formatValue, PublicBadge, usePublicData } from "@/layout";
import { loadFeeds, type Preview } from "./data";
import { areaHeights } from "./series";
import { ObservedTime, UseFeed } from "./shared";

const categories = ["All", "Crypto", "FX", "Stocks", "Commodities", "Weather", "Other"];
type FeedsProps = { initial: Preview[]; query: string; initialGrid?: boolean; initialCategory?: string };

function CollectionItem({ item, grid }: { item: Preview; grid: boolean }) {
  const { feed, trend, latest } = item;
  const plot = useRef<HTMLDivElement>(null);
  const index = useSignal(trend.length - 1);
  const [inspecting, setInspecting] = useState(false);
  const sample = inspecting ? trend[index.value] : undefined;
  const unit = feedUnit(feed);
  function price(value: number | null) {
    return value === null ? "Missing" : formatDecodedValue(feed, "$" + value.toFixed(8));
  }
  const name = <a class="inline-flex min-w-0 items-center gap-3" href={"/feeds/" + feed.policyHash}>
    <FeedGlyph feed={feed} /><span class="link">{feed.label}</span>
  </a>;
  const reading = <div class="space-y-1 font-mono tabular-nums">
    <strong class={grid ? "block break-all text-lg" : "block text-sm"}>
      {sample ? price(sample.value) : latest ? formatValue(feed, latest) : "No value"}
    </strong>
    <div class="text-muted-foreground">
      {sample ? <ObservedTime ms={sample.time} /> : latest && <ObservedTime ms={latest.observedAtMs} />}
    </div>
  </div>;
  const chart = !trend.length ? <span class="muted">No observations</span> :
    <div class="feed-trend min-w-28" ref={plot} data-inspecting={inspecting || undefined}
      onFocusIn={() => setInspecting(true)} onFocusOut={() => setInspecting(false)}
      onPointerEnter={() => setInspecting(true)} onPointerLeave={() => setInspecting(false)}>
      <InspectableSparkline variant="area" values={areaHeights(trend)} index={index}
        aria-label={feed.label + " recent observations, oldest to newest"} format={(_, i) => {
          const point = trend[i]!;
          return price(point.value) + " · " + new Date(point.time).toISOString();
        }} />
    </div>;

  if (grid) return <Card class="min-w-0">
    <CardContent class="space-y-4">
      <div class="actions justify-between">{name}<Badge variant="secondary">{unit}</Badge></div>
      <p class="muted break-words">{feed.category} · {feed.source}</p>
      {reading}
      {chart}
      <UseFeed feed={feed} />
    </CardContent>
  </Card>;

  // The stretched row link receives mouse events over the chart. Keep its native
  // click behavior and map the pointer to the sparkline's 2–98% plot bounds.
  return <TableRow class="feed-row" onPointerLeave={() => setInspecting(false)} onPointerMove={event => {
    if (!plot.current || event.pointerType !== "mouse") return;
    const box = plot.current.getBoundingClientRect();
    const x = (event.clientX - box.left) / box.width;
    const inside = x >= 0 && x <= 1 && event.clientY >= box.top && event.clientY <= box.bottom;
    setInspecting(inside);
    if (inside) index.value = Math.round(Math.min(1, Math.max(0, (x - .02) / .96)) * (trend.length - 1));
  }}>
    <TableCell>{name}</TableCell>
    <TableCell><Badge variant="secondary">{feed.category}</Badge></TableCell>
    <TableCell>{feed.source}</TableCell>
    <TableCell>{reading}</TableCell>
    <TableCell>{unit}</TableCell>
    <TableCell>{chart}</TableCell>
    <TableCell><UseFeed feed={feed} /></TableCell>
  </TableRow>;
}

function Collection({ items, grid }: { items: Preview[]; grid: boolean }) {
  const entries = items.map(item => <CollectionItem key={item.feed.policyHash} item={item} grid={grid} />);
  return grid ? <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{entries}</div>
    : <DataTable headings={["Feed", "Category", "Source", "Value", "Unit", "Recent trend", ""]}>{entries}</DataTable>;
}

export default function Feeds({ initial, query, initialGrid = false, initialCategory = "All" }: FeedsProps) {
  const { data, failed } = usePublicData(initial, loadFeeds);
  const [search, setSearch] = useState(query);
  const [category, setCategory] = useState(categories.includes(initialCategory) ? initialCategory : "All");
  const [grid, setGrid] = useState(initialGrid);
  useEffect(() => {
    const url = new URL(location.href);
    if (search && !search.includes("://")) url.searchParams.set("q", search);
    else url.searchParams.delete("q");
    if (category !== "All") url.searchParams.set("category", category);
    else url.searchParams.delete("category");
    if (grid) url.searchParams.set("view", "grid");
    else url.searchParams.delete("view");
    history.replaceState(history.state, "", url);
  }, [search, category, grid]);

  const matches = data.filter(({ feed }) => matchesFeed(feed, search, category));
  return <section class="section" id="collections">
    <svg aria-hidden="true" class="absolute size-0">
      <AreaGradient id="feed-trend-fill" color="currentColor" />
    </svg>
    <header class="actions justify-between">
      <div class="space-y-3">
        <p class="eyebrow">01 // Public feeds</p>
        <h1>Feed collections</h1>
        <p class="muted">Choose a feed or enter a public HTTPS URL to create your own.</p>
      </div>
      <div class="actions">
        <ToggleGroup aria-label="Feed layout" variant="outline" value={grid ? "grid" : "list"}
          onValueChange={view => { if (view === "list" || view === "grid") setGrid(view === "grid"); }}>
          <ToggleGroupItem value="list"><List aria-hidden="true" />List</ToggleGroupItem>
          <ToggleGroupItem value="grid"><LayoutGrid aria-hidden="true" />Grid</ToggleGroupItem>
        </ToggleGroup>
        <Button asChild><a href="/playground?custom=1"><Plus aria-hidden="true" />Create your own feed</a></Button>
      </div>
    </header>
    <div id="filters" class="space-y-4">
      <FeedPicker feeds={data.map(item => item.feed)} query={search} onQueryChange={setSearch}
        category={category} />
      <div class="overflow-x-auto p-1">
        <ToggleGroup aria-label="Category" value={category} spacing={1}
          onValueChange={value => { if (typeof value === "string" && value) setCategory(value); }}>
          {categories.map(name => <ToggleGroupItem key={name} value={name}>
            {name === "Other" ? "Other public data" : name}
          </ToggleGroupItem>)}
        </ToggleGroup>
      </div>
    </div>
    <section id="results" class="min-w-0 space-y-4">
      <div class="actions justify-between">
        <h2 class="eyebrow" aria-live="polite">02 // {matches.length} {matches.length === 1 ? "feed" : "feeds"}</h2>
        <PublicBadge />
      </div>
      {failed && <p role="alert">The gateway did not refresh the public values. Retrying in 10 seconds.</p>}
      {!matches.length ? <Empty>
        <EmptyTitle>No feeds match this search.</EmptyTitle>
        <Button variant="outline" onClick={() => { setSearch(""); setCategory("All"); }}>Clear filters</Button>
      </Empty> : <Collection items={matches} grid={grid} />}
    </section>
  </section>;
}

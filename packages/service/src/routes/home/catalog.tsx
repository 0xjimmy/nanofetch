import { FeedGlyph } from "@/components/feed-glyph";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AreaGradient } from "@/components/ui/charts/gradient";
import { Sparkline } from "@/components/ui/sparkline";
import { TableCell, TableRow } from "@/components/ui/table";
import { DataTable, usePublicData } from "@/layout";
import { featuredFeeds, feedTitle, formatValue, reading, sourceName } from "../../feed-meta";
import { areaHeights } from "../feeds/series";
import { UseFeed } from "../feeds/shared";
import { loadFeeds } from "../feeds/data";
import type { TrackedFeed } from "@nanofetch/sdk";

export default function Catalog({ feeds }: { feeds: TrackedFeed[] }) {
  const { data, failed } = usePublicData([], loadFeeds);
  const items = data.value;
  const latest = new Map(items.map(item => [item.feed.policyHash, item]));
  return <section id="catalog" class="ruled landing-band space-y-6">
    <svg aria-hidden="true" class="absolute size-0">
      <AreaGradient id="feed-trend-fill" color="currentColor" />
    </svg>
    <div class="flex flex-wrap items-end justify-between gap-6">
      <h2 class="section-title">Curated feeds</h2>
      <Button asChild variant="outline" class="bg-muted">
        <a href="/feeds">All feeds →</a>
      </Button>
    </div>
    {failed.value && <p role="status" class="muted">Feed updates are unavailable. Retrying in 10 seconds.</p>}
    <div class="catalog-table [&_tr>:nth-child(3)]:table-cell!">
      <DataTable headings={["Feed", "Source", "Value", "Recent trend", ""]}>
        {(items.length ? featuredFeeds(items.map(item => item.feed)) : feeds).map(feed => {
          const item = latest.get(feed.policyHash);
          const row = item?.latest;
          const trend = item?.trend ?? [];
          return <TableRow key={feed.policyHash} class="feed-row">
            <TableCell><a class="inline-flex items-center gap-2 font-semibold hover:underline" href={"/feeds/" + feed.policyHash}>
              <FeedGlyph feed={feed} />{feedTitle(feed.label)}
            </a></TableCell>
            <TableCell><Badge variant="secondary">{sourceName(feed)}</Badge></TableCell>
            <TableCell class="font-semibold text-foreground">{row ? <span class="feed-value inline-block" key={row.observedAtMs}>
              {item?.stale && "Stale · "}{formatValue(feed.label, reading(row.payload, feed).value)}
            </span> : failed.value ? "Unavailable" : item ? "No observations" : "—"}</TableCell>
            <TableCell>{trend.length ? <div class="feed-trend min-w-28">
              <Sparkline variant="area" curve="smooth" values={areaHeights(trend)}
                aria-label={feed.label + " recent observations, oldest to newest"} class="block h-9 w-full" />
            </div> : <span class="muted">{item ? "No observations" : "—"}</span>}</TableCell>
            <TableCell><UseFeed feed={feed} /></TableCell>
          </TableRow>;
        })}
      </DataTable>
    </div>
  </section>;
}

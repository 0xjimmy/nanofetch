import { useSignal } from "@preact/signals";
import { useMemo } from "preact/hooks";
import type { TrackedFeed } from "@nanofetch/sdk";
import { LayerPlot, type PlotLayer } from "@/components/ui/charts/markets";
import { ChartSurface } from "@/components/ui/charts/options";
import { Empty, EmptyTitle } from "@/components/ui/empty";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Panel } from "@/layout";
import { feedUnit } from "../../feed-meta";
import { feedSamples, ranges, type FeedHistory } from "./data";
import { bucketCloses, priceCandles } from "./series";

type HistoryProps = {
  feed: TrackedFeed;
  history: FeedHistory;
  initialCandles: boolean;
  pending: FeedHistory["range"] | null;
  onRange: (range: FeedHistory["range"]) => void;
};

const axis = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 4 });
const reading = new Intl.NumberFormat("en", { maximumFractionDigits: 8 });

export default function History({ feed, history, initialCandles, pending, onRange }: HistoryProps) {
  const financial = ["Crypto", "FX", "Stocks", "Commodities"].includes(feed.category);
  const candles = useSignal(initialCandles && financial);
  // Show individual readings if all the recent values fit in one line-chart bucket.
  const series = history.series?.length && (candles.value || history.series.length > 1 || !history.items.length)
    ? history.series : null;
  const samples = useMemo(() => series
    ? bucketCloses(series, Math.max(history.bucket, feed.intervalSeconds * 1000))
    : feedSamples(history.items, feed.intervalSeconds, feed), [history, series, feed]);
  const id = feedUnit(feed.label) || feed.label;
  const candleMinutes = series ? history.bucket / 60_000 : Math.ceil(feed.intervalSeconds * 5 / 60);
  const layer: PlotLayer = candles.value
    ? { id, format: reading.format, mark: "candles", data: series ?? priceCandles(samples, candleMinutes) }
    : { id, format: reading.format, mark: "area", data: samples.map(({ time, value }) => [time, value]) };

  return <Panel title="History">
    <div class="actions justify-between">
      <ToggleGroup aria-label="Time range" variant="outline" size="sm" spacing={1}
        value={pending ?? history.range}
        onValueChange={value => {
          const range = ranges.find(item => item.label === value);
          if (range) onRange(range.label);
        }}>
        {ranges.map(({ label }) => <ToggleGroupItem key={label} value={label}>{label}</ToggleGroupItem>)}
      </ToggleGroup>
      {financial && <ToggleGroup aria-label="Chart type" variant="outline" size="sm"
        value={candles.value ? "candlestick" : "line"} onValueChange={value => {
          if (value === "line" || value === "candlestick") candles.value = value === "candlestick";
        }}>
        <ToggleGroupItem value="line">Line</ToggleGroupItem>
        <ToggleGroupItem value="candlestick">Candle</ToggleGroupItem>
      </ToggleGroup>}
    </div>
    {samples.length ? <div aria-busy={!!pending} inert={!!pending}
      class={"min-h-84 min-w-0 [overflow-anchor:none] motion-safe:transition-opacity motion-safe:duration-150 " +
        "[&_[data-chart-reading]]:min-h-14 [&_[data-chart-reading]]:content-end " +
        "motion-safe:[&_[data-pane]]:transition-transform motion-safe:[&_[data-pane]]:duration-200 " +
        "motion-safe:starting:[&_[data-pane]]:scale-y-95 " + (pending ? "opacity-60" : "opacity-100")}>
      <ChartSurface key={history.range + layer.mark}>
        <LayerPlot live aria-label={feed.label + (candles.value ? " public candles, UTC" : " public observations, UTC")}
          panes={[{ id, layers: [layer], height: 240, format: axis.format }]}
          formatX={time => new Date(time).toISOString().slice(5, 19).replace("T", " ")} />
      </ChartSurface>
    </div> : <Empty><EmptyTitle>No observations in this range.</EmptyTitle></Empty>}
    <p class="muted" role="status">
      {pending ? "Loading " + pending + "…" : samples.length ? <>
        {series
          ? series.length + " × " + candleMinutes + "m " + (candles.value ? "candles" : "closes")
          : <>
            {history.nextCursor ? "Latest " : ""}{history.items.length} {history.items.length === 1 ? "observation" : "observations"}
            {candles.value && " · " + candleMinutes + "m candles"}
          </>}
        {" · UTC"}
        {samples.some(sample => sample.value === null) && " · Gaps present"}
      </> : null}
    </p>
  </Panel>;
}

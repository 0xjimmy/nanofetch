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
import { adaptiveCandleWidthMs, bucketCloses, chainCandles, formatInterval, hasGaps, priceCandles, rebinCandles } from "./series";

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
  const exactItems = !history.nextCursor && history.items.length > 0;
  const series = history.series?.length ? history.series : null;
  const samples = useMemo(() => (exactItems || !series
    ? feedSamples(history.items, feed.intervalSeconds, feed)
    : bucketCloses(series)), [history, exactItems, series, feed]);

  const bucketMs = useMemo(() => {
    const times = exactItems || !series
      ? samples.map(({ time }) => time)
      : series.map(([time]) => time);
    return adaptiveCandleWidthMs(times, history.bucket, feed.intervalSeconds, exactItems || !series ? 60_000 : history.bucket);
  }, [exactItems, series, samples, history.bucket, feed.intervalSeconds]);

  const candleData = useMemo(() => {
    const raw = exactItems || !series
      ? priceCandles(samples, bucketMs)
      : rebinCandles(series, bucketMs);
    return chainCandles(raw);
  }, [exactItems, series, samples, bucketMs]);

  const id = feedUnit(feed.label) || feed.label;
  const layers: PlotLayer[] = candles.value
    ? [
      {
        id: "Trend",
        color: "var(--muted-foreground)",
        format: reading.format,
        mark: "line",
        curve: "smooth",
        data: candleData.map(([time, , , , close]) => [time, close]),
      },
      {
        id,
        color: "var(--chart-up)",
        downColor: "var(--chart-down)",
        format: reading.format,
        mark: "candles",
        data: candleData,
      },
    ]
    : [{
      id,
      format: reading.format,
      mark: "area",
      curve: "smooth",
      markers: true,
      data: samples.map(({ time, value }) => [time, value]),
    }];

  const points = candles.value ? candleData.length : samples.length;
  const gaps = hasGaps(
    candles.value ? candleData.map(([time]) => time) : samples.map(({ time }) => time),
    bucketMs,
  );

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
    {points ? <div aria-busy={!!pending} inert={!!pending}
      class={"min-h-84 min-w-0 [overflow-anchor:none] motion-safe:transition-opacity motion-safe:duration-150 " +
        "[&_[data-chart-reading]]:min-h-14 [&_[data-chart-reading]]:content-end " +
        "motion-safe:[&_[data-pane]]:transition-transform motion-safe:[&_[data-pane]]:duration-200 " +
        "motion-safe:starting:[&_[data-pane]]:scale-y-95 " + (pending ? "opacity-60" : "opacity-100")}>
      <ChartSurface key={history.range + (candles.value ? "candles" : "area")}>
        <LayerPlot live aria-label={feed.label + (candles.value ? " public candles, UTC" : " public observations, UTC")}
          panes={[{ id, layers, height: 240, format: axis.format }]}
          formatX={time => new Date(time).toISOString().slice(5, 19).replace("T", " ")} />
      </ChartSurface>
    </div> : <Empty><EmptyTitle>No observations in this range.</EmptyTitle></Empty>}
    <p class="muted" role="status">
      {pending ? "Loading " + pending + "…" : points ? <>
        {candles.value
          ? candleData.length + " × " + formatInterval(bucketMs) + " candles"
          : exactItems || !series
            ? <>
              {history.nextCursor ? "Latest " : ""}{history.items.length} {history.items.length === 1 ? "observation" : "observations"}
            </>
            : series.length + " × " + formatInterval(history.bucket) + " closes"}
        {" · UTC"}
        {gaps && " · Sparse intervals"}
      </> : null}
    </p>
  </Panel>;
}

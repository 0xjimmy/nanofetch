import { useMemo, useState } from "preact/hooks";
import type { TrackedFeed } from "@nanofetch/sdk";
import { Button } from "@/components/ui/button";
import { LayerPlot, type PlotLayer } from "@/components/ui/charts/markets";
import { ChartSurface } from "@/components/ui/charts/options";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { feedUnit } from "@/lib/feeds";
import { Panel } from "@/layout";
import { feedSamples, ranges, type FeedHistory } from "./data";
import { priceCandles } from "./series";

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
  const [candles, setCandles] = useState(initialCandles && financial);
  const samples = useMemo(() => feedSamples(history.items, feed.intervalSeconds), [history.items, feed.intervalSeconds]);
  const unit = feedUnit(feed);
  const id = unit === "—" ? feed.label : unit;
  const candleMinutes = Math.ceil(feed.intervalSeconds * 5 / 60);
  const layer: PlotLayer = candles
    ? { id, format: reading.format, mark: "candles", data: priceCandles(samples, candleMinutes) }
    : { id, format: reading.format, mark: "area", data: samples.map(({ time, value }) => [time, value]) };

  return <Panel title="Public observation history">
    <div class="actions justify-between">
      <div role="group" aria-label="Time range" class="flex gap-1">
        {ranges.map(({ label }) => <Button key={label} type="button" size="sm"
          aria-pressed={label === (pending ?? history.range)} onClick={() => onRange(label)}
          variant={label === (pending ?? history.range) ? "default" : "outline"}>{label}</Button>)}
      </div>
      {financial && <ToggleGroup aria-label="Chart type" variant="outline" size="sm"
        value={candles ? "candlestick" : "line"} onValueChange={value => {
          if (value === "line" || value === "candlestick") setCandles(value === "candlestick");
        }}>
        <ToggleGroupItem value="line">Line</ToggleGroupItem>
        <ToggleGroupItem value="candlestick">Candlestick</ToggleGroupItem>
      </ToggleGroup>}
    </div>
    <ChartSurface key={history.range + layer.mark}>
      <LayerPlot aria-label={feed.label + (candles ? " candlesticks, UTC" : " public observations, UTC")}
        panes={[{ id, layers: [layer], height: 240, format: axis.format }]}
        formatX={time => new Date(time).toISOString().slice(5, 19).replace("T", " ")} />
    </ChartSurface>
    <p class="muted" role="status">
      {pending ? "Loading " + pending + "…" : <>
        {history.nextCursor ? "Showing only the latest " : ""}{history.items.length} {history.items.length === 1 ? "observation" : "observations"} · UTC
        {candles && " · " + candleMinutes + "-minute candles"}
        {samples.some(sample => sample.value === null) && " · Some observations are missing."}
      </>}
    </p>
  </Panel>;
}

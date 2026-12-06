import { GlassButton } from "@/components/liquid-glass/glass-button";
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
  GlassDialogTrigger,
} from "@/components/liquid-glass/glass-dialog";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useEffect, useState } from "react";
import type { PolicyCatalogEntry } from "../../../src/types.ts";
import {
  marketLabel,
  normalizeMarketType,
  normalizeSymbolInput,
  presetSymbolsFor,
  priceTypesFor,
  resolveLighterMarketId,
  resolveMarketSelection,
  venuesForMarket,
} from "../lib/markets.ts";
import type { ResolvedMarketSelection, SupportedVenue, UnifiedMarket } from "../lib/markets.ts";
import { SlidersIcon } from "./Icons.tsx";
import { Badge } from "./Shared.tsx";
import { Button } from "./ui/button.tsx";
import { Label } from "./ui/label.tsx";

export function MarketPicker({ catalog, selected, disabled, onSelect }: {
  catalog: PolicyCatalogEntry[];
  selected: ResolvedMarketSelection | undefined;
  disabled?: boolean;
  onSelect: (selection: ResolvedMarketSelection) => void;
}) {
  const [open, setOpen] = useState(false);
  const [market, setMarket] = useState<UnifiedMarket>("perp");
  const [symbol, setSymbol] = useState("BTC");
  const [search, setSearch] = useState("");
  const [venue, setVenue] = useState<SupportedVenue>("hyperliquid");
  const [priceType, setPriceType] = useState("mark");
  const [preview, setPreview] = useState<ResolvedMarketSelection>();
  const [previewError, setPreviewError] = useState<string>();

  function changeOpen(next: boolean) {
    if (next && selected) {
      const m = normalizeMarketType(selected.market) === "spot" ? "spot" : "perp";
      const v = (selected.venue.toLowerCase() as SupportedVenue) || (m === "spot" ? "binance" : "hyperliquid");
      setMarket(m);
      setSymbol(selected.pair.toUpperCase());
      setSearch("");
      setVenue(v);
      setPriceType(selected.priceType.toLowerCase());
    }
    setOpen(next);
  }

  const presets = presetSymbolsFor(market);
  const query = normalizeSymbolInput(search);
  const filteredPresets = query
    ? presets.filter((item) => item.includes(query))
    : presets;
  const activeSymbol = query || symbol;

  const availableVenues = venuesForMarket(market, activeSymbol);
  const effectiveVenue: SupportedVenue = availableVenues.includes(venue)
    ? venue
    : (availableVenues[0] ?? (market === "spot" ? "binance" : "hyperliquid"));

  const availablePrices = priceTypesFor(market, effectiveVenue);
  const effectivePriceType = availablePrices.includes(priceType)
    ? priceType
    : (availablePrices[0] ?? "last");

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void resolveMarketSelection(catalog, {
      market,
      symbol: activeSymbol,
      venue: effectiveVenue,
      priceType: effectivePriceType,
    }).then(
      (res) => {
        if (!cancelled) {
          setPreview(res);
          setPreviewError(undefined);
        }
      },
      (err: unknown) => {
        if (!cancelled) {
          setPreview(undefined);
          setPreviewError(err instanceof Error ? err.message : "Unable to build market policy.");
        }
      },
    );
    return () => { cancelled = true; };
  }, [open, catalog, market, activeSymbol, effectiveVenue, effectivePriceType]);

  function handleMarketChange(next: string) {
    const m: UnifiedMarket = next === "spot" ? "spot" : "perp";
    setMarket(m);
    const nextVenues = venuesForMarket(m, activeSymbol);
    const nextVenue = nextVenues[0] ?? "binance";
    setVenue(nextVenue);
    const nextPrices = priceTypesFor(m, nextVenue);
    setPriceType(nextPrices[0] ?? "last");
  }

  return (
    <GlassDialog open={open} onOpenChange={changeOpen}>
      <GlassDialogTrigger asChild>
        <GlassButton
          type="button"
          size="md"
          material="clear"
          icon={<SlidersIcon />}
          disabled={disabled}
        >
          {selected ? "Change market" : "Select market"}
        </GlassButton>
      </GlassDialogTrigger>
      <GlassDialogContent className="w-[min(38rem,calc(100%-2rem))]">
        <div className="grid gap-1">
          <GlassDialogTitle>Select a market</GlassDialogTitle>
          <GlassDialogDescription>
            Pick a preset or search any Perpetuals or Spot symbol across supported exchanges.
          </GlassDialogDescription>
        </div>

        <div className="grid gap-4">
          <div className="grid gap-2">
            <Label>Market type</Label>
            <GlassTabs
              aria-label="Market type"
              size="md"
              className="w-fit"
              value={market}
              onValueChange={handleMarketChange}
              options={[
                { value: "perp", label: "Perpetuals" },
                { value: "spot", label: "Spot" },
              ]}
            />
          </div>

          <div className="grid gap-2.5">
            <Label htmlFor="market-symbol-search">Symbol or pair (preset or arbitrary)</Label>
            <GlassInput
              id="market-symbol-search"
              size="md"
              placeholder={market === "perp"
                ? "Search or type any symbol (e.g. ETH, SOL, HYPE, PEPE, or Lighter ID 110)"
                : "Search or type any spot symbol (e.g. BTC, ETH, SOL, PEPE, ETHUSDC)"}
              clearLabel="Clear symbol"
              value={search}
              onValueChange={(next) => {
                setSearch(next);
                const clean = normalizeSymbolInput(next);
                if (clean) setSymbol(clean);
              }}
              autoComplete="off"
              className="w-full"
            />
            <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto py-0.5">
              {filteredPresets.map((preset) => {
                const isSelected = activeSymbol === preset;
                return (
                  <Button
                    key={preset}
                    type="button"
                    size="sm"
                    variant={isSelected ? "default" : "outline"}
                    className="h-7 rounded-full px-3 font-mono text-xs"
                    onClick={() => {
                      setSymbol(preset);
                      setSearch("");
                    }}
                  >
                    {preset}
                  </Button>
                );
              })}
              {query && !presets.includes(query as never) && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 rounded-full px-3 font-mono text-xs"
                  onClick={() => setSymbol(query)}
                >
                  Use custom: {query}
                </Button>
              )}
            </div>
            {market === "perp" && effectiveVenue === "lighter" && !resolveLighterMarketId(activeSymbol) && (
              <p className="text-xs text-muted-foreground">
                For unlisted Lighter markets, enter a numeric market ID (e.g. <code>110</code> for NVDA).
              </p>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <GlassSelect
              label="Exchange"
              placeholder="Select exchange"
              className="w-full"
              tempo="quick"
              value={effectiveVenue}
              disabled={!availableVenues.length}
              options={availableVenues.map((option) => ({ value: option, label: marketLabel(option) }))}
              onValueChange={(next) => {
                if (!next) return;
                const v = next as SupportedVenue;
                setVenue(v);
                const nextPrices = priceTypesFor(market, v);
                if (!nextPrices.includes(priceType)) {
                  setPriceType(nextPrices[0] ?? "last");
                }
              }}
            />

            <GlassSelect
              label="Price type"
              placeholder="Select price"
              className="w-full"
              tempo="quick"
              value={effectivePriceType}
              disabled={!availablePrices.length}
              options={availablePrices.map((option) => ({ value: option, label: marketLabel(option) }))}
              onValueChange={(next) => { if (next) setPriceType(next); }}
            />
          </div>

          <div className="grid gap-1.5 rounded-2xl border border-current/10 bg-current/[0.04] px-4 py-3 text-sm">
            {preview ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs">{preview.name}</span>
                  <Badge tone={preview.source === "catalog" ? "good" : "neutral"}>
                    {preview.source === "catalog" ? "Catalog feed" : "Inline policy"}
                  </Badge>
                </div>
                <p className="truncate font-mono text-xs opacity-70">{preview.method} {preview.url}</p>
              </>
            ) : (
              <p className="text-xs text-destructive">{previewError ?? "Select a valid market."}</p>
            )}
          </div>
        </div>

        <GlassDialogFooter>
          <GlassDialogClose variant="quiet">Cancel</GlassDialogClose>
          <GlassDialogClose
            variant="solid"
            disabled={!preview || disabled}
            onClick={() => {
              if (!preview || disabled) return;
              onSelect(preview);
              setOpen(false);
            }}
          >
            Use market
          </GlassDialogClose>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  );
}

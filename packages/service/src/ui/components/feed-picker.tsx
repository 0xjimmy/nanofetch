import { batch, useSignal, type Signal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { Check, ChevronDown, Search } from "@/lib/icons";
import type { TrackedFeed } from "@nanofetch/sdk";
import { catalog } from "../../catalog";
import { feedTitle, feedType, matchesFeed, sourceName } from "../../feed-meta";
import {
  buildMarketPreset, findCuratedFeed, MARKET_VENUES, marketSpecForFeed, matchMarketPresets, venuesForTicker,
  type MarketPreset, type MarketSpec,
} from "../../routes/playground/presets";
import { Badge } from "./ui/badge";
import { FeedGlyph } from "./feed-glyph";
import { Button } from "./ui/button";
import { Combobox } from "./ui/combobox";
import { FieldError } from "./ui/field";
import { Kbd } from "./ui/kbd";

type PickerProps = {
  feeds: TrackedFeed[];
  query: Signal<string>;
  category?: string;
  home?: boolean;
  onChoose?: (item: TrackedFeed | URL) => void;
  onChoosePreset?: (preset: MarketPreset) => void;
};

export function FeedSearch({ feeds }: { feeds: TrackedFeed[] }) {
  const query = useSignal("");
  return <FeedPicker feeds={feeds} query={query} home />;
}

function customEndpoint(text: string) {
  if (!URL.canParse(text)) return;
  const url = new URL(text);
  if (url.protocol === "https:" && !url.username && !url.password) return url;
}

// Keep the curated feed visible when it replaces a matching preset.
const lighterSymbols = new Map(catalog.filter(entry => entry.provider === "Lighter")
  .map(({ policy, symbol }) => [new URL(policy.transport.url).searchParams.get("market_id"), symbol]));

function marketTerms(term: string) {
  const lighter = /\blighter\b/i.test(term);
  return term.toLowerCase().split(/[\s/,-]+/).filter(Boolean).map(token => {
    if (token === "bn") return "binance";
    if (token === "hl") return "hyperliquid";
    if (/^(futures?|perps?|perpetuals?)$/.test(token)) return "perp";
    if (lighter && /^\d+$/.test(token)) return lighterSymbols.get(String(Number(token))) ?? "market_id=" + token;
    return token;
  }).join(" ").trim();
}

function openChoice(item: TrackedFeed | URL) {
  if (!(item instanceof URL)) return location.assign("/feeds/" + item.policyHash);
  try {
    sessionStorage.setItem("nf:request", item.href);
    location.assign("/playground?custom=1#request");
  } catch {
    location.assign("/playground?custom=1");
  }
}

export function FeedPicker({ feeds, query, category = "All", home, onChoose, onChoosePreset }: PickerProps) {
  const input = useRef<HTMLInputElement>(null);
  const openMenu = useSignal<{ key: string; kind: "venue" | "price" } | null>(null);
  const overrides = useSignal<Record<string, MarketSpec>>({});

  const term = query.value;
  const endpoint = customEndpoint(term);
  const invalid = term.includes("://") && !endpoint;
  const presets = onChoosePreset ? matchMarketPresets(term, feeds) : [];
  const aliases = onChoosePreset && !term.includes("://") ? marketTerms(term) : "";

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key !== "/" || event.metaKey || event.altKey || event.ctrlKey ||
          event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      input.current?.focus();
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, []);

  function activeSpec(key: string, base: MarketSpec): MarketSpec {
    return overrides.value[key] ?? base;
  }

  function updateSpec(key: string, next: MarketSpec) {
    batch(() => {
      overrides.value = { ...overrides.value, [key]: next };
      openMenu.value = null;
    });
  }

  function pickItem(item: TrackedFeed | MarketPreset | URL) {
    openMenu.value = null;
    if (item instanceof URL) return (onChoose ?? openChoice)(item);
    const key = "policy" in item ? item.id : item.policyHash;
    const custom = overrides.value[key];
    if (custom && onChoosePreset) {
      const resolved = buildMarketPreset(custom);
      if (resolved) {
        const curated = findCuratedFeed(feeds, resolved);
        if (curated) (onChoose ?? openChoice)(curated);
        else onChoosePreset(resolved);
        return;
      }
    }
    if ("policy" in item) onChoosePreset?.(item);
    else (onChoose ?? openChoice)(item);
  }

  function shortVenueLabel(spec: MarketSpec) {
    return MARKET_VENUES.find(v => v.provider === spec.provider && v.market === spec.market)?.label ?? spec.provider;
  }

  return <form action="/feeds" role="search" class="space-y-3 text-left" onSubmit={event => {
    if (endpoint || invalid || !home) event.preventDefault();
    if (endpoint) (onChoose ?? openChoice)(endpoint);
  }}>
    <div class="feed-search">
      <Combobox<TrackedFeed | MarketPreset | URL> key={category} items={[...feeds, ...presets]} query={query} openOnFocus preserveQueryOnClose
        inputProps={{ ref: input, name: "q", "aria-invalid": invalid, "aria-keyshortcuts": "/" }}
        startAddon={<Button type="submit" size="icon" variant="ghost" aria-label="Search" class="size-11 text-muted-foreground">
          <Search aria-hidden="true" />
        </Button>}
        endAddon={<Kbd aria-hidden="true" class="hidden h-6 px-2 sm:inline-flex">/</Kbd>}
        placeholder={onChoosePreset ? "Search feeds, markets (e.g. eth lighter index), or HTTPS URL"
          : "Search feeds or enter a public API URL"} emptyText="No matching feeds."
        class="min-w-0" showCategories={category === "All"}
        groupBy={item => item instanceof URL ? "" : item.category}
        itemToKey={item => item instanceof URL ? item.href : "policy" in item ? item.id : item.policyHash}
        itemToString={item => item instanceof URL ? item.href : item.label}
        filter={(item, value) => !(item instanceof URL) && ("policy" in item || matchesFeed(item, aliases || value, category))}
        createItem={customEndpoint}
        onValueChange={item => { if (item) pickItem(item); }}
        renderItem={item => {
          if (item instanceof URL) return <span class="break-all">Use {item.href} in Builder →</span>;
          const isPreset = "policy" in item;
          const key = isPreset ? item.id : item.policyHash;
          const baseSpec = onChoosePreset ? (isPreset ? item : marketSpecForFeed(item)) : undefined;
          const spec = baseSpec ? activeSpec(key, baseSpec) : undefined;
          const venues = spec ? venuesForTicker(spec.symbol) : [];
          const activeVenue = spec ? venues.find(v => v.provider === spec.provider && v.market === spec.market) ?? venues[0] : undefined;
          const menu = openMenu.value?.key === key ? openMenu.value.kind : null;
          const tagCls = "inline-flex items-center gap-1 rounded-xs border border-border bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-secondary-foreground hover:border-foreground";

          const type = !isPreset ? feedType(item.label) : undefined;
          return <div class="flex w-full flex-wrap items-center gap-x-2 gap-y-1">
            {!isPreset && <FeedGlyph feed={item} />}
            <strong class="wrap-anywhere">{isPreset ? item.label : feedTitle(item.label)}</strong>
            <span class="relative ml-auto flex items-center gap-1"
              onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }}
              onClick={e => e.stopPropagation()}
              onKeyDown={e => e.stopPropagation()}>
              {spec && activeVenue ? <>
                <span class="relative">
                  <button type="button" class={tagCls} aria-expanded={menu === "venue"}
                    aria-label={`Exchange for ${item.label}`}
                    onClick={() => { openMenu.value = menu === "venue" ? null : { key, kind: "venue" }; }}>
                    {shortVenueLabel(spec)}<ChevronDown class="size-3" />
                  </button>
                  {menu === "venue" && <div role="menu"
                    class="absolute right-0 top-full z-30 mt-1 min-w-36 rounded-xs border bg-popover p-1 text-popover-foreground shadow-md">
                    {venues.map(venue => {
                      const selected = venue.provider === spec.provider && venue.market === spec.market;
                      return <button key={venue.id} type="button" role="menuitem"
                        class="flex w-full items-center justify-between gap-2 rounded-xs px-2 py-1 text-left font-mono text-xs hover:bg-accent"
                        onClick={() => {
                          const nextPrice = venue.prices.some(p => p === spec.priceType) ? spec.priceType : venue.prices[0]!;
                          updateSpec(key, { ...spec, provider: venue.provider, market: venue.market, priceType: nextPrice });
                        }}>
                        <span>{venue.label}</span>
                        {selected && <Check class="size-3" />}
                      </button>;
                    })}
                  </div>}
                </span>
                <span class="relative">
                  <button type="button" class={tagCls} aria-expanded={menu === "price"}
                    aria-label={`Price type for ${item.label}`}
                    onClick={() => { openMenu.value = menu === "price" ? null : { key, kind: "price" }; }}>
                    {spec.priceType}<ChevronDown class="size-3" />
                  </button>
                  {menu === "price" && <div role="menu"
                    class="absolute right-0 top-full z-30 mt-1 min-w-24 rounded-xs border bg-popover p-1 text-popover-foreground shadow-md">
                    {activeVenue.prices.map(price => {
                      const selected = price === spec.priceType;
                      return <button key={price} type="button" role="menuitem"
                        class="flex w-full items-center justify-between gap-2 rounded-xs px-2 py-1 text-left font-mono text-xs hover:bg-accent"
                        onClick={() => updateSpec(key, { ...spec, priceType: price })}>
                        <span>{price}</span>
                        {selected && <Check class="size-3" />}
                      </button>;
                    })}
                  </div>}
                </span>
              </> : <>{type && <Badge variant="secondary">{type}</Badge>}<Badge variant="secondary">{isPreset ? item.provider : sourceName(item)}</Badge></>}
            </span>
          </div>;
        }} />
    </div>
    <FieldError>{invalid && "Enter a public HTTPS URL without credentials."}</FieldError>
  </form>;
}

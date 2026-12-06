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
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxLabel, ComboboxList } from "@ui-sdk/react/combobox";
import { useState } from "react";
import type { PolicyCatalogEntry } from "../../../src/types.ts";
import { marketLabel, marketOptions } from "../lib/markets.ts";
import type { MarketDraft } from "../lib/markets.ts";
import { SlidersIcon } from "./Icons.tsx";

export function MarketPicker({ catalog, selected, disabled, onSelect }: {
  catalog: PolicyCatalogEntry[];
  selected: PolicyCatalogEntry | undefined;
  disabled?: boolean;
  onSelect: (feed: PolicyCatalogEntry) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<MarketDraft>({});
  const [portal, setPortal] = useState<HTMLDivElement | null>(null);
  const choice = marketOptions(catalog, draft);

  function changeOpen(next: boolean) {
    if (next) setDraft(selected ?? {});
    setOpen(next);
  }

  return (
    <GlassDialog open={open} onOpenChange={changeOpen}>
      <GlassDialogTrigger asChild>
        <GlassButton
          type="button"
          size="md"
          material="clear"
          icon={<SlidersIcon />}
          disabled={disabled || !catalog.length}
        >
          {selected ? "Change market" : "Select market"}
        </GlassButton>
      </GlassDialogTrigger>
      <GlassDialogContent className="w-[min(34rem,calc(100%-2rem))]">
        <div className="grid gap-1">
          <GlassDialogTitle>Select a market</GlassDialogTitle>
          <GlassDialogDescription>Choose a market, pair, price type, and venue from the public catalog.</GlassDialogDescription>
        </div>

        <div ref={setPortal} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <GlassSelect
              label="Market type"
              placeholder="Select market"
              className="w-full"
              tempo="quick"
              value={choice.market ?? null}
              disabled={!choice.markets.length}
              options={choice.markets.map((option) => ({ value: option, label: marketLabel(option) }))}
              onValueChange={(market) => { if (market) setDraft({ market }); }}
            />

            <div className="grid min-w-0 gap-2">
              <Combobox
                key={choice.market}
                items={choice.pairs.map((value) => ({ value, label: value.toUpperCase() }))}
                value={choice.pair ?? null}
                autoHighlight
                onValueChange={(pair) => setDraft({ market: choice.market, pair })}
              >
                <ComboboxLabel className="text-sm font-medium">Pair</ComboboxLabel>
                <ComboboxInput
                  placeholder="Search pairs"
                  className="flex h-12 w-full min-w-0 rounded-full border border-black/10 bg-white/60 px-5 text-[15px] font-medium text-neutral-900 outline-none focus-visible:ring-2 focus-visible:ring-[#3291FF] dark:border-white/15 dark:bg-white/10 dark:text-white"
                />
                <ComboboxContent
                  container={portal ?? undefined}
                  sideOffset={8}
                  className="z-50 min-w-44 rounded-3xl border border-border/80 bg-popover/95 p-1.5 text-popover-foreground shadow-lg backdrop-blur-xl"
                >
                  <ComboboxList className="max-h-44 overflow-auto [&_[role=option]]:cursor-pointer [&_[role=option]]:rounded-2xl [&_[role=option]]:px-3.5 [&_[role=option]]:py-2 [&_[role=option]]:text-sm [&_[role=option]]:font-medium [&_[role=option][data-highlighted]]:bg-accent" />
                  <ComboboxEmpty className="px-3.5 py-2 text-sm text-muted-foreground">No matching pair</ComboboxEmpty>
                </ComboboxContent>
              </Combobox>
            </div>

            <GlassSelect
              label="Price type"
              placeholder="Select price"
              className="w-full"
              tempo="quick"
              value={choice.priceType ?? null}
              disabled={!choice.prices.length}
              options={choice.prices.map((option) => ({ value: option, label: marketLabel(option) }))}
              onValueChange={(priceType) => {
                if (priceType) setDraft({ market: choice.market, pair: choice.pair ?? null, priceType });
              }}
            />

            <GlassSelect
              label="Venue"
              placeholder="Select venue"
              className="w-full"
              tempo="quick"
              value={choice.venue ?? null}
              disabled={!choice.venues.length}
              options={choice.venues.map((option) => ({ value: option, label: marketLabel(option) }))}
              onValueChange={(venue) => {
                if (venue) setDraft({ market: choice.market, pair: choice.pair ?? null, priceType: choice.priceType, venue });
              }}
            />
          </div>

          {choice.feeds.length > 1 && (
            <GlassSelect
              label="Feed"
              placeholder="Select feed"
              className="w-full"
              tempo="quick"
              value={choice.feed?.name ?? null}
              options={choice.feeds.map(({ name }) => ({ value: name, label: name }))}
              onValueChange={(name) => { if (name) setDraft({ ...draft, name }); }}
            />
          )}

          <div className="rounded-2xl border border-current/10 bg-current/[0.04] px-4 py-3 text-sm">
            {choice.feed
              ? <p className="flex flex-wrap items-center justify-between gap-2"><span className="opacity-70">Selected feed</span> <code>{choice.feed.name}</code></p>
              : <p className="opacity-70">No feed matches this selection.</p>}
          </div>
        </div>

        <GlassDialogFooter>
          <GlassDialogClose variant="quiet">Cancel</GlassDialogClose>
          <GlassDialogClose
            variant="solid"
            disabled={!choice.feed || disabled}
            onClick={() => {
              if (!choice.feed || disabled) return;
              onSelect(choice.feed);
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

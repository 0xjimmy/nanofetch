import { useEffect, useRef, useState } from "preact/hooks";
import { Search } from "@/lib/icons";
import type { TrackedFeed } from "@nanofetch/sdk";
import { featuredFeeds, matchesFeed } from "@/lib/feeds";
import { FeedGlyph } from "./feed-glyph";
import { Button } from "./ui/button";
import { Combobox } from "./ui/combobox";
import { Kbd } from "./ui/kbd";

type PickerProps = {
  feeds: TrackedFeed[];
  query: string;
  onQueryChange: (query: string) => void;
  category?: string;
  home?: boolean;
  onChoose?: (item: TrackedFeed | URL) => void;
};

export function FeedSearch({ feeds }: { feeds: TrackedFeed[] }) {
  const [query, setQuery] = useState("");
  return <FeedPicker feeds={feeds} query={query} onQueryChange={setQuery} home />;
}

function customEndpoint(text: string) {
  if (!URL.canParse(text)) return;
  const url = new URL(text);
  if (url.protocol === "https:" && !url.username && !url.password) return url;
}

function openChoice(item: TrackedFeed | URL) {
  location.assign(item instanceof URL
    ? "/playground?url=" + encodeURIComponent(item.href)
    : "/feeds/" + item.policyHash);
}

// Reuse the registry trigger so it owns the popup state and keyboard navigation.
function showChoices(input: HTMLInputElement) {
  input.closest('[data-slot="input-group"]')?.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')?.click();
}

export function FeedPicker({ feeds, query, onQueryChange, category = "All", home, onChoose }: PickerProps) {
  const input = useRef<HTMLInputElement>(null);
  const examples = featuredFeeds(feeds);
  const endpoint = customEndpoint(query);
  const invalid = query.includes("://") && !endpoint;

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

  return <form action="/feeds" role="search" class="space-y-3 text-left" onSubmit={event => {
    if (endpoint || invalid || !home) event.preventDefault();
    if (endpoint) (onChoose ?? openChoice)(endpoint);
  }}>
    <div class="feed-search relative">
      <Combobox<TrackedFeed | URL> key={category} items={feeds} query={query}
        inputProps={{
          ref: input, name: "q", "aria-invalid": invalid, "aria-keyshortcuts": "/",
          onFocus(event) {
            const field = event.currentTarget;
            if (!field.closest('[data-slot="combobox"]')?.contains(event.relatedTarget as Node | null)) showChoices(field);
          },
          onClick: event => showChoices(event.currentTarget),
        }}
        placeholder="Search feeds or enter a public API URL" emptyText="No matching feeds."
        class="min-w-0" showCategories={category === "All"}
        groupBy={item => item instanceof URL ? "" : item.category === "Other" ? "Other public data" : item.category}
        itemToKey={item => item instanceof URL ? item.href : item.policyHash}
        itemToString={item => item instanceof URL ? item.href : item.label}
        filter={(item, term) => !(item instanceof URL) && matchesFeed(item, term, category)}
        createItem={customEndpoint}
        onQueryChange={next => {
          // Dismissing suggestions must not clear the catalog filter.
          if (next || !input.current?.value) onQueryChange(next);
        }}
        onValueChange={item => { if (item) (onChoose ?? openChoice)(item); }}
        renderItem={item => item instanceof URL ? <span class="break-all">Use {item.href} in Builder →</span> :
          <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <FeedGlyph feed={item} /><strong class="wrap-anywhere">{item.label}</strong>
            <span class="ml-auto truncate text-xs text-muted-foreground">{item.source}</span>
          </span>} />
      <Button type="submit" size="icon" variant="ghost" aria-label="Search"
        class="absolute top-1/2 left-px size-11 -translate-y-1/2 text-muted-foreground">
        <Search aria-hidden="true" />
      </Button>
      <Kbd aria-hidden="true" class="absolute top-1/2 right-14 hidden h-6 -translate-y-1/2 px-2 sm:inline-flex">/</Kbd>
    </div>
    {invalid && <p role="alert" class="text-sm text-destructive">Enter a public HTTPS URL without credentials.</p>}
    <div class={"feed-examples flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-muted-foreground" + (home ? " justify-center" : "")}>
      <span>Examples</span>
      {examples.slice(0, home ? 4 : 6).map(feed => onChoose
        ? <Button variant="link" size="sm" class="link px-0 text-xs text-muted-foreground" type="button" key={feed.policyHash} onClick={() => onChoose(feed)}>{feed.label}</Button>
        : <a class="link" key={feed.policyHash} href={"/feeds/" + feed.policyHash}>{feed.label}</a>)}
      {home && <a class="link" href="/playground?url=https%3A%2F%2Fapi.coinbase.com%2Fv2%2Fprices%2FETH-USD%2Fspot">api.coinbase.com/…/spot</a>}
    </div>
  </form>;
}

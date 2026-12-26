import { useSignal, type Signal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { Search } from "@/lib/icons";
import type { TrackedFeed } from "@nanofetch/sdk";
import { byLabel } from "../../feed-meta";
import { Badge } from "./ui/badge";
import { matchesFeed } from "@/lib/feeds";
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

function openChoice(item: TrackedFeed | URL) {
  if (!(item instanceof URL)) return location.assign("/feeds/" + item.policyHash);
  try {
    sessionStorage.setItem("nf:request", item.href);
    location.assign("/playground?custom=1#request");
  } catch {
    location.assign("/playground?custom=1");
  }
}

export function FeedPicker({ feeds, query, category = "All", home, onChoose }: PickerProps) {
  const input = useRef<HTMLInputElement>(null);
  const term = query.value;
  const endpoint = customEndpoint(term);
  const invalid = term.includes("://") && !endpoint;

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
    <div class="feed-search">
      <Combobox<TrackedFeed | URL> key={category} items={feeds} query={query} openOnFocus preserveQueryOnClose
        inputProps={{ ref: input, name: "q", "aria-invalid": invalid, "aria-keyshortcuts": "/" }}
        startAddon={<Button type="submit" size="icon" variant="ghost" aria-label="Search" class="size-11 text-muted-foreground">
          <Search aria-hidden="true" />
        </Button>}
        endAddon={<Kbd aria-hidden="true" class="hidden h-6 px-2 sm:inline-flex">/</Kbd>}
        placeholder="Search feeds or enter a public API URL" emptyText="No matching feeds."
        class="min-w-0" showCategories={category === "All"}
        groupBy={item => item instanceof URL ? "" : item.category}
        itemToKey={item => item instanceof URL ? item.href : item.policyHash}
        itemToString={item => item instanceof URL ? item.href : item.label}
        filter={(item, value) => !(item instanceof URL) && matchesFeed(item, value, category)}
        createItem={customEndpoint}
        onValueChange={item => { if (item) (onChoose ?? openChoice)(item); }}
        renderItem={item => item instanceof URL ? <span class="break-all">Use {item.href} in Builder →</span> :
          <span class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <FeedGlyph feed={item} /><strong class="wrap-anywhere">{item.label}</strong>
            <Badge variant="secondary" class="ml-auto">{byLabel.get(item.label)?.keywords[0] === "Lighter" ? "Lighter" : item.source}</Badge>
          </span>} />
    </div>
    <FieldError>{invalid && "Enter a public HTTPS URL without credentials."}</FieldError>
  </form>;
}

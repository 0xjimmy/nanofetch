import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { createNanoFetchClient, decodePayload, type TrackedFeed, type PublicFeedValue } from "@nanofetch/sdk";
import { Moon, Search, Sun } from "lucide-preact";
import { theme } from "@/components/theme";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const links = ["Feeds", "Playground", "Docs", "Status"];

function Navigation({ active }: { active: string }) {
  return <nav class="flex gap-4 text-sm sm:gap-6">{links.map(label =>
    <a key={label} href={"/" + label.toLowerCase()} aria-current={active === label ? "page" : undefined}
      class="text-muted-foreground hover:text-foreground aria-current:font-semibold aria-current:text-foreground">{label}</a>)}</nav>;
}

export function Layout({ active, children, label, themeSwitch }: {
  active: string;
  children: ComponentChildren;
  label: string;
  themeSwitch?: ComponentChildren;
}) {
  return <div class="flex min-h-screen flex-col">
    <header class="border-b">
      <div class="shell flex flex-wrap items-center gap-x-5 gap-y-3 py-4">
        <a href="/" class="font-mono text-xl font-bold tracking-tight">nanofetch<span class="text-amber-600">_</span></a>
        <div class="order-last w-full md:order-none md:w-auto"><Navigation active={active} /></div>
        <div class="ml-auto flex items-center gap-2">
          <Badge variant="secondary" class="hidden lg:inline-flex">Preview · {label}</Badge>
          {themeSwitch}
          <Button size="sm" asChild><a href="/feeds">Try a feed</a></Button>
        </div>
      </div>
    </header>
    <main class="shell flex-1">{children}</main>
    <footer class="border-t"><div class="shell flex flex-wrap justify-between gap-5 py-7">
      <span class="muted">nanofetch.dev · Preview · {label} gateway</span><Navigation active={active} />
    </div></footer>
  </div>;
}

export function ThemeSwitch() {
  return <Button type="button" size="icon-sm" variant="ghost" aria-label="Switch light or dark theme"
    onClick={() => { theme.value = document.documentElement.classList.contains("dark") ? "light" : "dark"; }}>
    <Sun class="hidden dark:block" /><Moon class="dark:hidden" />
  </Button>;
}

export function CopyHash({ hash }: { hash: string }) {
  return <CopyButton value={hash} label="Copy" variant="outline" />;
}

export function FeedSearch() {
  return <form action="/feeds" class="space-y-4" onSubmit={event => {
    const input = new FormData(event.currentTarget).get("q");
    if (typeof input === "string" && input.trim().startsWith("https://")) {
      event.preventDefault();
      location.assign("/playground?url=" + encodeURIComponent(input.trim()));
    }
  }}>
    <div class="relative">
      <Input type="search" name="q" aria-label="Search feeds or enter a public HTTPS URL"
        placeholder="Search feeds or paste a public HTTPS URL" class="h-12 bg-card pr-12" />
      <Button type="submit" variant="ghost" size="icon" class="absolute top-1.5 right-2" aria-label="Search"><Search /></Button>
    </div>
    <div class="actions">
      <Button asChild><a href="/feeds">Try a feed</a></Button>
      <Button asChild variant="outline"><a href="/playground">Use my API</a></Button>
    </div>
  </form>;
}

export function Panel({ title, children }: { title: string; children: ComponentChildren }) {
  return <Card class="min-w-0 gap-4">
    <CardHeader><CardTitle as="h2" class="text-lg">{title}</CardTitle></CardHeader>
    <CardContent class="space-y-4">{children}</CardContent>
  </Card>;
}

export function DataTable({ headings, children }: { headings: string[]; children: ComponentChildren }) {
  return <Table>
    <TableHeader><TableRow>{headings.map(name => <TableHead key={name} scope="col">{name}</TableHead>)}</TableRow></TableHeader>
    <TableBody>{children}</TableBody>
  </Table>;
}

export function PublicBadge() {
  return <Badge variant="outline">Public preview (unverified)</Badge>;
}

export function schemaText(schema: TrackedFeed["schema"]) {
  return schema.map(({ name, solType }) => name + " " + (typeof solType === "string" ? solType : JSON.stringify(solType))).join(" · ");
}

export function formatDecodedValue(feed: TrackedFeed | undefined, priceUsd: string) {
  if (feed?.category === "Weather") return Number(priceUsd.slice(1)) + " °C";
  if (feed?.category === "Other") return String(Number(priceUsd.slice(1)));
  return priceUsd;
}

export function formatValue(feed: TrackedFeed, row: PublicFeedValue) {
  return formatDecodedValue(feed, decodePayload(row.payload).priceUsd);
}

export function browserClient() {
  return createNanoFetchClient({ baseUrl: location.origin });
}

// Only public reads belong here. Schedule the next read after this one finishes.
export function usePublicData<T>(initial: T, load: (client: ReturnType<typeof browserClient>) => Promise<T>) {
  const [data, setData] = useState(initial);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await load(browserClient());
        if (active) {
          setData(next);
          setFailed(false);
        }
      } catch {
        if (active) setFailed(true);
      }
      if (active) timer = setTimeout(refresh, 10_000);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [load]);
  return { data, failed };
}

import { batch, useSignal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect } from "preact/hooks";
import { createNanoFetchClient, decodePayload, type TrackedFeed, type PublicFeedValue } from "@nanofetch/sdk";
import { Moon, Sun } from "@/lib/icons";
import { theme } from "@/components/theme";
import { Button } from "@/components/ui/button";
import { NavigationBar, NavigationBarLink } from "@/components/ui/navigation-bar";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const dotPatterns = [
  ["nf-light", 3, 1, .48], ["nf-dense", 3, 1.5, 1],
  ["nf-small", 6, 2, 1], ["nf-medium", 4.8, 1.6, 1],
] as const;

const links = [
  { label: "Feeds", href: "/feeds" },
  { label: "Builder", href: "/playground" },
  { label: "Docs", href: "/docs" },
  { label: "GitHub", href: "https://github.com/0xjimmy/nanofetch" },
  { label: "Status", href: "/status" },
];

function Navigation({ active, footer = false }: { active: string; footer?: boolean }) {
  const current = active === "Playground" ? "Builder" : active;
  return <NavigationBar aria-label={footer ? "Footer" : "Primary"} class="flex-wrap justify-between font-mono sm:gap-4">
    {links.filter(link => footer || link.label !== "Status").map(({ label, href }) =>
      <NavigationBarLink key={href} href={href} aria-current={current === label ? "page" : undefined}
        class="px-1 text-muted-foreground hover:text-foreground aria-current:font-semibold aria-current:text-foreground sm:px-2">
        {label}{label === "GitHub" && <span aria-hidden="true">↗</span>}
      </NavigationBarLink>)}
  </NavigationBar>;
}

function Mark({ class: size }: { class: string }) {
  return <svg viewBox="0 0 11 11" aria-hidden="true" shape-rendering="crispEdges"
    class={size + " text-secondary-foreground"} fill="currentColor">
    <path d="M0 0h2v1H0zM3 0h1v1H3zM5 0h1v1H5zM7 0h1v1H7zM9 0h2v1H9z
      M0 1h11v1H0zM1 2h1v7H1zM9 2h1v7H9zM0 9h11v1H0z
      M0 3h1v1H0zM0 5h1v1H0zM0 7h1v1H0zM10 3h1v1h-1zM10 5h1v1h-1zM10 7h1v1h-1z
      M3 3h1v1H3zM5 3h1v1H5zM4 4h1v1H4zM7 4h1v1H7zM7 6h1v1H7zM3 7h1v1H3zM6 7h1v1H6z
      M0 10h2v1H0zM3 10h1v1H3zM5 10h1v1H5zM7 10h1v1H7zM9 10h2v1H9z" />
  </svg>;
}

function SectionRail({ sections, prefix }: { sections: readonly string[]; prefix?: string | undefined }) {
  if (!sections.length) return <div class="section-rail" aria-hidden="true" />;
  return <nav aria-label="Page sections" data-section-nav class="section-rail">
    <div class="rail-track font-mono text-xs">
      {sections.map((id, index) => <div class="rail-zone" key={id}>
        <Badge asChild variant="outline" class="h-7 min-w-7 px-1">
          <a href={"#" + id} aria-label={id.replaceAll("-", " ")} aria-current={index === 0 ? "location" : undefined}>
            {prefix ? prefix + (index + 1) : String(index + 1).padStart(2, "0")}
          </a>
        </Badge>
      </div>)}
    </div>
  </nav>;
}

export function Layout({ active, children, label, themeSwitch, sections = [], sectionPrefix, builderHref = "/playground#builder" }: {
  active: string;
  children: ComponentChildren;
  label: string;
  themeSwitch: ComponentChildren;
  sections?: readonly string[];
  sectionPrefix?: string;
  builderHref?: string;
}) {
  const mode = label === "Mock local" ? "Sample data" : label;
  return <div data-style="nanofetch" class="flex min-h-screen w-full flex-col overflow-x-clip">
    <svg aria-hidden="true" class="absolute size-0">
      <defs>
        {dotPatterns.map(([id, pitch, dot, opacity]) =>
          <pattern key={id} id={id} patternUnits="userSpaceOnUse" width={pitch} height={pitch}>
            <rect width={dot} height={dot} fill="currentColor" opacity={opacity} />
          </pattern>)}
      </defs>
    </svg>
    <header class="site-header sticky top-0 z-30 w-full border-b bg-background font-mono">
      <div class="nav-frame frame-inset flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3 lg:py-6">
        <a href="/" aria-label="NanoFetch home" class="inline-flex items-center gap-3 text-xl font-semibold tracking-tight sm:text-2xl">
          <Mark class="size-[33px] sm:size-[44px]" />nanofetch_
        </a>
        <div class="order-last w-full lg:order-none lg:w-auto"><Navigation active={active} /></div>
        <div class="contents min-[440px]:flex min-[440px]:items-center min-[440px]:gap-3">
          <Badge variant="secondary" class="hidden px-3 py-1 md:inline-flex lg:hidden xl:inline-flex">
            Preview · {mode}
          </Badge>
          {themeSwitch}
          <Button asChild class="max-[440px]:w-full">
            <a href={active === "Playground" ? "#builder" : builderHref}>Open Builder</a>
          </Button>
        </div>
      </div>
    </header>
    <div class="page-frame relative flex flex-1 border-x">
      <div aria-hidden="true" class="ruled pointer-events-none absolute inset-x-0 -top-px border-transparent" />
      <SectionRail sections={sections} prefix={sectionPrefix} />
      <div class="page-content flex min-w-0 flex-1 flex-col">
        <main class={active === "Home" ? "flex-1" : "frame-inset flex-1"}>{children}</main>
        <footer class="frame-inset flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t bg-muted py-6 font-mono">
          <span class="inline-flex items-center gap-2 text-xs text-muted-foreground">
            <Mark class="size-[22px]" />nanofetch.dev · {mode}
          </span>
          <Navigation active={active} footer />
        </footer>
      </div>
    </div>
  </div>;
}

export function ThemeSwitch() {
  return <Button type="button" variant="ghost" size="icon" class="size-10" aria-label="Switch light or dark theme"
    onClick={() => { theme.value = document.documentElement.classList.contains("dark") ? "light" : "dark"; }}>
    <Sun aria-hidden="true" class="hidden dark:block" /><Moon aria-hidden="true" class="dark:hidden" />
  </Button>;
}

export function Panel({ title, children, id }: { title: string; children: ComponentChildren; id?: string }) {
  return <Card id={id} class="min-w-0 gap-4">
    <CardHeader><CardTitle as="h2" class="text-lg">{title}</CardTitle></CardHeader>
    <CardContent class="space-y-4">{children}</CardContent>
  </Card>;
}

export function DataTable({ headings, children }: { headings: string[]; children: ComponentChildren }) {
  return <Table>
    <TableHeader><TableRow>{headings.map(name =>
      <TableHead key={name} scope="col" aria-label={name ? undefined : "Actions"}>{name}</TableHead>
    )}</TableRow></TableHeader>
    <TableBody>{children}</TableBody>
  </Table>;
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
  const data = useSignal(initial);
  const failed = useSignal(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await load(browserClient());
        if (active) batch(() => { data.value = next; failed.value = false; });
      } catch {
        if (active) failed.value = true;
      }
      if (active) timer = setTimeout(refresh, 10_000);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [load]);
  return { data, failed };
}

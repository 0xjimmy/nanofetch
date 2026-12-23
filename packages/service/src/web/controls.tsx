import { Moon, Search, Sun } from "lucide-preact";
import { theme } from "@/components/theme";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";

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

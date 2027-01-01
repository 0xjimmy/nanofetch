import type { TrackedFeed } from "@nanofetch/sdk";
import { Button } from "@/components/ui/button";

export function ObservedTime({ ms }: { ms: number }) {
  const iso = new Date(ms).toISOString();
  return <time class="font-mono text-xs" dateTime={iso} title={String(ms)}>{iso.slice(0, 19).replace("T", " ")} UTC</time>;
}

export function UseFeed({ feed, primary = false }: { feed: TrackedFeed; primary?: boolean }) {
  return <Button asChild size={primary ? "default" : "sm"} variant={primary ? "default" : "outline"}>
    <a href={"/playground?policyHash=" + feed.policyHash} aria-label={"Use " + feed.label + " in Builder"}>
      {primary ? "Use this feed" : "Use feed"}
    </a>
  </Button>;
}

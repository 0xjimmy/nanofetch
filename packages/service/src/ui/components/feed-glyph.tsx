import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { cryptoArt } from "./feed-art/crypto";
import { marketsArt } from "./feed-art/markets";
import { publicArt } from "./feed-art/public";

const artwork = new Map(Object.entries({ ...cryptoArt, ...marketsArt, ...publicArt }));
const aliases = new Map([
  ["BITCOIN CORE GITHUB STARS", "GITHUB"], ["EARTHQUAKES", "USGS"],
  ["BTCSPOT", "BTC"], ["BTCMARK", "BTC"], ["BTCHL", "BTC"],
  ["NEW YORK", "NYC"], ["LONDON", "LON"], ["TOKYO", "TYO"], ["AUCKLAND", "AKL"],
  ["GOLD", "XAU"], ["SILVER", "XAG"], ["ETHEREUM BLOCK", "ETHBLOCK"], ["BITCOIN BLOCK", "BTCBLOCK"],
  ["ETH BLOCK", "ETHBLOCK"], ["BTC BLOCK", "BTCBLOCK"],
]);

function labelSymbol(label: string) {
  const name = label.trim().toUpperCase().replace(/\s+/g, " ");
  for (const [alias, symbol] of aliases) {
    if (name === alias || name.startsWith(alias + " ")) return symbol;
  }
  const pair = name.match(/\b([A-Z]+)\/([A-Z]+)\b/);
  if (pair) return (pair[1] === "USD" ? pair[2] : pair[1]) ?? "";
  return name.split(" ")[0] ?? "";
}

export function FeedGlyph({ feed, class: classes = "size-10" }: { feed: { label: string; symbol?: string }; class?: string }) {
  const symbol = feed.symbol?.toUpperCase() ?? "";
  const Art = artwork.get(aliases.get(symbol) ?? symbol) ?? artwork.get(labelSymbol(feed.label)) ?? DefaultArt;
  return <Avatar class={"feed-glyph " + classes} aria-hidden="true">
    <AvatarFallback>
      <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" class="size-full">
        <Art />
      </svg>
    </AvatarFallback>
  </Avatar>;
}

function DefaultArt() {
  return <>
    <path d="M8 18 32 4 56 18 32 32Z" />
    <path d="M8 18 32 32V60L8 46Z" fill="url(#nf-light)" />
    <path d="M56 18 32 32V60L56 46Z" fill="url(#nf-dense)" />
  </>;
}

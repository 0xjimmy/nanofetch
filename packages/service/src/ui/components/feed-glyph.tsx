import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { CryptoArt } from "./feed-art/crypto";
import { MarketArt } from "./feed-art/markets";
import { PublicArt } from "./feed-art/public";

const artwork = new Map([
  ["ETH/USD", CryptoArt], ["BTC/USD", CryptoArt], ["SOL/USD", CryptoArt],
  ["EUR/USD", MarketArt], ["AAPL/USD", MarketArt], ["XAU/USD", MarketArt],
]);

export function FeedGlyph({ feed, class: classes = "size-10" }: { feed: { label: string }; class?: string }) {
  const Art = artwork.get(feed.label) ?? PublicArt;
  return <Avatar class={"feed-glyph " + classes} aria-hidden="true">
    <AvatarFallback>
      <svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.5" class="size-full">
        <Art label={feed.label} />
      </svg>
    </AvatarFallback>
  </Avatar>;
}

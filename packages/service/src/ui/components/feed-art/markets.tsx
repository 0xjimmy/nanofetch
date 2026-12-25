export function MarketArt({ label }: { label: string }) {
  if (label === "EUR/USD") return <>
    <path fill="url(#nf-light)" d="M15 32v-3H7l2-6h7C21 6 40 0 55 12l-6 7c-9-8-20-4-23 4h19l-2 6H24v3Z" />
    <path fill="url(#nf-dense)" d="M15 32v3H7l2 6h7c5 17 24 23 39 11l-6-7c-9 8-20 4-23-4h13l2-6H24v-3Z" />
  </>;
  if (label === "AAPL/USD") return <>
    <path fill="url(#nf-dense)" d="M32 15Q32 5 44 3Q44 13 32 15Z" />
    <path fill="url(#nf-light)" d="M32 21C26 20 20 14 12 22S9 48 18 57C23 62 27 57 32 57Z" />
    <path fill="url(#nf-dense)" d="M32 21C39 19 46 14 54 23C44 29 45 41 56 45C47 66 42 57 32 57Z" />
  </>;
  if (label === "XAU/USD") return <>
    <path fill="url(#nf-light)" stroke="none" d="M4 43 9 28 37 11 55 19 27 36 30 54Z" />
    <path fill="url(#nf-dense)" stroke="none" d="M27 36 55 19 60 36 30 54Z" />
    <path d="M4 43 9 28 37 11 55 19 60 36 30 54Z M9 28 27 36 55 19 M27 36 30 54" />
  </>;
  return null;
}

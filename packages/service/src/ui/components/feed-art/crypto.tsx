export function CryptoArt({ label }: { label: string }) {
  if (label === "ETH/USD") return <>
    <path fill="url(#nf-light)" stroke="none" d="M32 4 15 31l17 8ZM32 44 15 36l17 24Z" />
    <path fill="url(#nf-dense)" stroke="none" d="M32 4 49 31l-17 8ZM32 44 49 36 32 60Z" />
    <path d="M32 4 15 31l17 8 17-8ZM32 44 15 36l17 24 17-24ZM32 4v35m0 5v16" />
  </>;
  if (label === "BTC/USD") return <>
    <g>
      <path fill="url(#nf-light)" d="M24 12V4h5v8m6 0V4h5v9M24 52v8h5v-8m6 0v8h5v-8" />
      <path fill="url(#nf-dense)" fill-rule="evenodd"
        d="M13 12h21c10 0 15 4 15 10 0 4-2 7-6 9 6 1 9 5 9 10 0 7-6 11-17 11H13v-7h6V19h-6ZM29 19v9h5c7 0 7-9 0-9ZM29 35v10h6c9 0 9-10 0-10Z" />
    </g>
  </>;
  if (label === "SOL/USD") return <>
    <path fill="url(#nf-dense)" d="M17 9h41L47 20H6ZM17 44h41L47 55H6Z" />
    <path fill="url(#nf-light)" d="M6 26.5h41l11 11H17Z" />
  </>;
  return null;
}

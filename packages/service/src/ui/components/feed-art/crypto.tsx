export const cryptoArt = {
  ETH: () => <>
    <path fill="url(#nf-light)" stroke="none" d="M32 4 15 31l17 8ZM32 44 15 36l17 24Z" />
    <path fill="url(#nf-dense)" stroke="none" d="M32 4 49 31l-17 8ZM32 44 49 36 32 60Z" />
    <path d="M32 4 15 31l17 8 17-8ZM32 44 15 36l17 24 17-24ZM32 4v35m0 5v16" />
  </>,
  BTC: () => <>
    <g>
      <path fill="url(#nf-light)" d="M24 12V4h5v8m6 0V4h5v9M24 52v8h5v-8m6 0v8h5v-8" />
      <path fill="url(#nf-dense)" fill-rule="evenodd"
        d="M13 12h21c10 0 15 4 15 10 0 4-2 7-6 9 6 1 9 5 9 10 0 7-6 11-17 11H13v-7h6V19h-6ZM29 19v9h5c7 0 7-9 0-9ZM29 35v10h6c9 0 9-10 0-10Z" />
    </g>
  </>,
  SOL: () => <>
    <path fill="url(#nf-dense)" d="M17 9h41L47 20H6ZM17 44h41L47 55H6Z" />
    <path fill="url(#nf-light)" d="M6 26.5h41l11 11H17Z" />
  </>,
  BNB: () => <>
    <path fill="url(#nf-dense)" d="M14 22 32 4l18 18-7 7-11-11-11 11ZM14 42l7-7 11 11 11-11 7 7-18 18Z" />
    <path fill="url(#nf-light)" d="M4 32l7-7 7 7-7 7ZM25 32l7-7 7 7-7 7ZM46 32l7-7 7 7-7 7Z" />
  </>,
  XLM: () => <>
    <circle cx="32" cy="32" r="18" fill="url(#nf-light)" />
    <path fill="url(#nf-dense)" d="M8 38 52 16l4 7L12 45ZM12 48 56 26l-4-7L8 41Z" stroke="none" />
    <path d="M8 38 54 15M10 49 56 26M14 33a18 18 0 0 1 29-14M50 31a18 18 0 0 1-29 14" />
  </>,
};

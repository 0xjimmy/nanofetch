export const publicArt = {
  NYC: () => <>
    <path d="M32 2v9m0 42v9M2 32h9m42 0h9M11 11l6 6m30 30 6 6M11 53l6-6m30-30 6-6" stroke-width="3" />
    <path d="M20 44a17 17 0 0 1 24-24Z" fill="url(#nf-light)" />
    <path d="M44 20a17 17 0 0 1-24 24Z" fill="url(#nf-dense)" />
  </>,
  GITHUB: () => <>
    <path d="M32 5 24 22 5 25 18.5 38.5 15 57 32 48Z" fill="url(#nf-light)" />
    <path d="M32 5 40 22 59 25 45.5 38.5 49 57 32 48Z" fill="url(#nf-dense)" />
    <path d="M5 25 32 34 59 25M15 57 32 34 49 57" />
  </>,
  LON: () => <>
    <path fill="url(#nf-light)" d="M16 39a11 11 0 0 1-1-22 17 17 0 0 1 33 4 9 9 0 0 1 0 18Z" />
    <path fill="url(#nf-dense)" d="M16 39a11 11 0 0 1-1-22q9 0 11 9 13-12 22-5a9 9 0 0 1 0 18Z" />
    <path stroke-width="4" d="M21 44l-5 10m18-10-7 15m20-15-5 10" />
  </>,
  TYO: () => <>
    <circle cx="39" cy="24" r="17" fill="url(#nf-dense)" />
    <path fill="url(#nf-light)" d="M5 47 25 20l25 32H10Z" />
    <path fill="url(#nf-dense)" d="M5 47 17 31l7 5 5-5 8 4 13 17H10Z" />
    <path d="M19 58h26" />
  </>,
  AKL: () => <>
    <path fill="url(#nf-dense)" d="M32 5Q26 29 9 42h23Z" />
    <path fill="url(#nf-light)" d="M38 17q13 10 17 25H38Z" />
    <path d="M7 48q6 7 13 2t13 0 13 0 11-2M19 57q6-5 13 0t13 0" />
  </>,
  ETHBLOCK: () => <>
    <path fill="url(#nf-light)" d="M32 4 13 30l19 9 19-9ZM13 30v9l19 9 19-9v-9l-19 9Z" />
    <path fill="url(#nf-dense)" d="M32 4v35l19-9ZM13 44l19 9 19-9-19 16Z" />
    <path d="M13 30l19-9 19 9" />
  </>,
  USGS: () => <>
    <path fill="url(#nf-light)" d="M7 24 19 12l8 7L39 6l18 18Z" />
    <path stroke-width="4" stroke-linejoin="round" d="M3 36h12l5-7 6 17 7-21 6 15 5-7 4 3h13" />
    <path fill="url(#nf-dense)" d="M10 46q11 9 22 4t22-4Q34 70 10 46Z" />
  </>,
  BTCBLOCK: () => <>
    <path fill="url(#nf-light)" d="M8 18 32 5l24 13-24 13Z" />
    <path fill="url(#nf-dense)" d="M32 31 56 18v28L32 59Z" />
    <path d="M8 18v28l24 13V31M20 12l24 13v28M20 25 44 12M32 45l24-13" />
    <path stroke-width="3" transform="matrix(1 .54 0 1 13 26)" d="M0 0h8a4 4 0 0 1 0 8H3h6a4 4 0 0 1 0 8H0M3 0v16M6-4v4m0 16v4" />
  </>,
};

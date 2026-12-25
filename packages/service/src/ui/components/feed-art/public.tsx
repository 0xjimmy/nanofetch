export function PublicArt({ label }: { label: string }) {
  if (label === "NYC Temp") return <>
    <path d="M32 2v9m0 42v9M2 32h9m42 0h9M11 11l6 6m30 30 6 6M11 53l6-6m30-30 6-6" stroke-width="3" />
    <path d="M20 44a17 17 0 0 1 24-24Z" fill="url(#nf-light)" />
    <path d="M44 20a17 17 0 0 1-24 24Z" fill="url(#nf-dense)" />
  </>;
  if (label === "GitHub Stars") return <>
    <path d="M32 5 24 22 5 25 18.5 38.5 15 57 32 48Z" fill="url(#nf-light)" />
    <path d="M32 5 40 22 59 25 45.5 38.5 49 57 32 48Z" fill="url(#nf-dense)" />
    <path d="M5 25 32 34 59 25M15 57 32 34 49 57" />
  </>;
  return <>
    <path d="M8 18 32 4 56 18 32 32Z" />
    <path d="M8 18 32 32V60L8 46Z" fill="url(#nf-light)" />
    <path d="M56 18 32 32V60L56 46Z" fill="url(#nf-dense)" />
  </>;
}

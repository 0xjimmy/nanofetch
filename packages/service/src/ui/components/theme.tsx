import { signal } from "@preact/signals";

export type ThemeMode = "system" | "dark" | "light";

const key = "preact-ui:theme-mode";
const query = "(prefers-color-scheme: dark)";

// The parser must run this before it discovers CSS or the deferred application module.
// The script contains only fixed literals. Never interpolate request data into its body.
const startup = `(()=>{let m;try{m=localStorage.getItem("${key}")}catch{}const d=m==="dark"||(m!=="light"&&matchMedia("${query}").matches),r=document.documentElement;r.classList.toggle("dark",d);r.style.colorScheme=d?"dark":"light";r.style.backgroundColor="var(--background,light-dark(#fff,#0a0a0a))"})()`;

export function ThemeScript({ nonce }: { nonce?: string }) {
  return <script data-theme-init="" nonce={nonce} dangerouslySetInnerHTML={{ __html: startup }} />;
}

function storedTheme(): ThemeMode {
  try {
    const value = window.localStorage.getItem(key);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

export const theme = signal<ThemeMode>(typeof window === "undefined" ? "system" : storedTheme());

if (typeof window !== "undefined") {
  const system = window.matchMedia(query);
  function applyTheme() {
    const mode = theme.peek();
    const dark = mode === "dark" || (mode === "system" && system.matches);
    const root = document.documentElement;
    const scheme = dark ? "dark" : "light";
    root.classList.toggle("dark", dark);
    if (root.style.colorScheme !== scheme) root.style.colorScheme = scheme;
  }

  theme.subscribe((mode) => {
    applyTheme();
    try {
      const storage = window.localStorage;
      const value = mode === "system" ? null : mode;
      if (storage.getItem(key) === value) return;
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
    } catch {
      // The mode still works if storage is unavailable.
    }
  });
  system.addEventListener("change", applyTheme);
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) theme.value = storedTheme();
  });
}

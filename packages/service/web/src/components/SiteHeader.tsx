import { GlassButton } from "@/components/liquid-glass/glass-button";
import { sweepFrom, sweepPage } from "@/components/liquid-glass/glass-sweep";
import { flushSync } from "react-dom";
import { pages } from "../lib/navigation.ts";
import type { Page } from "../lib/navigation.ts";
import type { Theme } from "../lib/theme.ts";
import { Button } from "./ui/button.tsx";

const THEME_TURN = {
  gather: 420,
  hold: 1,
  strike: 1,
  snap: 380,
  release: 200,
  run: 1800,
  tight: 28,
  curve: 0.12,
  alpha: 1.0,
  brightness: 1.1,
  dim: 1.05,
  swell: 0.12,
  tones: 0,
  soft: 1.2,
  dusk: 0.08,
};

export function SiteHeader({ name, mark, page, theme, onToggleTheme }: {
  name: string;
  mark: string;
  page: Page | undefined;
  theme: Theme;
  onToggleTheme: () => void;
}) {
  const nextTheme = theme === "light" ? "dark" : "light";

  function handleToggle(button: HTMLButtonElement) {
    const change = () => flushSync(() => onToggleTheme());
    const swept = sweepPage({
      ...sweepFrom(button, "top"),
      tune: THEME_TURN,
      work: Promise.resolve(),
      change,
    });
    if (!swept) onToggleTheme();
  }

  return (
    <header className="sticky top-0 z-20 border-b border-border/80 bg-background/85 backdrop-blur-md">
      <div className="mx-auto grid max-w-7xl grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2.5 px-4 py-3 sm:px-6 md:grid-cols-[1fr_auto_1fr]">
        <a href="/" className="flex w-fit items-center gap-2.5 font-display text-xl tracking-tight text-foreground">
          <span
            aria-hidden="true"
            className="grid size-8 place-items-center rounded-lg bg-primary text-sm font-semibold text-primary-foreground"
          >
            {mark}
          </span>
          {name}
        </a>
        <nav aria-label="Main navigation" className="col-span-2 row-start-2 flex flex-wrap gap-1 md:col-span-1 md:row-auto md:justify-center">
          {pages.filter(({ path }) => path !== "/" && path !== "/admin").map(({ path, title }) => (
            <Button key={path} size="sm" variant={page === path ? "secondary" : "ghost"} asChild>
              <a href={path} aria-current={page === path ? "page" : undefined}>{title}</a>
            </Button>
          ))}
        </nav>
        <div className="col-start-2 row-start-1 flex items-center justify-end gap-2 md:col-start-3">
          <GlassButton
            type="button"
            size="md"
            material="clear"
            className="w-10 !px-0"
            aria-label={`Switch to ${nextTheme} mode`}
            title={`Switch to ${nextTheme} mode`}
            onClick={(event) => handleToggle(event.currentTarget)}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {theme === "light"
                ? <path d="M20.9 13.3A9 9 0 0 1 10.7 3.1 9 9 0 1 0 20.9 13.3Z" />
                : <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4" /></>}
            </svg>
          </GlassButton>
        </div>
      </div>
    </header>
  );
}

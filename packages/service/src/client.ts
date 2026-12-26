import { hydrateIslands } from "../tooling/preact/client/islands";
import { hoverPrefetch } from "../tooling/preact/client/links";
import { ThemeSwitch } from "@/layout";

hoverPrefetch();

function start() {
  hydrateIslands({
    theme: async () => ({ default: ThemeSwitch }),
    featured: () => import("./routes/home/catalog"),
    search: async () => ({ default: (await import("@/components/feed-picker")).FeedSearch }),
    history: () => import("./routes/feeds/detail"),
    feeds: () => import("./routes/feeds/page"),
    playground: () => import("./routes/playground/page"),
    status: () => import("./routes/status/page"),
  });
}

// A speculative page must not start polling the gateway before navigation.
if ("prerendering" in document && document.prerendering) {
  document.addEventListener("prerenderingchange", start, { once: true });
} else start();

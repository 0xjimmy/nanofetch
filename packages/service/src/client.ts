import { hydrateIslands } from "../tooling/preact/client/islands";
import { CopyHash, FeedSearch, ThemeSwitch } from "@/layout";

hydrateIslands({
  theme: async () => ({ default: ThemeSwitch }),
  search: async () => ({ default: FeedSearch }),
  copy: async () => ({ default: CopyHash }),
  feeds: () => import("./routes/feeds/page"),
  playground: () => import("./routes/playground/page"),
  status: () => import("./routes/status/page"),
});

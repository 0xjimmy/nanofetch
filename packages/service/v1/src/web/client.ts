import { hydrateIslands } from "../../lib/preact/client";
import { CopyHash, FeedSearch, ThemeSwitch } from "./controls";

hydrateIslands({
  theme: async () => ({ default: ThemeSwitch }),
  search: async () => ({ default: FeedSearch }),
  copy: async () => ({ default: CopyHash }),
  feeds: () => import("./feeds"),
  playground: () => import("./playground"),
  status: () => import("./status"),
});

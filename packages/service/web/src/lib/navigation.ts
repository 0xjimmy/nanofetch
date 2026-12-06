export const pages = [
  { path: "/", title: "Home" },
  { path: "/playground", title: "Playground" },
  { path: "/status", title: "Status" },
  { path: "/docs", title: "Docs" },
  { path: "/admin", title: "Admin" },
] as const;

export type Page = (typeof pages)[number]["path"];

export function getPage(pathname: string): Page | undefined {
  const path = pathname.replace(/\/+$/, "") || "/";
  return pages.find((page) => page.path === path)?.path;
}

export function readView(location: Pick<Location, "pathname" | "search" | "hash">) {
  return {
    page: getPage(location.pathname),
    archive: new URLSearchParams(location.search).get("view") === "archive",
    hash: location.hash,
  };
}

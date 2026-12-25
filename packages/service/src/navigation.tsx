import { chapters } from "./routes/docs/page";

// pagereveal can fire before the deferred client runs. Install this in the head
// using only the static route list, never a request URL or user-supplied text.
const order = ["/", "/feeds", "/playground", ...chapters.map(chapter => chapter.path), "/status"];
const script = `(() => {
  const order = ${JSON.stringify(order)};
  const root = document.documentElement;
  // Preserve bookmarks from the original single-page guide.
  if (location.pathname === "/docs" && location.hash && location.hash !== "#deployments") {
    const chapter = "/docs/" + location.hash.slice(1);
    if (order.includes(chapter)) {
      location.replace(chapter);
      return;
    }
  }
  function rank(href) {
    if (!href) return -1;
    const url = new URL(href);
    if (url.origin !== location.origin) return -1;
    const path = url.pathname.replace(/\\/$/, "") || "/";
    return order.indexOf(path.startsWith("/feeds/") ? "/feeds" : path);
  }
  function chapterChange(from, to) {
    const first = order.indexOf("/docs"), last = order.indexOf("/status");
    return from >= first && from < last && to >= first && to < last && from !== to;
  }
  // Name the article on both sides of a chapter transition, before each snapshot.
  function markChapter(transition) {
    root.dataset.chapter = "";
    transition?.finished.then(() => delete root.dataset.chapter);
  }
  addEventListener("pageswap", event => {
    const transition = event.viewTransition;
    if (!transition) return;
    const from = rank(location.href), to = rank(event.activation?.entry.url);
    if (from === to) return transition.skipTransition();
    delete root.dataset.slide;
    if (chapterChange(from, to)) markChapter(transition);
  });
  function enter(previous, transition) {
    const from = rank(previous), to = rank(location.href);
    delete root.dataset.chapter;
    if (from < 0 || to < 0 || from === to || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      transition?.skipTransition();
      return;
    }
    const direction = from < to ? "forward" : "backward";
    if (chapterChange(from, to)) markChapter(transition);
    if (transition) {
      root.dataset.slide = direction;
      transition.finished.then(() => delete root.dataset.slide);
    } else {
      root.dataset.enter = direction;
      addEventListener("animationend", function done(event) {
        if (event.animationName !== "enter-page") return;
        delete root.dataset.enter;
        delete root.dataset.chapter;
        removeEventListener("animationend", done);
      });
    }
  }
  if ("onpagereveal" in window) {
    addEventListener("pagereveal", event => {
      const previous = window.navigation?.activation?.from?.url ?? document.referrer;
      enter(previous, event.viewTransition);
    });
  } else enter(document.referrer);
})();`;

export function NavigationScript() {
  return <script data-navigation dangerouslySetInnerHTML={{ __html: script }} />;
}

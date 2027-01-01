import { chapters } from "./routes/docs/page";

// pagereveal can fire before the deferred client runs. Install this in the head
// using only the static route list, never a request URL or user-supplied text.
const order = chapters.map(chapter => chapter.path);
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
    return order.indexOf(url.pathname.replace(/\\/$/, ""));
  }
  addEventListener("pageswap", event => {
    const transition = event.viewTransition;
    if (!transition) return;
    const from = rank(location.href), to = rank(event.activation?.entry.url);
    if (from < 0 || to < 0 || from === to) return transition.skipTransition();
    delete root.dataset.slide;
  });
  function enter(previous, transition) {
    const from = rank(previous), to = rank(location.href);
    if (from < 0 || to < 0 || from === to || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      transition?.skipTransition();
      return;
    }
    const direction = from < to ? "forward" : "backward";
    if (transition) {
      root.dataset.slide = direction;
      transition.finished.then(() => delete root.dataset.slide);
    } else {
      root.dataset.enter = direction;
      addEventListener("animationend", function done(event) {
        if (event.animationName !== "enter-page") return;
        delete root.dataset.enter;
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

// Both documents must opt in. Only docs pages include this rule and the fallback.
export function DocsNavigation() {
  return <>
    <style media="(prefers-reduced-motion: no-preference)">{'@view-transition { navigation: auto; }'}</style>
    <script data-navigation dangerouslySetInnerHTML={{ __html: script }} />
  </>;
}

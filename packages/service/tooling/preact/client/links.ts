import { schedule } from "./schedule";

interface Options {
  concurrency?: number;
  /** Opt unmarked public links into intent prefetch. Explicit data-prefetch modes take priority. */
  intent?: (url: URL) => boolean;
  hoverDelay?: number;
  target?: string;
  islands?: { scan(scope: ParentNode): void; release(scope: ParentNode): void };
}

function destination(link: HTMLAnchorElement, event?: MouseEvent) {
  if (event && (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || (event.type !== "pointerover" && event.button !== 0))) return;
  if (
    link.matches("[download],[data-private],[ping],[referrerpolicy],[rel~=external],[rel~=noreferrer],[aria-disabled=true]") ||
    (link.target && link.target !== "_self") ||
    document.querySelector("base")
  )
    return;
  const url = URL.parse(link.href);
  if (
    !url ||
    !/^https?:$/.test(url.protocol) ||
    url.origin !== location.origin ||
    url.username ||
    url.password ||
    (url.pathname === location.pathname && url.search === location.search)
  )
    return;
  return url;
}

function reducedData() {
  return (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData || matchMedia("(prefers-reduced-data: reduce)").matches;
}

// Use the same public links as the first prefetch rule. The browser owns the HTTP cache.
export function hoverPrefetch() {
  if (HTMLScriptElement.supports?.("speculationrules") || !document.createElement("link").relList.supports("prefetch")) return;
  const rules = document.querySelector('script[type="speculationrules"][data-hover]');
  if (!rules) return;
  const selector = JSON.parse(rules.textContent!).prefetch[0].where.selector_matches;
  let timer: ReturnType<typeof setTimeout>;
  function over(event: PointerEvent) {
    if (event.pointerType === "touch" || !(event.target instanceof Element)) return;
    const link = event.target.closest("a[href]");
    if (!(link instanceof HTMLAnchorElement) || !link.matches(selector)) return;
    if (event.relatedTarget instanceof Node && link.contains(event.relatedTarget)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!link.matches(selector) || !link.matches(":hover") || reducedData()) return;
      const url = destination(link, event);
      if (!url) return;
      url.hash = "";
      if (Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="prefetch"]')).some((hint) => hint.href === url.href)) return;
      const hint = document.createElement("link");
      hint.rel = "prefetch";
      hint.href = url.href;
      document.head.append(hint);
      setTimeout(() => hint.remove(), 30_000);
    }, 200);
  }
  document.addEventListener("pointerover", over);
  return () => {
    clearTimeout(timer);
    document.removeEventListener("pointerover", over);
  };
}

export function prefetchLinks({ concurrency = 2, intent, hoverDelay = 0, target, islands }: Options = {}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("Use a positive concurrency");
  if (!Number.isFinite(hoverDelay) || hoverDelay < 0) throw new RangeError("Use a non-negative hover delay");
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const queue = new Map<string, HTMLAnchorElement>();
  const seen = new Set<string>();
  let running = 0;

  function pump() {
    for (const [href, link] of queue) {
      if (running >= concurrency || signal.aborted) return;
      queue.delete(href);
      if (!link.isConnected || reducedData() || destination(link)?.href.split("#")[0] !== href) continue;
      running++;
      seen.add(href);
      // Leave reuse and expiry to the browser HTTP cache.
      void fetch(href, { signal, redirect: "error", credentials: "omit", headers: { Accept: "text/html" } })
        .then(async (response) => {
          if (!response.ok) seen.delete(href);
          await response.arrayBuffer();
        })
        .catch(() => seen.delete(href))
        .finally(() => {
          running--;
          pump();
        });
    }
  }
  function enqueue(link: HTMLAnchorElement, event?: MouseEvent) {
    const url = destination(link, event);
    if (!url || reducedData()) return;
    if (link.dataset["prefetch"] === undefined && !intent?.(url)) return;
    url.hash = "";
    if (!seen.has(url.href)) {
      queue.set(url.href, link);
      pump();
    }
  }
  let hover: ReturnType<typeof setTimeout> | undefined;
  function onIntent(event: Event) {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>(intent ? "a[href]" : "a[href][data-prefetch]");
    if (!(link instanceof HTMLAnchorElement)) return;
    const mode = link.dataset["prefetch"] ?? "intent";
    const trigger = event.type === "focusin" ? "focus" : event.type === "pointerdown" ? "tap" : "hover";
    if (mode !== "intent" && mode !== trigger) return;
    const pointer = event instanceof MouseEvent ? event : undefined;
    clearTimeout(hover);
    if (trigger !== "hover" || !hoverDelay) return enqueue(link, pointer);
    hover = setTimeout(() => {
      if (link.matches(":hover")) enqueue(link, pointer);
    }, hoverDelay);
  }
  for (const type of ["pointerdown", "pointerover", "focusin"]) document.addEventListener(type, onIntent, { signal });

  let scheduled: AbortController | undefined;
  function scan() {
    scheduled?.abort();
    scheduled = new AbortController();
    if (reducedData()) return;
    for (const link of document.querySelectorAll<HTMLAnchorElement>("a[href][data-prefetch]")) schedule(link, link.dataset["prefetch"]!, scheduled.signal, () => enqueue(link));
  }
  scan();

  let request: AbortController | undefined;
  if (target) {
    const selector = target;
    let current = location.pathname + location.search;
    let entry = history.state?.preactEntry ?? 0;
    const positions = new Map<number, [number, number]>();
    function remember() {
      positions.set(entry, [scrollX, scrollY]);
    }
    async function navigate(url: URL, back = false) {
      request?.abort();
      request = new AbortController();
      const pending = request.signal;
      try {
        const response = await fetch(url, { signal: pending, redirect: "error", headers: { Accept: "text/html" } });
        if (!response.ok || response.headers.has("content-disposition") || response.headers.get("content-type")?.split(";")[0] !== "text/html") throw new Error("Expected HTML");
        const html = await response.text();
        if (pending.aborted) return;
        const next = new DOMParser().parseFromString(html, "text/html");
        const roots = document.querySelectorAll<HTMLElement>(selector);
        const replacements = next.querySelectorAll<HTMLElement>(selector);
        const root = roots[0];
        const replacement = replacements[0];
        if (
          roots.length !== 1 ||
          replacements.length !== 1 ||
          !root ||
          !replacement ||
          next.querySelector("base") ||
          replacement.querySelector("script") ||
          replacement.closest("[data-island]") ||
          root.closest("[data-island]")
        )
          throw new Error("Incompatible update target");
        if (!back) {
          remember();
          history.replaceState({ ...history.state, preactEntry: entry }, "");
          history.pushState({ preactEntry: entry + 1 }, "", url);
          entry++;
          positions.delete(entry);
        }
        current = url.pathname + url.search;
        islands?.release(root);
        root.replaceWith(replacement);
        document.title = next.title;
        islands?.scan(replacement);
        scan();
        const anchor = url.hash && document.getElementById(decodeURIComponent(url.hash.slice(1)));
        const focus = anchor || replacement;
        if (!focus.hasAttribute("tabindex") && focus.tabIndex < 0) focus.tabIndex = -1;
        focus.focus({ preventScroll: true });
        const saved = positions.get(entry);
        if (anchor && !saved) anchor.scrollIntoView({ behavior: "instant" });
        else {
          const [left, top] = saved ?? [0, 0];
          scrollTo({ left, top, behavior: "instant" });
        }
      } catch {
        if (!pending.aborted) {
          // Release any unread response before falling back to browser navigation.
          request?.abort();
          if (back) location.reload();
          else location.assign(url);
        }
      }
    }
    document.addEventListener(
      "click",
      (event) => {
        if (!(event.target instanceof Element) || event.defaultPrevented) return;
        const link = event.target.closest("a[href]");
        if (!(link instanceof HTMLAnchorElement)) return;
        const url = destination(link, event);
        if (!url || !link.hasAttribute("data-navigate")) {
          if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && !link.target) request?.abort();
          return;
        }
        event.preventDefault();
        void navigate(url);
      },
      { signal },
    );
    window.addEventListener(
      "popstate",
      (event) => {
        request?.abort();
        if (current === location.pathname + location.search) return;
        if (Number.isSafeInteger(event.state?.preactEntry)) {
          remember();
          entry = event.state.preactEntry;
          void navigate(new URL(location.href), true);
        } else location.reload();
      },
      { signal },
    );
  }
  return () => {
    clearTimeout(hover);
    request?.abort();
    lifetime.abort();
    scheduled?.abort();
    queue.clear();
    seen.clear();
  };
}

export function schedule(element: Element, mode: string, signal: AbortSignal, run: () => void) {
  if (mode === "idle") {
    if ("requestIdleCallback" in window) {
      const id = requestIdleCallback(run, { timeout: 2000 });
      signal.addEventListener("abort", () => cancelIdleCallback(id));
    } else {
      const id = setTimeout(run, 100);
      signal.addEventListener("abort", () => clearTimeout(id));
    }
  } else if (mode === "visible" && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          if (!signal.aborted) run();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(element);
    signal.addEventListener("abort", () => observer.disconnect());
  } else if (mode === "load" || mode === "visible") run();
}

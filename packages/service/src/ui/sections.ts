// Adjacent columns can start on the same line. Stack those tags and let the
// next section push the whole stack away as it reaches the sticky boundary.
export function railZones(starts: number[], end: number, pitch: number) {
  const zones = [];
  for (let first = 0; first < starts.length;) {
    const top = starts[first]!;
    let next = first + 1;
    while (next < starts.length && starts[next]! < top + (next - first) * pitch) next++;
    const height = (starts[next] ?? end) - top - (next - first - 1) * pitch;
    for (let i = first; i < next; i++) {
      const offset = (i - first) * pitch;
      zones.push({ top: top + offset, height, offset });
    }
    first = next;
  }
  return zones;
}

export function trackSections() {
  const header = document.querySelector<HTMLElement>(".site-header");
  const rail = document.querySelector<HTMLElement>(".section-rail");
  const main = document.querySelector("main");
  if (!header || !rail || !main) return;

  const root = document.documentElement;
  const outline = document.querySelector(".docs-index [data-section-nav]");
  const sections = Array.from(rail.querySelectorAll("a"), link => {
    const target = document.getElementById(link.hash.slice(1))!;
    const start = target.querySelector("[data-rail-start]") ?? target.firstElementChild ?? target;
    const item = outline?.querySelector('a[href="' + link.hash + '"]');
    return { link, item, target, start, zone: link.parentElement! };
  });
  let current = -1;
  let frame = 0;
  let pin = 0;
  let positions: { anchor: number; top: number }[] = [];

  function update() {
    frame = 0;
    const y = window.scrollY;
    const limit = Math.max(0, root.scrollHeight - window.innerHeight);
    root.toggleAttribute("data-above", y > 1);
    root.toggleAttribute("data-below", y < limit - 1);

    let active = 0;
    for (const [index, { anchor, top }] of positions.entries()) {
      // A short page or two columns can share the same anchor destination.
      const stop = Math.min(limit, Math.max(0, anchor - pin));
      if (sections[index]!.link.hash === location.hash && Math.abs(y - stop) < 2) {
        active = index;
        break;
      }
      const firstInRow = !index || top > positions[index - 1]!.top + 1;
      if (firstInRow && y > 0 && (top <= y + pin + 1 || y >= limit - 1)) active = index;
    }
    if (active === current) return;
    current = active;
    sections.forEach(({ link, item }, i) => {
      for (const node of [link, item]) {
        if (i === active) node?.setAttribute("aria-current", "location");
        else node?.removeAttribute("aria-current");
      }
    });
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(update);
  }

  // CSS handles sticky positioning. Only remeasure after a layout change.
  const measure = () => {
    const height = header.offsetHeight;
    if (root.style.getPropertyValue("--header-height") !== height + "px") {
      root.style.setProperty("--header-height", height + "px");
    }
    pin = parseFloat(getComputedStyle(root).scrollPaddingTop) || height + 40;
    const y = window.scrollY;
    const origin = rail.getBoundingClientRect().top + y;
    positions = sections.map(({ target, start }) => ({
      anchor: target.getBoundingClientRect().top + y,
      top: start.getBoundingClientRect().top + y,
    }));
    if (rail.offsetHeight && sections.length) {
      const pitch = sections[0]!.link.offsetHeight + 6;
      const starts = positions.map(({ top }) => Math.round(top - origin));
      const zones = railZones(starts, rail.offsetHeight, pitch);
      zones.forEach(({ top, height, offset }, index) => {
        const { style } = sections[index]!.zone;
        style.top = top + "px";
        style.height = height + "px";
        style.setProperty("--stack", offset + "px");
      });
      rail.dataset.aligned = "";
    }
    update();
  };

  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(measure);
    for (const element of [header, rail, main, ...sections.map(section => section.target)]) observer.observe(element);
  }
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("hashchange", schedule);
  window.addEventListener("pageshow", measure);
  window.addEventListener("resize", measure);
  window.addEventListener("animationend", event => {
    if (event.animationName === "enter-page") measure();
  });
  measure();
}

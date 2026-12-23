interface Options {
  islands?: { release(root: ParentNode): void; scan(root: ParentNode): void };
}

export function activateFragments({ islands }: Options = {}) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let observer: MutationObserver | undefined;

  function replace(slot: HTMLElement, content: DocumentFragment) {
    if (signal.aborted || !slot.isConnected || slot.hasAttribute("data-loaded") || content.querySelector("script,base")) return;
    islands?.release(slot);
    slot.replaceChildren(content);
    slot.dataset["loaded"] = "true";
    islands?.scan(slot);
  }

  function progress() {
    for (const template of document.querySelectorAll<HTMLTemplateElement>("template[data-resolved]")) {
      const marker = template.nextSibling;
      if (!(marker instanceof Comment) || marker.data !== "resolved") continue;
      const id = template.dataset["resolved"]!;
      const slot = document.querySelector<HTMLElement>('[data-slot="' + CSS.escape(id) + '"]');
      if (slot) replace(slot, template.content);
      marker.remove();
      template.remove();
    }
  }

  async function load(slot: HTMLElement) {
    // A closed disclosure owns the request. An outer disclosure may still be closed when this one opens.
    const closed = slot.closest("details:not([open])");
    if (closed) {
      closed.addEventListener("toggle", () => void load(slot), { once: true, signal });
      return;
    }
    const src = slot.dataset["deferred"];
    if (!src || !slot.isConnected || slot.hasAttribute("data-loaded")) return;
    const url = URL.parse(src, location.href);
    if (!url || url.origin !== location.origin || !/^https?:$/.test(url.protocol) || url.username || url.password) return;
    try {
      const response = await fetch(url, { signal, mode: "same-origin", redirect: "error", cache: "no-store", headers: { Accept: "text/html" } });
      if (response.status !== 200 || response.redirected || response.headers.has("content-disposition") || response.headers.get("content-type")?.split(";")[0] !== "text/html") {
        // Finish the fetch without reading an error body or waiting for garbage collection.
        await response.body?.cancel();
        return;
      }
      const body = await response.text();
      if (signal.aborted || !slot.isConnected || slot.dataset["deferred"] !== src) return;
      const template = document.createElement("template");
      template.innerHTML = body;
      replace(slot, template.content);
    } catch {
      // Keep the original content on failure or cancellation.
    }
  }

  function ready() {
    observer?.disconnect();
    progress();
    for (const slot of document.querySelectorAll<HTMLElement>("[data-deferred]")) void load(slot);
  }

  if (document.readyState === "loading") {
    observer = new MutationObserver(progress);
    observer.observe(document, { childList: true, subtree: true });
    document.addEventListener("DOMContentLoaded", ready, { once: true, signal });
    progress();
  } else ready();
  return () => {
    observer?.disconnect();
    lifetime.abort();
  };
}

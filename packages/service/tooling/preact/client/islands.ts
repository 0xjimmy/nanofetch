import { createElement, hydrate, render, type ComponentChildren, type ComponentType } from "preact";
import { schedule } from "./schedule";

type Module = { default: (props: never) => ComponentChildren };
type Loader = () => Promise<Module>;

interface Instance {
  controller: AbortController;
  activation?: Promise<boolean>;
  mounted?: boolean;
}

function attach(root: HTMLElement, View: ComponentType<object>, props: object) {
  const node = createElement(View, props);
  if (root.hasAttribute("data-client-only")) {
    const fallback = Array.from(root.childNodes);
    root.replaceChildren();
    try {
      render(node, root);
    } catch (error) {
      root.replaceChildren(...fallback);
      throw error;
    }
    return;
  }
  // A user can type before the entry runs, or while the module loads.
  const active = document.activeElement;
  const restore: (() => void)[] = [];
  for (const field of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input,textarea,select")) {
    const notify = (type: string) => field.dispatchEvent(new Event(type, { bubbles: true }));
    if (field instanceof HTMLSelectElement) {
      const options = Array.from(field.options);
      const selected = options.map((option) => option.selected);
      if (options.some((option) => option.selected !== option.defaultSelected) && (field.multiple || field.selectedIndex !== 0 || field.querySelector("[selected]")))
        restore.push(() => {
          options.forEach((option, i) => {
            option.selected = selected[i]!;
          });
          notify("change");
        });
    } else if (field instanceof HTMLInputElement && /^(checkbox|radio)$/.test(field.type)) {
      const checked = field.checked;
      if (checked !== field.defaultChecked)
        restore.push(() => {
          field.checked = checked;
          notify("change");
        });
    } else if (field.value !== field.defaultValue) {
      const { value, selectionStart, selectionEnd } = field;
      restore.push(() => {
        if (field.type !== "file" && field.value !== value) field.value = value;
        if (selectionStart !== null) field.setSelectionRange(selectionStart, selectionEnd);
        notify("input");
      });
    }
  }
  hydrate(node, root);
  for (const apply of restore) apply();
  if (active instanceof HTMLElement && root.contains(active) && document.activeElement !== active) active.focus({ preventScroll: true });
}

export function hydrateIslands(registry: Record<string, Loader>, scope: ParentNode = document) {
  const modules = new Map<Loader, Promise<Module>>();
  const instances = new Map<HTMLElement, Instance>();
  let disposed = false;

  function activate(root: HTMLElement): Promise<boolean> {
    const instance = instances.get(root);
    if (!instance) return Promise.resolve(false);
    return (instance.activation ??= (async () => {
      const name = root.dataset["island"]!;
      try {
        const load = Object.hasOwn(registry, name) && registry[name];
        if (!load) throw new Error("Unknown island: " + name);
        let task = modules.get(load);
        if (!task) {
          task = Promise.resolve()
            .then(load)
            .catch((error) => {
              modules.delete(load);
              throw error;
            });
          modules.set(load, task);
        }
        const View = (await task).default;
        if (instance.controller.signal.aborted || !root.isConnected) return false;
        if (typeof View !== "function") throw new TypeError("Missing island component");
        const props = JSON.parse(root.dataset["props"]!);
        if (!props || typeof props !== "object" || Array.isArray(props) || Object.hasOwn(props, "__proto__")) throw new TypeError("Invalid island props");
        instance.controller.abort();
        attach(root, View as ComponentType<object>, props);
        instance.mounted = true;
        root.dataset["active"] = "true";
        return true;
      } catch (error) {
        if (instances.get(root) === instance) {
          instance.controller.abort();
          root.dataset["active"] = "error";
          root.dispatchEvent(new CustomEvent("islanderror", { detail: error, bubbles: true }));
        }
        return false;
      }
    })());
  }

  function watch(root: HTMLElement) {
    const controller = new AbortController();
    const { signal } = controller;
    instances.set(root, { controller });
    const mode = root.dataset["when"] ?? "load";
    if (mode === "manual") return;
    const start = () => {
      void activate(root);
    };
    if (mode === "hover") root.addEventListener("pointerover", start, { signal });
    if (mode === "focus") {
      root.addEventListener("focusin", start, { signal });
      if (root.contains(root.ownerDocument.activeElement)) start();
    }
    if (mode === "interaction") {
      root.addEventListener("pointerdown", start, { signal });
      root.addEventListener("keydown", start, { signal });
    }
    root.addEventListener("input", start, { signal });
    // Defer button actions until handlers exist. Native links, labels and
    // controls keep their default actions. A failed import releases the click.
    root.addEventListener(
      "click",
      (event) => {
        if (event.defaultPrevented || !(event.target instanceof Element)) return;
        const button = event.target.closest<HTMLElement>("button,input[type=submit],input[type=button],input[type=reset]");
        if (!button || !root.contains(button) || root.hasAttribute("data-client-only")) {
          start();
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        void activate(root).then(() => {
          if (instances.has(root) && root.isConnected && root.contains(button)) button.click();
        });
      },
      { signal, capture: true },
    );
    root.addEventListener(
      "submit",
      (event) => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || event.defaultPrevented) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        void activate(root).then(() => {
          if (instances.has(root) && root.contains(form) && root.isConnected) form.requestSubmit(event.submitter ?? undefined);
        });
      },
      { signal, capture: true },
    );
    if (mode === "media") {
      const query = matchMedia(root.dataset["media"]!);
      if (query.matches) start();
      else query.addEventListener("change", start, { signal, once: true });
    } else schedule(root, mode, signal, start);
  }

  function scan(parent: ParentNode = scope) {
    if (disposed) return;
    for (const root of parent.querySelectorAll<HTMLElement>("[data-island]")) {
      if (!instances.has(root) && !root.parentElement?.closest("[data-island]")) watch(root);
    }
  }
  function release(parent?: ParentNode) {
    for (const [root, instance] of instances) {
      if (parent && !parent.contains(root)) continue;
      instances.delete(root);
      instance.controller.abort();
      if (instance.mounted) render(null, root);
      delete root.dataset["active"];
    }
  }
  scan();
  return {
    scan,
    activate,
    release,
    dispose() {
      disposed = true;
      release();
      modules.clear();
    },
  };
}

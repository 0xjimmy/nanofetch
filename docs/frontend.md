# Frontend Guidelines (Hono + Native Preact)

The NanoFetch web service in [`packages/service`](../packages/service) is built on the architecture and UI component system from [`0xjimmy/preact`](https://github.com/0xjimmy/preact) (Hono 5, native Preact 11, `@preact/signals`, Tailwind v4, and Bun bundling).

## 1. Architecture & Rendering

- **Native Preact only:** Never import `react`, `react-dom`, or `preact/compat`.
- **Hono owns HTTP; Preact owns markup:** Render pages with `renderToString` via `page()` / `html()` in [`packages/service/src/app.tsx`](../packages/service/src/app.tsx). Await data in route handlers before rendering.
- **Islands for interactivity only:** Register interactive roots via `island()` and hydrate them in [`packages/service/src/client.ts`](../packages/service/src/client.ts). Keep static routes (like `/docs/*`) island-free apart from the theme toggle. Keep island props JSON-serializable and never nest one island inside another.

## 2. Component Design Decision Order

Follow this order before adding state, wrappers, or custom primitives:

1. **Start with semantic HTML:** Let the browser handle focus, form submission, reset, disclosure (`<details>`), modals (`<dialog>`), and dividers (`<hr>`).
2. **Use CSS for visual state:** Prefer `:hover`, `:focus-visible`, `has-checked:`, `peer-checked`, `aria-current`, and `data-state` over JS state.
3. **Keep state with its owner using Signals:**
   - Local reactive state: `useSignal(initial)`
   - Derived values: `useComputed(...)` and direct signal bindings in JSX
   - Multi-signal updates: `batch(() => { ... })` inside the event handler
   - Pass writable signals directly to copied `ui/` controls (`Combobox`, `ToggleGroup`, `RadioGroup`, `Stepper`, `Tabs`) instead of mirroring state through callbacks.
   - Avoid `useState`, `useReducer`, and `useEffect` chains that copy or synchronize state. Reserve `useEffect` strictly for external browser APIs (polling timers, keyboard shortcuts, observers) with explicit cleanup.
4. **Keep wrappers minimal:** Only keep a helper component when it owns distinct semantics, composition, or eliminates real repetition (e.g., `DataTable`). Remove pass-through wrappers and single-use adapters.

## 3. UI Component Ownership & Styling

- **Reuse before creating:** All base primitives live in [`packages/service/src/ui/components/ui`](../packages/service/src/ui/components/ui). Never build ad-hoc raw HTML controls (`<div role="group">`, raw `<p role="alert">`, manual `<label>` errors) when `ToggleGroup`, `Alert`, `FieldError`, `FieldDescription`, `Card`, `Badge`, or `Dialog` already exist.
- **Theme via public slots:** Keep copied registry components as close to upstream as possible. Apply NanoFetch visual styling via `[data-slot="..."]` selectors in [`packages/service/src/ui/styles/components.css`](../packages/service/src/ui/styles/components.css) and palette/typography tokens in [`packages/service/src/ui/styles/index.css`](../packages/service/src/ui/styles/index.css).
- **Extend cleanly when needed:** If a copied component lacks a capability (for example, `Combobox` opening on focus or rendering inline input addons), add a small, typed prop to the component instead of querying its internal DOM or layering absolute-positioned hacks over it.
- **Keep the tree minimal:** Only keep components that are actively used in `packages/service`.

### Adding Components from `0xjimmy/preact`

When you need a component that is not currently in `packages/service/src/ui/components/ui`, pull it directly from the `0xjimmy/preact` registry (`https://preact.0xjimmy.xyz/r`) using the bundled installer ([`packages/service/tooling/ui.ts`](../packages/service/tooling/ui.ts)):

```bash
# List all available registry components
bun packages/service/tooling/ui.ts list

# Add one or more components into packages/service/src/ui
pnpm --dir packages/service run add <component-name...>

# Preview changes without writing files
pnpm --dir packages/service run add <component-name...> --dry-run
```

Browse upstream component docs and source in [`0xjimmy/preact/docs/components.md`](https://github.com/0xjimmy/preact/blob/main/docs/components.md).

## 4. Verification Checklist

Before finalizing frontend changes:
- Run `pnpm --dir packages/service run check` (`tsc --noEmit && bun run build && bun test`).
- Verify light and dark modes, mobile (`390px`) and desktop (`1024px`) layouts, keyboard navigation, `focus-visible` rings, disabled states, and `prefers-reduced-motion`.
- Confirm unused components were not left behind and that no page adds redundant preview disclaimers or duplicated headings.

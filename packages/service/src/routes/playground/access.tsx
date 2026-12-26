import {
  createNanoFetchClient,
  type AccessMethods, type PaymentPrice, type PublicAccess,
} from "@nanofetch/sdk";
import { batch, useSignal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { Button } from "@/components/ui/button";
import { FieldError, FieldSet } from "@/components/ui/field";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

const labels = { api: "API key", x402: "x402", mpp: "MPP" } as const;
type Method = keyof AccessMethods;
export type Selection = { payment: typeof labels[Method] };

export function priceText({ amount, asset, network, recipient }: PaymentPrice) {
  const chain = network === "eip155:8453" ? "Base" : network === "eip155:84532" ? "Base Sepolia" : network;
  const payee = recipient ? ` to ${recipient.slice(0, 6)}…${recipient.slice(-4)}` : "";
  // The terms do not specify a decimal scale for other assets.
  const digits = amount.padStart(7, "0");
  const fraction = digits.slice(-6).replace(/0+$/, "");
  const units = asset === "USDC" ? digits.slice(0, -6) + (fraction ? "." + fraction : "") : amount;
  return `${units} ${asset}${asset === "USDC" ? "" : " base units"} on ${chain}${payee}`;
}

export function options({ methods }: PublicAccess) {
  const rows = [];
  if (methods.api) {
    const { units, windowSeconds } = methods.api;
    rows.push({ method: "api" as const, description: `${units} units per key every ${windowSeconds} s. Each observation or history page uses one unit. Keep keys on the server.` });
  }
  for (const method of ["x402", "mpp"] as const) {
    const prices = methods[method];
    if (prices) rows.push({ method, description: `Observation · ${priceText(prices.observation)}. History page · ${priceText(prices.historyPage)}.` });
  }
  return rows;
}

type Props = { previous: Selection; next: (selection: Selection) => void };

export function Access({ previous, next }: Props) {
  const rows = useSignal<ReturnType<typeof options>>();
  const selected = useSignal<Method>("api");
  const failed = useSignal(false);
  const refresh = useSignal(0);
  useEffect(() => {
    const controller = new AbortController();
    const api = createNanoFetchClient({
      baseUrl: location.origin,
      requestFetch: (url, init) => fetch(url, { ...init, signal: controller.signal }),
    });
    failed.value = false;
    api.getAccess().then(access => {
      if (controller.signal.aborted) return;
      const choices = options(access);
      const choice = choices.find(row => labels[row.method] === previous.payment) ?? choices[0];
      if (!choice) { failed.value = true; return; }
      batch(() => {
        selected.value = choice.method;
        rows.value = choices;
      });
    }, () => {
      if (!controller.signal.aborted) failed.value = true;
    });
    return () => controller.abort();
  }, [refresh.value]);

  if (!rows.value) return failed.value ? <><FieldError>Cannot load access terms.</FieldError>
    <Button onClick={() => refresh.value++}>Retry</Button></> : <p role="status">Loading access terms…</p>;
  return <FieldSet class="min-w-0">
    <RadioGroup aria-label="Access method" value={selected}>
      {rows.value.map(row => <label key={row.method} class="flex cursor-pointer items-center gap-3 rounded-xs border p-4 has-checked:border-foreground">
        <RadioGroupItem value={row.method} id={"method-" + row.method} />
        <span class="min-w-0 wrap-anywhere"><strong>{labels[row.method]}</strong>
          <span class="block text-sm text-muted-foreground">{row.description}</span></span>
      </label>)}
    </RadioGroup>
    <Button id="builder-next" onClick={() => next({ payment: labels[selected.value] })}>Continue to examples</Button>
  </FieldSet>;
}

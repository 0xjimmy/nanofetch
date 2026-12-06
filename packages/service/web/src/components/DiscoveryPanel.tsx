import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useEffect, useState } from "react";
import { errorMessage, getLlmsTxt, getOpenApi, isRecord } from "../lib/api.ts";
import { LoadingStatus } from "./Activity.tsx";
import { RefreshIcon } from "./Icons.tsx";
import { Badge, CodeBlock, CopyBlock } from "./Shared.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";

type Resource<T> =
  | { kind: "loading" }
  | { kind: "loaded"; data: T }
  | { kind: "error"; message: string };

function paymentInfo(api: Record<string, unknown>) {
  const route = isRecord(api.paths) ? api.paths["/v1/observe"] : undefined;
  const post = isRecord(route) ? route.post : undefined;
  return isRecord(post) ? post["x-payment-info"] : undefined;
}

export function DiscoveryPanel({ baseUrl }: { baseUrl: string }) {
  const [rev, setRev] = useState(0);
  const [apiTab, setApiTab] = useState<"offers" | "openapi">("offers");
  const [api, setApi] = useState<Resource<Record<string, unknown>>>({ kind: "loading" });
  const [llms, setLlms] = useState<Resource<string>>({ kind: "loading" });

  useEffect(() => {
    let active = true;
    void getOpenApi(baseUrl).then(
      (data) => { if (active) setApi({ kind: "loaded", data }); },
      (error: unknown) => { if (active) setApi({ kind: "error", message: errorMessage(error) }); },
    );
    void getLlmsTxt(baseUrl).then(
      (data) => { if (active) setLlms({ kind: "loaded", data }); },
      (error: unknown) => { if (active) setLlms({ kind: "error", message: errorMessage(error) }); },
    );
    return () => { active = false; };
  }, [baseUrl, rev]);

  const info = api.kind === "loaded" ? paymentInfo(api.data) : undefined;
  const offers = isRecord(info) && Array.isArray(info.offers) ? info.offers.filter(isRecord) : [];

  function reload() {
    setApi({ kind: "loading" });
    setLlms({ kind: "loading" });
    setRev((value) => value + 1);
  }

  return (
    <Card aria-labelledby="discovery-title" className="bg-card/85 py-0 backdrop-blur-sm">
      <CardHeader className="border-b border-border/60 px-6 py-5">
        <p className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">Live API documentation</p>
        <CardTitle id="discovery-title" className="font-display text-2xl tracking-tight">Agent discovery</CardTitle>
        <CardDescription>Read the gateway contract and current payment offers.</CardDescription>
      </CardHeader>

      <CardContent className="grid min-w-0 gap-6 px-6 py-6 lg:grid-cols-2">
        <div className="grid min-w-0 content-start gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-mono text-sm font-medium">GET /openapi.json</h3>
            <GlassTabs
              aria-label="OpenAPI view"
              size="sm"
              value={apiTab}
              onValueChange={setApiTab}
              options={[
                { value: "offers", label: "Payment offers" },
                { value: "openapi", label: "Full schema" },
              ]}
            />
          </div>

          {api.kind === "loading" && <LoadingStatus>Loading OpenAPI…</LoadingStatus>}
          {api.kind === "error" && (
            <Alert variant="destructive">
              <AlertDescription>{api.message}</AlertDescription>
            </Alert>
          )}
          {api.kind === "loaded" && apiTab === "offers" && (
            <div className="grid min-w-0 content-start gap-3">
              {offers.length > 0 && (
                <ul className="grid gap-2">
                  {offers.map((offer, index) => (
                    <li key={index} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border bg-muted/40 px-3.5 py-2.5 text-sm">
                      <span>{String(offer.evidenceKind ?? "Evidence")}</span>
                      <Badge tone="progress">{String(offer.price ?? offer.amount ?? "—")} {String(offer.asset ?? "")}</Badge>
                    </li>
                  ))}
                </ul>
              )}
              {info === undefined
                ? <p className="wrap-anywhere text-sm text-muted-foreground">This gateway did not publish payment offers.</p>
                : <div className="max-h-72 overflow-auto"><CodeBlock value={info} /></div>}
            </div>
          )}
          {api.kind === "loaded" && apiTab === "openapi" && (
            <div className="max-h-80 overflow-auto">
              <CodeBlock value={api.data} />
            </div>
          )}
        </div>

        <div className="grid min-w-0 content-start gap-4">
          <h3 className="font-mono text-sm font-medium">GET /llms.txt</h3>
          {llms.kind === "loading" && <LoadingStatus>Loading agent instructions…</LoadingStatus>}
          {llms.kind === "error" && (
            <Alert variant="destructive">
              <AlertDescription>{llms.message}</AlertDescription>
            </Alert>
          )}
          {llms.kind === "loaded" && <CopyBlock label="Agent instructions" value={llms.data} />}
        </div>
      </CardContent>

      <CardFooter className="justify-end border-t border-border/60 px-6 py-4">
        <GlassButton
          size="md"
          material="clear"
          icon={<RefreshIcon />}
          onClick={reload}
          disabled={api.kind === "loading" || llms.kind === "loading"}
        >
          Reload discovery
        </GlassButton>
      </CardFooter>
    </Card>
  );
}

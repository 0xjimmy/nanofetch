import { useEffect, useState } from "react";
import { errorMessage, getLlmsTxt, getOpenApi, isRecord } from "../lib/api.ts";
import { Badge, CodeBlock, CopyBlock } from "./Shared.tsx";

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
    <section className="panel" aria-labelledby="discovery-title">
      <header className="panel-header row split wrap">
        <div>
          <p className="eyebrow">Live API documentation</p>
          <h2 id="discovery-title">Agent discovery</h2>
          <p className="muted">Read the gateway contract and current payment offers.</p>
        </div>
        <button className="button" type="button" onClick={reload} disabled={api.kind === "loading" || llms.kind === "loading"}>
          Reload discovery
        </button>
      </header>
      <div className="panel-body discovery-grid">
        <div className="flow">
          <h3>GET /openapi.json</h3>
          {api.kind === "loading" && <p className="muted" role="status">Loading OpenAPI…</p>}
          {api.kind === "error" && <p className="inline-error" role="alert">{api.message}</p>}
          {api.kind === "loaded" && (
            <>
              <div className="flow-small">
                <h4>x-payment-info</h4>
                {offers.length > 0 && (
                  <ul className="offer-list">
                    {offers.map((offer, index) => (
                      <li key={index} className="row wrap split">
                        <span>{String(offer.evidenceKind ?? "Evidence")}</span>
                        <Badge tone="progress">{String(offer.price ?? offer.amount ?? "—")} {String(offer.asset ?? "")}</Badge>
                      </li>
                    ))}
                  </ul>
                )}
                {info === undefined ? <p className="muted">This gateway did not publish payment offers.</p> : <CodeBlock value={info} />}
              </div>
              <details className="code-drawer">
                <summary>Full OpenAPI document</summary>
                <CodeBlock value={api.data} />
              </details>
            </>
          )}
        </div>
        <div className="flow">
          <h3>GET /llms.txt</h3>
          {llms.kind === "loading" && <p className="muted" role="status">Loading agent instructions…</p>}
          {llms.kind === "error" && <p className="inline-error" role="alert">{llms.message}</p>}
          {llms.kind === "loaded" && <CopyBlock label="Agent instructions" value={llms.data} />}
        </div>
      </div>
    </section>
  );
}

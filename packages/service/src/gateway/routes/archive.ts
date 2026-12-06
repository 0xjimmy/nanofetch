import type { Hono } from "hono";

import type { PaymentReceiptSummary } from "../../types.ts";
import { ZK_EVIDENCE } from "../../prover/zk.ts";
import type { GatewayDependencies } from "../app.ts";

function publicReceipt(receipt: PaymentReceiptSummary | null): PaymentReceiptSummary | null {
  if (!receipt) return null;
  return {
    protocol: receipt.protocol,
    status: receipt.status,
    ...(receipt.method === undefined ? {} : { method: receipt.method }),
    ...(receipt.amount === undefined ? {} : { amount: receipt.amount }),
    ...(receipt.asset === undefined ? {} : { asset: receipt.asset }),
    ...(receipt.network === undefined ? {} : { network: receipt.network }),
    ...(receipt.reference === undefined ? {} : { reference: receipt.reference }),
    ...(receipt.timestamp === undefined ? {} : { timestamp: receipt.timestamp }),
  };
}

export function registerArchiveRoutes(app: Hono, deps: GatewayDependencies): void {
  app.get("/v1/archive", async (c) => {
    const feed = c.req.query("feed");
    const offset = Number(c.req.query("offset") ?? "0");
    const limit = parseLimit(c.req.query("limit"));
    if (limit === null || !Number.isSafeInteger(offset) || offset < 0) {
      return c.json({ code: "invalid_query", message: "The archive query is invalid." }, 400);
    }
    const page = await deps.store.listObservations({
      ...(feed === undefined ? {} : { feedName: feed }),
      evidenceKind: ZK_EVIDENCE,
      settledOnly: true,
      limit,
      offset,
    });
    const observations = page.map((observation) => ({
      ...observation,
      receipt: publicReceipt(observation.receipt),
    }));
    return c.json({ observations, count: observations.length });
  });

  app.get("/v1/archive/:id", async (c) => {
    const observation = await deps.store.getObservation(c.req.param("id"));
    if (!observation?.receipt || observation.evidenceKind !== ZK_EVIDENCE) {
      return c.json({ code: "observation_not_found", message: "The observation does not exist." }, 404);
    }
    return c.json({ ...observation, receipt: publicReceipt(observation.receipt) });
  });
}

function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined) return 50;
  const limit = Number(raw);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= 100 ? limit : null;
}

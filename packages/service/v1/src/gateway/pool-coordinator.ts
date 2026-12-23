import { poolStatus } from "./store.ts";

export class PoolCoordinator {
  private readonly pool = poolStatus;

  status() {
    return this.pool;
  }

  async fetch(request: Request) {
    if (new URL(request.url).pathname !== "/status") {
      return Response.json({ error: { code: "NOT_FOUND", message: "Unknown pool route." } }, { status: 404 });
    }
    return Response.json(this.status());
  }
}

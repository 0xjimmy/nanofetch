declare module "*/dist/server/index.js" {
  const app: {
    fetch(
      request: Request,
      env?: { store?: Promise<import("./gateway/store").GatewayStore>; unavailable?: boolean; mode?: string },
    ): Response | Promise<Response>;
  };
  export default app;
}

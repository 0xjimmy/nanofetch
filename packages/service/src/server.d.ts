declare module "*/dist/server/index.js" {
  const app: {
    fetch(
      request: Request,
      env?: import("./web/app").WebBindings,
    ): Response | Promise<Response>;
  };
  export default app;
}

const legacyDomain = "nanofetch.0xjimmy.xyz";
const productionDomain = "nanofetch.dev";

export function gatewayDomain(
  stage: string,
  config: { cloudflare: { productionDomain?: string }; gateway: { admin: { emailFrom: string } } },
  env: NodeJS.ProcessEnv,
) {
  const production = stage === "production" ? config.cloudflare.productionDomain?.trim() : undefined;
  const override = env["NANOFETCH_DOMAIN"]?.trim();
  // The old GitHub production variable can persist during rollout.
  const domain = production === productionDomain && override === legacyDomain
    ? production
    : override || production || undefined;
  // Keep GatewayAppDomain on its existing hostname. Cloudflare manages the
  // apex binding and the path-specific redirects outside the SST stack.
  const binding = stage === "production" && domain === productionDomain ? legacyDomain : domain;
  const sender = env["AUTH_EMAIL_FROM"]?.trim() || config.gateway.admin.emailFrom.trim()
    || (binding ? `login@${binding}` : "");
  return { binding, origin: domain ? `https://${domain}` : "", sender };
}

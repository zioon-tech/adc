/** Attribution describes the registration entry, never later product activity.
 * Inputs are checked against server-configured clients and exact callbacks.
 * OAuth callback inputs must come from BetterAuth's already-validated state. */
export function registrationSourceResolver({ origin, clients = [], directSource = "direct" }) {
  const registered = new Map(clients.map((client) => [client.id, client]));
  return (callback) => {
    if (!callback) return directSource;
    try {
      let url = new URL(callback, origin);
      if (url.origin !== origin || url.username || url.password || url.hash) return "unknown";
      if (url.pathname === "/login" && url.searchParams.has("return_to")) {
        url = new URL(url.searchParams.get("return_to"), origin);
        if (url.origin !== origin || url.username || url.password || url.hash) return "unknown";
      }
      if (url.pathname === "/api/v1/zioon/product-return") {
        return url.searchParams.get("product") === "adc" ? "adc" : "unknown";
      }
      if (!["/api/v1/zioon/authorize", "/api/v1/zioon/restart"].includes(url.pathname))
        return directSource;
      const input = Object.fromEntries(url.searchParams);
      const client = registered.get(input.client_id);
      if (!client) return "unknown";
      if (
        url.pathname === "/api/v1/zioon/authorize" &&
        (input.response_type !== "code" ||
          !client.redirectUris.includes(input.redirect_uri) ||
          input.code_challenge_method !== "S256" ||
          !/^[A-Za-z0-9_-]{43}$/.test(input.code_challenge || "") ||
          !/^[A-Za-z0-9_.~-]{16,256}$/.test(input.state || "") ||
          !/^[A-Za-z0-9_.~-]{16,256}$/.test(input.nonce || ""))
      )
        return "unknown";
      if (url.pathname.endsWith("/authorize")) {
        const scopes = (input.scope || "openid profile email").split(" ").filter(Boolean);
        if (!scopes.includes("openid") || scopes.some((scope) => !client.scopes.includes(scope)))
          return "unknown";
      }
      if (["memory", "workbench", "adc"].includes(client.registrationSource))
        return client.registrationSource;
      // Existing hosted clients remain compatible; self-hosted clients set the explicit field above.
      const host = new URL(
        url.pathname.endsWith("/authorize") ? input.redirect_uri : client.redirectUris[0]
      ).hostname;
      return host === "memory.zioon.tech"
        ? "memory"
        : ["runtime.zioon.tech", "workbench.zioon.tech"].includes(host)
          ? "workbench"
          : host === "adc.zioon.tech"
            ? "adc"
            : "unknown";
    } catch {
      return "unknown";
    }
  };
}

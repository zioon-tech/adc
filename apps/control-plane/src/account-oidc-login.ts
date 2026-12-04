import type { FastifyInstance } from "fastify";
import type { Authentication } from "./auth.ts";

/** Optional identity federation; the OIDC provider owns its login session. */
export function registerAccountOidcLogin(app: FastifyInstance, authentication: Authentication) {
  if (!authentication.accountOidcEnabled) return;
  const origin = authentication.origin;
  app.addHook("onRequest", async (request, reply) => {
    const url = new URL(request.url, origin);
    if (request.method !== "GET" || url.pathname !== "/login"
      || request.headers.host !== new URL(origin).host || request.headers.authorization) return;
    const params = url.searchParams;
    // A provider failure must not restart an endless authorization loop.
    if (params.has("error")) return;
    const headers = new Headers({
      origin, cookie: request.headers.cookie || "", "content-type": "application/json",
      "x-adc-client-ip": request.ip
    });
    const signedOAuth = params.has("client_id") && params.has("sig");
    const session = await authentication.auth.api.getSession!({ headers });
    if (session && params.get("switch_account") !== "1") {
      if (signedOAuth) {
        const continued = await authentication.handle(new Request(`${origin}/api/auth/oauth2/continue`, {
          method: "POST", headers,
          body: JSON.stringify({ oauth_query: params.toString(), postLogin: true })
        }));
        if (!continued.ok) return reply.code(continued.status).send(await continued.json());
        const result = await continued.json();
        const target = new URL(result.url, origin);
        if (target.origin !== origin) throw new Error("Invalid ADC OAuth continuation");
        return reply.redirect(target.href);
      }
      const target = params.get("return_to") || "/app";
      if (!target.startsWith("/") || target.startsWith("//") || /[\\\x00-\x20\x7f]/.test(target)
        || /^\/(?:login|register)(?:[/?]|$)/.test(target)) return reply.redirect("/app");
      return reply.redirect(target);
    }
    const callback = new URL(url);
    callback.searchParams.delete("switch_account");
    const failure = new URL(callback);
    failure.searchParams.set("error", "unified_login_failed");
    const started = await authentication.handle(new Request(`${origin}/api/auth/sign-in/social`, {
      method: "POST", headers, body: JSON.stringify({
        provider: authentication.accountOidcProviderId, callbackURL: callback.href, errorCallbackURL: failure.href,
        disableRedirect: true,
        ...(params.get("switch_account") === "1" ? { additionalParams: { prompt: "login" } } : {})
      })
    }));
    if (!started.ok) return reply.code(started.status).send(await started.json());
    const result = await started.json();
    const cookies = started.headers.getSetCookie();
    if (cookies.length) reply.header("set-cookie", cookies);
    return reply.header("cache-control", "no-store").redirect(result.url);
  });
}

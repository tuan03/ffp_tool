import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createOperatorSessionToken,
  isOperatorSessionCookieAuthorized,
  OPERATOR_SESSION_COOKIE_NAME,
  verifyOperatorSessionToken,
} from "../operator-session";
import { startGatewayServer } from "../server";
import { ShopifyGraphqlClient } from "../shopify-graphql-client";

describe("Operator session cookie authentication", () => {
  it("creates, verifies, and expires signed session tokens deterministically", () => {
    const nowMs = Date.UTC(2026, 11, 25, 10, 0, 0);
    const { token, maxAgeSeconds } = createOperatorSessionToken("admin", "secret-pass", {
      remember: true,
      nowMs,
    });
    assert.equal(maxAgeSeconds, 30 * 24 * 60 * 60);
    assert.equal(verifyOperatorSessionToken(token, "admin", "secret-pass", nowMs + 60_000), true);
    assert.equal(verifyOperatorSessionToken(token, "admin", "other-pass", nowMs + 60_000), false);
    assert.equal(verifyOperatorSessionToken(token, "other", "secret-pass", nowMs + 60_000), false);
    assert.equal(verifyOperatorSessionToken(`${token}a`, "admin", "secret-pass", nowMs + 60_000), false);
    assert.equal(
      verifyOperatorSessionToken(token, "admin", "secret-pass", nowMs + 31 * 24 * 60 * 60 * 1000),
      false,
    );

    const cookieHeader = `theme=dark; ${OPERATOR_SESSION_COOKIE_NAME}=${token}; other=1`;
    assert.equal(isOperatorSessionCookieAuthorized(cookieHeader, "admin", "secret-pass", nowMs + 1000), true);
    assert.equal(isOperatorSessionCookieAuthorized("theme=dark", "admin", "secret-pass", nowMs + 1000), false);
  });

  it("handles /api/auth/login, /api/auth/verify, /api/auth/session, /api/auth/logout and protected /api/shopify", async (context) => {
    const previousStores = process.env.GATEWAY_STORES;
    const shopDomain = "operator-session-test.myshopify.com";
    process.env.GATEWAY_STORES = JSON.stringify([{ storeId: "operator-session-test", shopDomain, staticToken: "test-only" }]);
    context.after(() => {
      if (previousStores === undefined) delete process.env.GATEWAY_STORES;
      else process.env.GATEWAY_STORES = previousStores;
    });
    const shopQuery = context.mock.method(ShopifyGraphqlClient.prototype, "query", async () => ({
      shop: { name: "Test shop", myshopifyDomain: shopDomain, currencyCode: "USD" },
    }));
    const server = startGatewayServer({
      port: 0,
      host: "127.0.0.1",
      authToken: "internal-gw-secret",
      operatorUsername: "ops-user",
      operatorPassword: "ops-password-123",
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address() as import("node:net").AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      // 1. Unauthenticated /api/auth/verify returns 401 without WWW-Authenticate
      const unauthVerify = await fetch(`${baseUrl}/api/auth/verify`);
      assert.equal(unauthVerify.status, 401);
      assert.equal(unauthVerify.headers.get("www-authenticate"), null);

      // 2. Unauthenticated /api/auth/session reports authRequired: true, authenticated: false
      const unauthSession = await fetch(`${baseUrl}/api/auth/session`);
      assert.equal(unauthSession.status, 200);
      assert.deepEqual(await unauthSession.json(), { authRequired: true, authenticated: false });

      // 3. Wrong credentials rejected with 401 JSON (no Basic popup header)
      const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "ops-user", password: "wrong" }),
      });
      assert.equal(badLogin.status, 401);
      assert.equal(badLogin.headers.get("www-authenticate"), null);
      assert.equal(badLogin.headers.get("set-cookie"), null);

      // 4. Cross-site login attempt blocked with 403
      const crossSiteLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
        body: JSON.stringify({ username: "ops-user", password: "ops-password-123" }),
      });
      assert.equal(crossSiteLogin.status, 403);

      // 5. Valid login sets HttpOnly SameSite=Lax cookie
      const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "ops-user", password: "ops-password-123", remember: true }),
      });
      assert.equal(goodLogin.status, 200);
      const setCookie = goodLogin.headers.get("set-cookie") ?? "";
      assert.ok(setCookie.startsWith(`${OPERATOR_SESSION_COOKIE_NAME}=v1.`));
      assert.ok(setCookie.includes("HttpOnly"));
      assert.ok(setCookie.includes("SameSite=Lax"));
      assert.ok(setCookie.includes("Max-Age="));
      const cookiePair = setCookie.split(";")[0];

      // 6. Cookie passes /api/auth/verify, /api/auth/session, and authorizes /api/shopify
      const authedVerify = await fetch(`${baseUrl}/api/auth/verify`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(authedVerify.status, 204);

      const authedSession = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(authedSession.status, 200);
      assert.deepEqual(await authedSession.json(), {
        authRequired: true,
        authenticated: true,
        username: "ops-user",
      });

      const shopifyRes = await fetch(`${baseUrl}/api/shopify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookiePair },
        body: JSON.stringify({ storeId: "operator-session-test", operation: "connection.test", payload: {} }),
      });
      assert.equal(shopifyRes.status, 200);
      assert.equal(shopQuery.mock.callCount(), 1);

      // 7. Basic Auth still works on /api/auth/verify for scripts/tests
      const basicHeader = `Basic ${Buffer.from("ops-user:ops-password-123").toString("base64")}`;
      const basicVerify = await fetch(`${baseUrl}/api/auth/verify`, {
        headers: { Authorization: basicHeader },
      });
      assert.equal(basicVerify.status, 204);

      // 8. Logout sets logged_out sentinel cookie that overrides even a cached browser Basic Auth header
      const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: { Cookie: cookiePair },
      });
      assert.equal(logoutRes.status, 200);
      const clearCookie = logoutRes.headers.get("set-cookie") ?? "";
      assert.ok(clearCookie.includes(`${OPERATOR_SESSION_COOKIE_NAME}=logged_out`));
      const loggedOutPair = clearCookie.split(";")[0];

      const verifyAfterLogoutWithCachedBasic = await fetch(`${baseUrl}/api/auth/verify`, {
        headers: { Authorization: basicHeader, Cookie: loggedOutPair },
      });
      assert.equal(verifyAfterLogoutWithCachedBasic.status, 401);

      const sessionAfterLogoutWithCachedBasic = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { Authorization: basicHeader, Cookie: loggedOutPair },
      });
      assert.deepEqual(await sessionAfterLogoutWithCachedBasic.json(), {
        authRequired: true,
        authenticated: false,
      });

      // 9. Native HTML form submission (application/x-www-form-urlencoded) redirects with 303 & sanitizes next
      const badFormLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          username: "ops-user",
          password: "wrong",
          next: "/seo-review?storeId=jeminise",
        }).toString(),
      });
      assert.equal(badFormLogin.status, 303);
      assert.equal(
        badFormLogin.headers.get("location"),
        "/login?error=invalid&next=%2Fseo-review%3FstoreId%3Djeminise",
      );

      const goodFormLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          username: "ops-user",
          password: "ops-password-123",
          remember: "1",
          next: "https://evil.example/phish",
        }).toString(),
      });
      assert.equal(goodFormLogin.status, 303);
      assert.equal(goodFormLogin.headers.get("location"), "/", "Open redirect must be blocked");
      assert.ok((goodFormLogin.headers.get("set-cookie") ?? "").startsWith(`${OPERATOR_SESSION_COOKIE_NAME}=v1.`));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

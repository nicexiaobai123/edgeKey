import type { Hono } from "hono";
import { Auth } from "@auth/core";
import type { AuthConfig } from "@auth/core";

/**
 * 临时诊断：复现 /api/auth/csrf 的失败原因。
 * 仅用于排查，修复后立即删除。
 */
export function registerDebugAuthRoutes(app: Hono) {
  app.get("/api/debug/auth", async (c) => {
    const out: Record<string, unknown> = {};

    const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
    out.hasAuthSecret = Boolean(secret);
    out.authSecretLength = secret ? secret.length : 0;
    // 不泄露明文，仅给出前缀特征
    out.authSecretLooksDefault = secret === "123456";
    out.envKeys = Object.keys(process.env).filter((k) =>
      /AUTH|SECRET|NEXTAUTH|DATABASE|TURNSTILE/i.test(k),
    );

    try {
      const url = new URL(c.req.url);
      const csrfUrl = new URL("/api/auth/csrf", url.origin);

      const config = {
        basePath: "/api/auth",
        trustHost: true,
        secret,
        session: { strategy: "jwt" },
        providers: [],
      } as unknown as AuthConfig;

      const res = await Auth(new Request(csrfUrl, { headers: c.req.raw.headers }), config);
      out.authStatus = res.status;
      out.authBody = (await res.text()).slice(0, 500);
    } catch (error) {
      out.authError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      out.authStack = error instanceof Error ? error.stack?.slice(0, 1500) : undefined;
    }

    return c.json(out);
  });
}

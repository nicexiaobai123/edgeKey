import type { Hono } from "hono";

type AuthReadinessCheck = {
  code: string;
  message: string;
  blocking: boolean;
};

/**
 * 登录页依赖的自检接口。
 *
 * 背景：`/api/auth/csrf` 在服务端配置缺失时只会返回一个空响应体的 500，
 * 登录页无法据此定位问题，只能显示“登录页初始化失败”。
 * 这里显式检查登录链路的前置条件（会话密钥 / D1 绑定 / 数据库初始化），
 * 返回可以直接展示给管理员的修复建议，不包含任何密钥内容。
 */
export function registerAuthStatusRoutes(app: Hono) {
  app.get("/api/auth/status", async (c) => {
    const checks: AuthReadinessCheck[] = [];

    const secret = (process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || "").trim();
    if (!secret) {
      checks.push({
        code: "AUTH_SECRET_MISSING",
        message: "服务端未配置 AUTH_SECRET，无法签发登录会话。请在部署环境执行 `wrangler secret put AUTH_SECRET`。",
        blocking: true,
      });
    }

    const database = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!database) {
      checks.push({
        code: "D1_BINDING_MISSING",
        message: "未绑定 D1 数据库（DB），无法读取管理员账号。请检查 wrangler.jsonc 的 d1_databases 配置。",
        blocking: true,
      });
    } else {
      try {
        const table = await database
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .bind("Admin")
          .first();

        if (!table) {
          checks.push({
            code: "DATABASE_NOT_INITIALIZED",
            message: "数据库尚未初始化（缺少 Admin 表），请先执行数据库迁移。",
            blocking: true,
          });
        }
      } catch {
        checks.push({
          code: "DATABASE_UNREACHABLE",
          message: "无法读取数据库，请检查 D1 绑定与数据库状态。",
          blocking: true,
        });
      }
    }

    return c.json({
      ready: !checks.some((check) => check.blocking),
      checks,
    });
  });
}

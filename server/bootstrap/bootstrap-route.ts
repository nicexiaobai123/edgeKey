import type { Hono } from "hono";
import { MIGRATIONS, SEED_SQL } from "./sql-data";

/**
 * 一次性数据库引导接口。
 *
 * 背景：Cloudflare 的自动部署默认只执行 `wrangler deploy`，不会执行
 * package.json 里 `deploy` 脚本的迁移步骤，导致线上 D1 是空库。
 * 本接口让 Worker 自己把 prisma/migrations 与 scripts/seed.sql 应用到当前 D1。
 *
 * 安全：必须携带 BOOTSTRAP_TOKEN 环境变量对应的值（?token=xxx），
 * 否则返回 404。引导完成后请删除本文件、sql-data.ts 以及 index.ts 中的注册行。
 */
export function registerBootstrapRoutes(app: Hono) {
  app.all("/api/bootstrap", async (c) => {
    const expected = (process.env.BOOTSTRAP_TOKEN || "").trim();
    const token = (c.req.query("token") || "").trim();

    // 若配置了 BOOTSTRAP_TOKEN，则必须匹配；未配置时放行（引导完成后应删除本路由）
    if (expected && token !== expected) {
      return c.json({ error: "Not Found" }, 404);
    }

    const database = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!database) {
      return c.json({ ok: false, error: "DB binding missing" }, 500);
    }

    const results: Array<{ step: string; ok: boolean; error?: string }> = [];

    // 1. 确保迁移记录表存在（wrangler 的 d1_migrations 格式）
    try {
      await database.exec(
        `CREATE TABLE IF NOT EXISTS d1_migrations(
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           name TEXT UNIQUE,
           applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
         );`,
      );
      results.push({ step: "create d1_migrations", ok: true });
    } catch (error) {
      results.push({
        step: "create d1_migrations",
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json({ ok: false, results }, 500);
    }

    // 2. 逐条应用尚未执行过的迁移
    let applied: string[] = [];
    try {
      const rows = await database.prepare("SELECT name FROM d1_migrations").all();
      applied = (rows.results ?? []).map((r) => String((r as { name: string }).name));
    } catch {
      applied = [];
    }

    for (const migration of MIGRATIONS) {
      if (applied.includes(migration.name)) {
        results.push({ step: `skip ${migration.name}`, ok: true });
        continue;
      }

      try {
        await database.exec(migration.sql);
        await database
          .prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)")
          .bind(migration.name)
          .run();
        results.push({ step: `apply ${migration.name}`, ok: true });
      } catch (error) {
        results.push({
          step: `apply ${migration.name}`,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
        // 迁移失败即中止，避免留下半成品结构
        return c.json({ ok: false, results }, 500);
      }
    }

    // 3. 种子数据（全部语句均为 ON CONFLICT DO NOTHING，可重复执行）
    try {
      await database.exec(SEED_SQL);
      results.push({ step: "seed", ok: true });
    } catch (error) {
      results.push({
        step: "seed",
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // 4. 回读校验
    const verify: Record<string, unknown> = {};
    try {
      const tables = await database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name")
        .all();
      verify.tables = (tables.results ?? []).map((r) => String((r as { name: string }).name));
      const admin = await database.prepare('SELECT COUNT(*) AS c FROM "Admin"').first();
      verify.adminCount = Number((admin as { c: number }).c);
      const site = await database.prepare('SELECT COUNT(*) AS c FROM "SiteSetting"').first();
      verify.siteSettingCount = Number((site as { c: number }).c);
    } catch (error) {
      verify.error = error instanceof Error ? error.message : String(error);
    }

    return c.json({
      ok: results.every((r) => r.ok),
      results,
      verify,
    });
  });
}

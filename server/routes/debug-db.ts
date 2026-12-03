import type { Hono } from "hono";
import { getPrismaForD1 } from "../prisma-factory";

/**
 * 临时诊断路由：直接读取 D1，返回表清单与各表行数。
 * 用途：排查线上 "no such table" / 迁移未执行 等问题。
 * 诊断完成后应删除本文件与 index.ts 中的注册行。
 */
export function registerDebugDbRoutes(app: Hono) {
  app.get("/api/debug/db", async (c) => {
    const database = (c.env as { DB?: D1Database } | undefined)?.DB;
    if (!database) {
      return c.json({ ok: false, error: "DB binding missing" }, 500);
    }

    const result: Record<string, unknown> = {
      binding: "DB",
      databaseId: (database as unknown as { databaseId?: string }).databaseId ?? null,
    };

    // 1. 表清单
    let tables: string[] = [];
    try {
      const raw = await database
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name")
        .all();
      tables = (raw.results ?? []).map((r) => String((r as { name: string }).name));
      result.tables = tables;
      result.tableCount = tables.length;
    } catch (error) {
      result.tablesError = error instanceof Error ? error.message : String(error);
    }

    // 2. 每张表的行数
    const counts: Record<string, number | string> = {};
    for (const table of tables) {
      try {
        const row = await database.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).first();
        counts[table] = Number((row as { c: number }).c);
      } catch (error) {
        counts[table] = `ERR: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    result.rowCounts = counts;

    // 3. 迁移记录表
    try {
      const migrations = await database.prepare("SELECT name FROM d1_migrations ORDER BY id").all();
      result.appliedMigrations = (migrations.results ?? []).map((r) => String((r as { name: string }).name));
    } catch (error) {
      result.appliedMigrationsError = error instanceof Error ? error.message : String(error);
    }

    // 4. 用 Prisma 实际跑一次首页同样的查询，拿到真实堆栈
    try {
      const prisma = getPrismaForD1(database);
      const site = await prisma.siteSetting.findUnique({ where: { id: 1 } });
      result.siteSetting = site;
      const productCount = await prisma.product.count();
      result.productCount = productCount;
    } catch (error) {
      result.prismaError = error instanceof Error ? error.message : String(error);
      result.prismaStack = error instanceof Error ? error.stack?.slice(0, 2000) : undefined;
    }

    return c.json(result);
  });
}

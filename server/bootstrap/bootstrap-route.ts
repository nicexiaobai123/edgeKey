import type { Hono } from "hono";
import { MIGRATIONS, SEED_SQL } from "./sql-data";

/**
 * 一次性数据库引导接口。
 *
 * 背景：Cloudflare 自动部署只执行 `wrangler deploy`，不会执行
 * package.json 里 `deploy` 脚本的迁移步骤，导致线上 D1 是空库。
 * 本接口让 Worker 自己把 prisma/migrations 与 scripts/seed.sql 应用到当前 D1。
 *
 * 注意：不能用 database.exec()，D1 的 exec 会按换行切分语句，
 * 多行 CREATE TABLE 会被拆断。因此这里自行按分号切分，再逐条 prepare().run()，
 * 这样字符串字面量内部的换行也能原样保留（邮件模板依赖换行）。
 *
 * 引导完成后请删除本文件、sql-data.ts 以及 index.ts 中的注册行。
 */

/**
 * 按分号切分 SQL，正确跳过单引号字符串、双引号标识符、行注释与块注释。
 */
export function splitSqlStatements(input: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    const next = input[i + 1];

    if (inLineComment) {
      if (char === "\n") {
        inLineComment = false;
        current += char;
      }
      continue;
    }

    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (!inSingle && !inDouble) {
      if (char === "-" && next === "-") {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (char === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
    }

    if (char === "'" && !inDouble) {
      // '' 是转义的单引号
      if (inSingle && next === "'") {
        current += "''";
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      current += char;
      continue;
    }

    if (char === '"' && !inSingle) {
      inDouble = !inDouble;
      current += char;
      continue;
    }

    if (char === ";" && !inSingle && !inDouble) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      continue;
    }

    current += char;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);

  return statements;
}

async function runSql(database: D1Database, sql: string) {
  const statements = splitSqlStatements(sql);
  let executed = 0;
  for (const statement of statements) {
    await database.prepare(statement).run();
    executed += 1;
  }
  return executed;
}

async function handleBootstrap(c: any) {
  const expected = (process.env.BOOTSTRAP_TOKEN || "").trim();
  const token = (c.req.query("token") || "").trim();

  if (expected && token !== expected) {
    return c.json({ error: "Not Found" }, 404);
  }

  const database = (c.env as { DB?: D1Database } | undefined)?.DB;
  if (!database) {
    return c.json({ ok: false, error: "DB binding missing" }, 500);
  }

  const results: Array<{ step: string; ok: boolean; statements?: number; error?: string }> = [];

  const fail = (step: string, error: unknown) => {
    results.push({
      step,
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
    return c.json({ ok: false, results }, 500);
  };

  // 1. 迁移记录表
  try {
    await runSql(
      database,
      `CREATE TABLE IF NOT EXISTS d1_migrations(
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         name TEXT UNIQUE,
         applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
       );`,
    );
    results.push({ step: "create d1_migrations", ok: true });
  } catch (error) {
    return fail("create d1_migrations", error);
  }

  // 2. 已应用清单
  let applied: string[] = [];
  try {
    const rows = await database.prepare("SELECT name FROM d1_migrations").all();
    applied = (rows.results ?? []).map((r: { name: string }) => String(r.name));
  } catch {
    applied = [];
  }

  // 3. 逐条应用迁移
  for (const migration of MIGRATIONS) {
    if (applied.includes(migration.name)) {
      results.push({ step: `skip ${migration.name}`, ok: true });
      continue;
    }
    try {
      const count = await runSql(database, migration.sql);
      await database
        .prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)")
        .bind(migration.name)
        .run();
      results.push({ step: `apply ${migration.name}`, ok: true, statements: count });
    } catch (error) {
      return fail(`apply ${migration.name}`, error);
    }
  }

  // 4. 种子数据
  try {
    const count = await runSql(database, SEED_SQL);
    results.push({ step: "seed", ok: true, statements: count });
  } catch (error) {
    results.push({
      step: "seed",
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  }

  // 5. 回读校验
  const verify: Record<string, unknown> = {};
  try {
    const tables = await database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
      .all();
    verify.tables = (tables.results ?? []).map((r: { name: string }) => String(r.name));
    const admin = await database.prepare('SELECT COUNT(*) AS c FROM "Admin"').first();
    verify.adminCount = Number((admin as { c: number }).c);
    const site = await database.prepare('SELECT COUNT(*) AS c FROM "SiteSetting"').first();
    verify.siteSettingCount = Number((site as { c: number }).c);
  } catch (error) {
    verify.error = error instanceof Error ? error.message : String(error);
  }

  return c.json({ ok: results.every((r) => r.ok), results, verify });
}

export function registerBootstrapRoutes(app: Hono) {
  app.all("/api/bootstrap", async (c) => {
    try {
      return await handleBootstrap(c);
    } catch (error) {
      return c.json(
        {
          ok: false,
          fatal: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          stack: error instanceof Error ? error.stack?.slice(0, 1500) : undefined,
        },
        500,
      );
    }
  });
}

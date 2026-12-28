import Database from "better-sqlite3";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CURRENT_SCHEMA_VERSION, runMigrations } from "../store/migrations/index.js";

const temporaryDirectories: string[] = [];

/** 最小 v5+ 形态 recipe_book：v19/v22 的重算迁移需要（recomputeAllergenTags）。 */
function createLegacyRecipeBook(db: Database.Database): void {
  db.exec(`CREATE TABLE recipe_book (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL,
    ingredients_json TEXT NOT NULL, optional_ingredients_json TEXT NOT NULL DEFAULT '[]',
    cookware_json TEXT NOT NULL, active_minutes INTEGER NOT NULL, total_minutes INTEGER NOT NULL,
    steps_json TEXT NOT NULL, low_energy_swap TEXT, updated_at TEXT NOT NULL,
    vegetables_json TEXT NOT NULL DEFAULT '[]', staples_json TEXT NOT NULL DEFAULT '[]', primary_protein TEXT,
    allergen_tags_json TEXT
  )`);
}

/** v8+ 形态的 meal_plans 与 v1 形态的 weekly_plans（真实旧库都有；v25 起对其加 dining_members_json）。 */
function createLegacyPlanTables(db: Database.Database): void {
  db.exec(`CREATE TABLE meal_plans (
    user_id TEXT NOT NULL,
    start_date TEXT NOT NULL,
    days_json TEXT NOT NULL DEFAULT '[]',
    target TEXT,
    goal TEXT,
    constraints_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, start_date)
  )`);
  db.exec(`CREATE TABLE weekly_plans (
    user_id TEXT NOT NULL,
    week_start_date TEXT NOT NULL,
    days_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, week_start_date)
  )`);
}

/** v17 形态的 agent_traces（真实 v17+ 库都有；v20 会重建它放宽 entry CHECK）。 */
function createLegacyAgentTraces(db: Database.Database, checkEntries = "'web','tui','eval'"): void {
  db.exec(`CREATE TABLE agent_traces (
    trace_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    operation_id TEXT,
    session_id TEXT,
    entry TEXT NOT NULL CHECK(entry IN (${checkEntries})),
    status TEXT NOT NULL CHECK(status IN
      ('running','ok','verification_required','failed','timeout','budget_exceeded','interrupted')),
    error_kind TEXT,
    started_at INTEGER NOT NULL,
    duration_ms INTEGER,
    first_token_ms INTEGER,
    attempts INTEGER NOT NULL DEFAULT 1,
    final_model TEXT,
    llm_calls INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    tool_errors INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    cost_usd REAL
  )`);
  db.exec(`CREATE TABLE agent_trace_spans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trace_id TEXT NOT NULL REFERENCES agent_traces(trace_id) ON DELETE CASCADE,
    attempt INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('llm','tool','retry','fallback','abort')),
    name TEXT,
    started_at INTEGER NOT NULL,
    duration_ms INTEGER,
    status TEXT,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER
  )`);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

// 含文件库迁移与备份复制，慢速 Windows runner 上单独放宽超时
describe("SQLite 版本化迁移", { timeout: 15_000 }, () => {
  it("新数据库逐版本迁移并写入 user_version", () => {
    const db = new Database(":memory:");
    const result = runMigrations(db, ":memory:");
    expect(result).toMatchObject({ from: 0, to: CURRENT_SCHEMA_VERSION });
    expect(db.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
    expect((db.pragma("table_info(kitchen_profiles)") as { name: string }[]).map((column) => column.name))
      .toEqual(expect.arrayContaining(["has_microwave", "has_rice_cooker"]));
    expect((db.pragma("table_info(meal_logs)") as { name: string }[]).map((column) => column.name)).toContain("deleted_at");
    expect((db.pragma("table_info(weekly_plan_day_status)") as { name: string }[]).map((column) => column.name))
      .toEqual(expect.arrayContaining(["user_id", "week_start_date", "date", "recipe_id", "completed_at"]));
    expect((db.pragma("table_info(web_write_operations)") as { name: string }[]).map((column) => column.name))
      .toEqual(expect.arrayContaining(["user_id", "route", "operation_id", "request_hash", "result_json"]));
    expect((db.pragma("table_info(chat_operations)") as { name: string }[]).map((column) => column.name))
      .toEqual(expect.arrayContaining(["user_id", "operation_id", "message_hash", "state", "terminal_event_json"]));
    db.close();
  });

  it("迁移后再次打开不报错：CURRENT_SCHEMA_VERSION 与最后一条迁移一致", () => {
    const db = new Database(":memory:");
    runMigrations(db, ":memory:");
    expect(db.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
    expect(runMigrations(db, ":memory:")).toEqual({ from: CURRENT_SCHEMA_VERSION, to: CURRENT_SCHEMA_VERSION });
    db.close();
  });

  it("已有文件升级前生成同目录备份", () => {
    const directory = mkdtempSync(join(tmpdir(), "diet-agent-migration-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "diet.sqlite");
    const db = new Database(path);
    runMigrations(db, path);
    db.pragma("user_version = 2");
    const result = runMigrations(db, path);

    expect(result.from).toBe(2);
    expect(result.to).toBe(CURRENT_SCHEMA_VERSION);
    expect(result.backupPath).toBeTruthy();
    expect(existsSync(result.backupPath!)).toBe(true);
    expect(readdirSync(directory).some((name) => name.includes(`v2-to-v${CURRENT_SCHEMA_VERSION}`))).toBe(true);
    const backup = new Database(result.backupPath!, { readonly: true });
    const integrity = backup.pragma("integrity_check", { simple: true });
    const backupVersion = backup.pragma("user_version", { simple: true });
    backup.close();
    expect(integrity).toBe("ok");
    expect(backupVersion).toBe(2);
    db.close();
  });

  it("v18 重算存量菜谱过敏原标签，消除反向子串误报", () => {
    const db = new Database(":memory:");
    db.pragma("user_version = 17");
    createLegacyAgentTraces(db);
    createLegacyPlanTables(db);
    // 手工建 v17 形态的 recipe_book 并插入一条带旧规则误报（葱→小麦、糖→牛奶）的记录
    db.exec(`CREATE TABLE recipe_book (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL,
      ingredients_json TEXT NOT NULL, optional_ingredients_json TEXT NOT NULL DEFAULT '[]',
      cookware_json TEXT NOT NULL, active_minutes INTEGER NOT NULL, total_minutes INTEGER NOT NULL,
      steps_json TEXT NOT NULL, low_energy_swap TEXT, updated_at TEXT NOT NULL
    )`);
    db.prepare(`INSERT INTO recipe_book (id, name, mode, ingredients_json, cookware_json, active_minutes, total_minutes, steps_json, updated_at)
      VALUES ('r1', '葱花炒蛋', 'quick', '["鸡蛋","葱","糖"]', '[]', 5, 10, '[]', 'x')`).run();
    db.exec("ALTER TABLE recipe_book ADD COLUMN vegetables_json TEXT NOT NULL DEFAULT '[]'");
    db.exec("ALTER TABLE recipe_book ADD COLUMN staples_json TEXT NOT NULL DEFAULT '[]'");
    db.exec("ALTER TABLE recipe_book ADD COLUMN primary_protein TEXT");
    db.exec("ALTER TABLE recipe_book ADD COLUMN allergen_tags_json TEXT");

    const result = runMigrations(db, ":memory:");
    expect(result.to).toBe(CURRENT_SCHEMA_VERSION);
    const row = db.prepare("SELECT allergen_tags_json FROM recipe_book WHERE id = 'r1'").get() as { allergen_tags_json: string };
    const tags = JSON.parse(row.allergen_tags_json);
    expect(tags).toEqual(["egg"]); // 葱≠小麦、糖≠牛奶，只剩鸡蛋
    db.close();
  });

  it("v19 分类表新增咖喱块后重算存量过敏原标签", () => {
    const db = new Database(":memory:");
    db.pragma("user_version = 18");
    createLegacyAgentTraces(db);
    createLegacyPlanTables(db);
    // 手工建 v18 形态的 recipe_book 并插入一条含咖喱块的记录（v18 时解析不出过敏原）
    db.exec(`CREATE TABLE recipe_book (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL,
      ingredients_json TEXT NOT NULL, optional_ingredients_json TEXT NOT NULL DEFAULT '[]',
      cookware_json TEXT NOT NULL, active_minutes INTEGER NOT NULL, total_minutes INTEGER NOT NULL,
      steps_json TEXT NOT NULL, low_energy_swap TEXT, updated_at TEXT NOT NULL
    )`);
    db.prepare(`INSERT INTO recipe_book (id, name, mode, ingredients_json, cookware_json, active_minutes, total_minutes, steps_json, updated_at)
      VALUES ('r1', '咖喱鸡块', 'quick', '["鸡腿","咖喱块","土豆"]', '[]', 10, 25, '[]', 'x')`).run();
    db.exec("ALTER TABLE recipe_book ADD COLUMN vegetables_json TEXT NOT NULL DEFAULT '[]'");
    db.exec("ALTER TABLE recipe_book ADD COLUMN staples_json TEXT NOT NULL DEFAULT '[]'");
    db.exec("ALTER TABLE recipe_book ADD COLUMN primary_protein TEXT");
    db.exec("ALTER TABLE recipe_book ADD COLUMN allergen_tags_json TEXT");

    const result = runMigrations(db, ":memory:");
    expect(result.to).toBe(CURRENT_SCHEMA_VERSION);
    const row = db.prepare("SELECT allergen_tags_json FROM recipe_book WHERE id = 'r1'").get() as { allergen_tags_json: string };
    // 咖喱块以面粉为基底：小麦/麸质补上；牛奶品牌非必含，不标
    expect(JSON.parse(row.allergen_tags_json)).toEqual(["gluten", "wheat"]);
    db.close();
  });

  it("v20 agent_traces 的 entry 增加 bench 类型，重建后保留既有行", () => {
    const db = new Database(":memory:");
    db.pragma("user_version = 19");
    createLegacyRecipeBook(db);
    // 手工建 v17/v19 形态的 agent_traces（旧 CHECK 只有 web/tui/eval）并插入一条既有记录
    createLegacyAgentTraces(db);
    createLegacyPlanTables(db);
    db.prepare(`INSERT INTO agent_traces (trace_id, user_id, entry, status, started_at, attempts)
      VALUES ('t1', 'u1', 'web', 'ok', 123, 1)`).run();
    // 旧 CHECK 下 bench 会被拒绝——迁移要放开的就是这条约束
    expect(() => db.prepare(`INSERT INTO agent_traces (trace_id, user_id, entry, status, started_at, attempts)
      VALUES ('t2', 'u1', 'bench', 'ok', 124, 1)`).run()).toThrow();

    const result = runMigrations(db, ":memory:");
    expect(result.to).toBe(CURRENT_SCHEMA_VERSION);
    // 既有行保留
    const legacy = db.prepare("SELECT entry, status FROM agent_traces WHERE trace_id = 't1'").get();
    expect(legacy).toEqual({ entry: "web", status: "ok" });
    // 新 CHECK 允许 bench
    db.prepare(`INSERT INTO agent_traces (trace_id, user_id, entry, status, started_at, attempts)
      VALUES ('t3', 'u1', 'bench', 'ok', 125, 1)`).run();
    expect(db.prepare("SELECT COUNT(*) AS count FROM agent_traces").get()).toEqual({ count: 2 });
    db.close();
  });

  it("v21 agent_trace_spans 的 kind 增加 claimed_unsaved，重建后保留既有行", () => {
    const db = new Database(":memory:");
    db.pragma("user_version = 20");
    createLegacyRecipeBook(db);
    createLegacyAgentTraces(db);
    createLegacyPlanTables(db);
    db.prepare(`INSERT INTO agent_traces (trace_id, user_id, entry, status, started_at, attempts)
      VALUES ('t1', 'u1', 'web', 'ok', 123, 1)`).run();
    db.prepare(`INSERT INTO agent_trace_spans (trace_id, attempt, kind, name, started_at)
      VALUES ('t1', 1, 'llm', 'deepseek-flash', 124)`).run();
    expect(() => db.prepare(`INSERT INTO agent_trace_spans (trace_id, attempt, kind, name, started_at)
      VALUES ('t1', 1, 'claimed_unsaved', 'log_meal', 125)`).run()).toThrow();

    const result = runMigrations(db, ":memory:");
    expect(result.to).toBe(CURRENT_SCHEMA_VERSION);
    expect(db.prepare("SELECT COUNT(*) AS count FROM agent_trace_spans WHERE kind = 'llm'").get())
      .toEqual({ count: 1 });
    db.prepare(`INSERT INTO agent_trace_spans (trace_id, attempt, kind, name, started_at)
      VALUES ('t1', 1, 'claimed_unsaved', 'log_meal', 126)`).run();
    expect(db.prepare("SELECT COUNT(*) AS count FROM agent_trace_spans").get()).toEqual({ count: 2 });
    db.close();
  });

  it("v25 家庭多人模式：建 household_members、计划/任务状态加用餐成员列、dismissed 警告回填 dismiss 人", () => {
    const db = new Database(":memory:");
    runMigrations(db, ":memory:");
    // 回退到 v24 再造旧数据（dismissed 警告没有 dismissedByMemberId 字段），随后只跑 v25
    db.pragma("user_version = 24");
    db.prepare(`INSERT INTO user_recipes (user_id, id, name, mode, ingredients_json, cookware_json,
      active_minutes, total_minutes, steps_json, dismissed_allergen_warnings_json, created_at, updated_at)
      VALUES ('u1', 'r1', '家常虾滑', 'quick', '["虾滑"]', '[]', 10, 20, '[]',
        '[{"ingredient":"虾","definitionId":"def_x","allergens":["shellfish"],"possibleAllergens":[],"dismissedAt":"2026-01-01T00:00:00.000Z"}]',
        'x', 'x')`).run();
    db.prepare(`INSERT INTO user_recipes (user_id, id, name, mode, ingredients_json, cookware_json,
      active_minutes, total_minutes, steps_json, dismissed_allergen_warnings_json, created_at, updated_at)
      VALUES ('u1', 'r2', '无警告菜', 'quick', '["鸡蛋"]', '[]', 5, 10, '[]', '[]', 'x', 'x')`).run();

    const result = runMigrations(db, ":memory:");
    expect(result).toMatchObject({ from: 24, to: CURRENT_SCHEMA_VERSION });
    // household_members 表 + 同账号成员名唯一约束
    expect((db.pragma("table_info(household_members)") as { name: string }[]).map((c) => c.name))
      .toEqual(expect.arrayContaining(["user_id", "member_id", "name", "allergies_json",
        "avoid_foods_json", "preferences_json", "notes", "created_at", "updated_at"]));
    db.prepare("INSERT INTO household_members (user_id, member_id, name, created_at, updated_at) VALUES ('u1', 'm1', '小明', 'x', 'x')").run();
    expect(() => db.prepare("INSERT INTO household_members (user_id, member_id, name, created_at, updated_at) VALUES ('u1', 'm2', '小明', 'x', 'x')").run()).toThrow();
    db.prepare("INSERT INTO household_members (user_id, member_id, name, created_at, updated_at) VALUES ('u2', 'm3', '小明', 'x', 'x')").run(); // 跨用户不受限
    // 用餐成员列（NULL=仅"我"）
    for (const table of ["meal_plans", "weekly_plans", "task_states"]) {
      expect((db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name)).toContain("dining_members_json");
    }
    // 旧 dismissed 警告回填 dismissedByMemberId=self；无警告行不受影响
    const row = db.prepare("SELECT dismissed_allergen_warnings_json FROM user_recipes WHERE id = 'r1'").get() as { dismissed_allergen_warnings_json: string };
    expect(JSON.parse(row.dismissed_allergen_warnings_json)).toEqual([{
      ingredient: "虾", definitionId: "def_x", allergens: ["shellfish"], possibleAllergens: [],
      confirmedByMemberIds: ["self"], dismissedAt: "2026-01-01T00:00:00.000Z",
    }]);
    // 幂等：重复跑 v25 不重复加字段
    db.pragma("user_version = 24");
    runMigrations(db, ":memory:");
    const again = db.prepare("SELECT dismissed_allergen_warnings_json FROM user_recipes WHERE id = 'r1'").get() as { dismissed_allergen_warnings_json: string };
    expect(JSON.parse(again.dismissed_allergen_warnings_json)).toHaveLength(1);
    db.close();
  });

  it("备份保留按文件名时间戳排序，不按 mtime（copyFileSync 保留源 mtime，mtime 全相同）", () => {
    const directory = mkdtempSync(join(tmpdir(), "diet-agent-prune-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "diet.sqlite");
    // 4 份假备份：文件名时间戳 01→04 递增，mtime 故意完全反序（名字最老的 mtime 最新）
    const stamps = ["2026-01-01T01-00-00-000Z", "2026-02-02T02-00-00-000Z", "2026-03-03T03-00-00-000Z", "2026-04-04T04-00-00-000Z"];
    stamps.forEach((stamp, index) => {
      const backup = join(directory, `diet.v24-to-v25.${stamp}.bak.sqlite`);
      writeFileSync(backup, "x");
      utimesSync(backup, new Date(2026, 11, 31 - index), new Date(2026, 11, 31 - index));
    });
    const db = new Database(path);
    runMigrations(db, path); // 空库：无应用表不生成新备份，但 prune 会执行

    const remaining = readdirSync(directory).filter((name) => name.includes(".bak"));
    expect(remaining).toHaveLength(3); // 保留文件名最新的 3 份
    expect(remaining.some((name) => name.includes(stamps[0]))).toBe(false); // 名字最老的（mtime 却最新）被清理
    for (const kept of stamps.slice(1)) {
      expect(remaining.some((name) => name.includes(kept))).toBe(true);
    }
    db.close();
  });

  it("v26 重算存量菜谱（含用户菜谱）的派生字段：加工品词形换到独立条目", () => {
    const db = new Database(":memory:");
    runMigrations(db, ":memory:");
    db.pragma("user_version = 25");
    // v25 形态的存量：番茄酱菜在旧分类表下派生 ingredientIds 含 tomato
    db.prepare(`INSERT INTO recipe_book (id, name, mode, ingredients_json, optional_ingredients_json, cookware_json,
      active_minutes, total_minutes, steps_json, ingredient_ids_json, allergen_tags_json, updated_at)
      VALUES ('r_ketchup', '茄汁鸡', 'quick', '["鸡肉","番茄酱"]', '[]', '[]', 10, 20, '[]', '["chicken","tomato"]', '[]', 'x')`).run();
    db.prepare(`INSERT INTO user_recipes (user_id, id, name, mode, ingredients_json, cookware_json,
      active_minutes, total_minutes, steps_json, ingredient_ids_json, allergen_tags_json, created_at, updated_at)
      VALUES ('u1', 'r_mine', '家常沙茶牛肉', 'quick', '["牛肉","沙茶酱"]', '[]', 10, 20, '[]', '[]', '[]', 'x', 'x')`).run();

    const result = runMigrations(db, ":memory:");
    expect(result).toMatchObject({ from: 25, to: CURRENT_SCHEMA_VERSION });
    const book = db.prepare("SELECT ingredient_ids_json, allergen_tags_json FROM recipe_book WHERE id = 'r_ketchup'").get() as Record<string, string>;
    // 番茄酱 → 独立条目 tomato_paste；沙茶酱 → shellfish/fish/peanut
    expect(JSON.parse(book.ingredient_ids_json)).toContain("tomato_paste");
    expect(JSON.parse(book.ingredient_ids_json)).not.toContain("tomato");
    const mine = db.prepare("SELECT allergen_tags_json FROM user_recipes WHERE user_id = 'u1' AND id = 'r_mine'").get() as Record<string, string>;
    expect(JSON.parse(mine.allergen_tags_json)).toEqual(expect.arrayContaining(["shellfish", "fish", "peanut"]));
    db.close();
  });

  it("v27 连写食材拆分：存量串拆开回写 + 派生重算", () => {
    const db = new Database(":memory:");
    runMigrations(db, ":memory:");
    db.pragma("user_version = 26");
    db.prepare(`INSERT INTO recipe_book (id, name, mode, ingredients_json, optional_ingredients_json, cookware_json,
      active_minutes, total_minutes, steps_json, ingredient_ids_json, allergen_tags_json, updated_at)
      VALUES ('r_joined', '家常小炒', 'quick', '["鸡肉、青椒", "酱油，盐"]', '[]', '[]', 10, 20, '[]', '[]', '[]', 'x')`).run();

    const result = runMigrations(db, ":memory:");
    expect(result).toMatchObject({ from: 26, to: CURRENT_SCHEMA_VERSION });
    const row = db.prepare("SELECT ingredients_json FROM recipe_book WHERE id = 'r_joined'").get() as { ingredients_json: string };
    expect(JSON.parse(row.ingredients_json)).toEqual(["鸡肉", "青椒", "酱油", "盐"]);
    db.close();
  });

  it("v28 存量菜谱重算水产类过敏原标签", () => {
    const db = new Database(":memory:");
    runMigrations(db, ":memory:");
    db.pragma("user_version = 27");
    db.prepare(`INSERT INTO recipe_book (id, name, mode, ingredients_json, optional_ingredients_json, cookware_json,
      active_minutes, total_minutes, steps_json, ingredient_ids_json, allergen_tags_json, updated_at)
      VALUES ('r_fish', '清蒸鳜鱼', 'quick', '["鳜鱼"]', '[]', '[]', 10, 20, '[]', '[]', '[]', 'x')`).run();

    expect(runMigrations(db, ":memory:")).toMatchObject({ from: 27, to: CURRENT_SCHEMA_VERSION });
    const row = db.prepare("SELECT allergen_tags_json FROM recipe_book WHERE id = 'r_fish'").get() as { allergen_tags_json: string };
    expect(JSON.parse(row.allergen_tags_json)).toEqual(["fish"]);
    db.close();
  });

  it("拒绝打开比应用更新的数据库", () => {
    const db = new Database(":memory:");
    db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    expect(() => runMigrations(db, ":memory:")).toThrow("高于当前支持版本");
    db.close();
  });
});

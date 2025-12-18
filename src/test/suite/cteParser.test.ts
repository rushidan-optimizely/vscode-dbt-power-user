import * as assert from "assert";
import { CteParser } from "../../services/cteParser";

suite("CteParser Test Suite", () => {
  test("findCtes should find single CTE", () => {
    const sql = `
      WITH cte1 AS (
        SELECT 1
      )
      SELECT * FROM cte1
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 1);
    assert.strictEqual(ctes[0].name, "cte1");
  });

  test("findCtes should find multiple CTEs", () => {
    const sql = `
      WITH cte1 AS (
        SELECT 1
      ),
      cte2 AS (
        SELECT 2
      )
      SELECT * FROM cte1
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 2);
    assert.strictEqual(ctes[0].name, "cte1");
    assert.strictEqual(ctes[1].name, "cte2");
  });

  test("findCtes should handle nested parentheses", () => {
    const sql = `
      WITH cte1 AS (
        SELECT * FROM (SELECT 1)
      )
      SELECT * FROM cte1
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 1);
    assert.strictEqual(ctes[0].name, "cte1");
    assert.ok(ctes[0].body.includes("(SELECT 1)"));
  });

  test("resolveDependencies should resolve direct dependency", () => {
    const sql = `
      WITH cte1 AS (SELECT 1)
      SELECT * FROM cte1
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    const deps = parser.resolveDependencies("SELECT * FROM cte1", ctes);
    assert.strictEqual(deps.length, 1);
    assert.strictEqual(deps[0].name, "cte1");
  });

  test("resolveDependencies should resolve recursive dependency", () => {
    const sql = `
      WITH cte1 AS (SELECT 1),
      cte2 AS (SELECT * FROM cte1)
      SELECT * FROM cte2
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    const deps = parser.resolveDependencies("SELECT * FROM cte2", ctes);
    assert.strictEqual(deps.length, 2);
    assert.strictEqual(deps[0].name, "cte1");
    assert.strictEqual(deps[1].name, "cte2");
  });

  test("resolveDependencies should handle quoted identifiers", () => {
    const sql = `
      WITH "my-cte" AS (SELECT 1)
      SELECT * FROM "my-cte"
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 1);
    assert.strictEqual(ctes[0].name, "my-cte");

    const deps = parser.resolveDependencies('SELECT * FROM "my-cte"', ctes);
    assert.strictEqual(deps.length, 1);
    assert.strictEqual(deps[0].name, "my-cte");
  });
});

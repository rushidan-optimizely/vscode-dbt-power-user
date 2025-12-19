import * as assert from "assert";
import { CteParser } from "../../services/cteParser";

describe("CteParser Test Suite", () => {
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

  test("findCtes should ignore CTEs in comments", () => {
    const sql = `
      /*
      WITH commented_cte AS (
        SELECT 1
      )
      */
      -- WITH another_commented_cte AS (SELECT 1)
      WITH real_cte AS (
        SELECT 1
      )
      SELECT * FROM real_cte
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 1);
    assert.strictEqual(ctes[0].name, "real_cte");
  });

  test("findCtes should ignore CTEs in string literals", () => {
    const sql = `
      SELECT '
      WITH fake_cte AS (
        SELECT 1
      )
      '
      FROM dual
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 0);
  });

  test("findCtes should handle Jinja templates correctly", () => {
    const sql = `
      WITH cte1 AS (
        SELECT * FROM {{ ref('my_model') }}
      )
      SELECT * FROM cte1
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 1);
    assert.strictEqual(ctes[0].name, "cte1");
    assert.ok(ctes[0].body.includes("{{ ref('my_model') }}"));
  });

  test("findCtes should handle multiple WITH blocks", () => {
    const sql = `
      WITH cte1 AS (
        SELECT 1
      )
      SELECT * FROM cte1;

      WITH cte2 AS (
        SELECT 2
      )
      SELECT * FROM cte2
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 2);
    assert.strictEqual(ctes[0].name, "cte1");
    assert.strictEqual(ctes[1].name, "cte2");
  });

  test("findCtes should handle mixed content (comments, strings, jinja)", () => {
    const sql = `
      -- Start of query
      WITH cte1 AS (
        SELECT 'some string with ) parenthesis' as col1,
        {{ dbt_utils.star(ref('source')) }}
      ),
      /* Multi-line comment
         WITH ignored_cte AS (...)
      */
      cte2 AS (
        SELECT * FROM cte1
      )
      SELECT * FROM cte2
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 2);
    assert.strictEqual(ctes[0].name, "cte1");
    assert.strictEqual(ctes[1].name, "cte2");
    assert.ok(ctes[0].body.includes("'some string with ) parenthesis'"));
  });

  test("findCtes should handle rogue lines between CTEs", () => {
    const sql = `
      WITH cte1 AS (
        SELECT 1
      ),

      SELECT * FROM cte1

      cte2 AS (
        SELECT 2
      )
      SELECT * FROM cte2
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 2);
    assert.strictEqual(ctes[0].name, "cte1");
    assert.strictEqual(ctes[1].name, "cte2");
  });

  test("findCtes should ignore column aliases that look like CTEs", () => {
    const sql = `
      SELECT * FROM unnest([1,2]) AS t(a, b)
    `;
    const parser = new CteParser();
    const ctes = parser.findCtes(sql);
    assert.strictEqual(ctes.length, 0);
  });
});

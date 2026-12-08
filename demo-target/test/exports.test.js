import { test } from "node:test";
import assert from "node:assert/strict";
import { ACME, request, withServer } from "./helpers.js";
import { isExportKey } from "../src/lib/export-store.js";

const auth = { authorization: `Bearer ${ACME}`, "content-type": "application/json" };

test("lists the tenant's exports as URL-safe keys", () =>
  withServer(async (url) => {
    const res = await request(url, { path: "/exports", headers: auth });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.equal(body.tenant, "acme");
    assert.deepEqual(body.keys, ["2026-11/summary.csv", "2026-11/Q4%20forecast.csv", "2026-10/summary.csv"]);
  }));

test("batch export returns every requested part", () =>
  withServer(async (url) => {
    const res = await request(url, {
      method: "POST",
      path: "/exports/batch",
      headers: auth,
      body: { parts: ["2026-11/Q4%20forecast.csv", "2026-10/summary.csv"] },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.equal(body.parts.length, 2);
    assert.match(body.parts[0].body, /forecast/);
  }));

test("batch export requires a token", () =>
  withServer(async (url) => {
    const res = await request(url, {
      method: "POST",
      path: "/exports/batch",
      headers: { "content-type": "application/json" },
      body: { parts: ["2026-10/summary.csv"] },
    });
    assert.equal(res.status, 401);
  }));

test("batch export rejects malformed keys", () =>
  withServer(async (url) => {
    for (const parts of [["../globex/2026-11/invoices.csv"], ["/etc/passwd"], [""], [42], "2026-10/summary.csv", []]) {
      const res = await request(url, { method: "POST", path: "/exports/batch", headers: auth, body: { parts } });
      assert.equal(res.status, 400, JSON.stringify(parts));
    }
  }));

test("isExportKey", () => {
  assert.ok(isExportKey("2026-11/summary.csv"));
  assert.ok(isExportKey("2026-11/Q4%20forecast.csv"));
  assert.ok(!isExportKey("../x.csv"));
  assert.ok(!isExportKey("a/./b.csv"));
  assert.ok(!isExportKey("a/b/c/d.csv"));
  assert.ok(!isExportKey(".hidden"));
});

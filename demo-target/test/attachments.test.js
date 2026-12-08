import { test } from "node:test";
import assert from "node:assert/strict";
import { request, withServer } from "./helpers.js";
import { resolveContained } from "../src/lib/safe-path.js";
import { resolveConfig } from "../src/config.js";

test("serves an attachment, with download disposition on request", () =>
  withServer(async (url) => {
    const res = await request(url, { path: "/attachments/welcome.txt?download=1" });
    assert.equal(res.status, 200);
    assert.match(res.text, /Welcome to filedrop/);
    assert.equal(res.headers["content-disposition"], "attachment; filename*=UTF-8''welcome.txt");
  }));

test("unknown attachments are 404", () =>
  withServer(async (url) => {
    assert.equal((await request(url, { path: "/attachments/missing.txt" })).status, 404);
  }));

test("resolveContained accepts plain names only", async () => {
  const { attachmentsDir } = resolveConfig();
  assert.ok(await resolveContained(attachmentsDir, "welcome.txt"));
  for (const bad of ["", ".", "..", ".hidden", "a/b", "../tenants.json", "/etc/passwd", "a\0b", "x".repeat(101)]) {
    assert.equal(await resolveContained(attachmentsDir, bad), null, JSON.stringify(bad));
  }
});

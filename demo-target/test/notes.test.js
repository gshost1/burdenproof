import { test } from "node:test";
import assert from "node:assert/strict";
import { ACME, request, withServer } from "./helpers.js";

const auth = { authorization: `Bearer ${ACME}`, "content-type": "application/json" };

test("healthz", () =>
  withServer(async (url) => {
    const res = await request(url, { path: "/healthz" });
    assert.deepEqual(JSON.parse(res.text), { ok: true });
  }));

test("create and list notes per tenant", () =>
  withServer(async (url) => {
    const created = await request(url, { method: "POST", path: "/api/notes", headers: auth, body: { title: "Standup", body: "ship exports" } });
    assert.equal(created.status, 201);
    const list = JSON.parse((await request(url, { path: "/api/notes", headers: auth })).text);
    assert.equal(list.notes.length, 1);
    const other = await request(url, { path: "/api/notes", headers: { authorization: "Bearer globex-demo-token-0002" } });
    assert.equal(JSON.parse(other.text).notes.length, 0);
  }));

test("notes reject bad input and missing auth", () =>
  withServer(async (url) => {
    assert.equal((await request(url, { method: "POST", path: "/api/notes", headers: auth, body: { title: "" } })).status, 400);
    assert.equal((await request(url, { method: "POST", path: "/api/notes", headers: auth, body: "{not json" })).status, 400);
    assert.equal(
      (await request(url, { method: "POST", path: "/api/notes", headers: { authorization: `Bearer ${ACME}` }, body: "{}" })).status,
      415,
    );
    assert.equal((await request(url, { path: "/api/notes" })).status, 401);
    assert.equal((await request(url, { method: "DELETE", path: "/api/notes" })).status, 405);
    assert.equal((await request(url, { path: "/nope" })).status, 404);
  }));

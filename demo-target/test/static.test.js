import { test } from "node:test";
import assert from "node:assert/strict";
import { request, withServer } from "./helpers.js";

test("serves index.html by default", () =>
  withServer(async (url) => {
    const res = await request(url, { path: "/static/" });
    assert.equal(res.status, 200);
    assert.match(res.headers["content-type"], /text\/html/);
    assert.match(res.text, /filedrop/);
  }));

test("serves nested assets with a content type", () =>
  withServer(async (url) => {
    const res = await request(url, { path: "/static/app.css" });
    assert.equal(res.status, 200);
    assert.match(res.headers["content-type"], /text\/css/);
  }));

test("refuses paths that resolve outside the public root", () =>
  withServer(async (url) => {
    for (const path of ["/static/..%2F..%2Fsrc%2Fserver.js", "/static/..%2Ftenants.json", "/static/%2Fetc%2Fpasswd"]) {
      const res = await request(url, { path });
      assert.equal(res.status, 403, path);
    }
  }));

test("404 for missing files and 400 for bad encoding", () =>
  withServer(async (url) => {
    assert.equal((await request(url, { path: "/static/nope.js" })).status, 404);
    assert.equal((await request(url, { path: "/static/%E0%A4%A" })).status, 400);
  }));

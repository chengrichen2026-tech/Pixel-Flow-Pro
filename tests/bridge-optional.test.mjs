import assert from "node:assert/strict";
import test from "node:test";

test("Bridge probing is optional and only selects SQLite when it reports ready", async () => {
  const { probeBridge, localMode, storageBackend } = await import("../src/storage/bridge-client.ts");
  assert.equal(localMode, false);
  assert.equal(storageBackend, "indexeddb");
  const response = ready => ({ ok: true, json: async () => ({ ready }) });
  assert.equal(await probeBridge(async () => response(true), true), true);
  assert.equal(await probeBridge(async () => response(false), true), false);
  assert.equal(await probeBridge(async () => { throw new Error("offline"); }, true), false);
});

import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
const data = mkdtempSync(path.join(tmpdir(), "lh-extraction-route-"));
process.env.LH_DATA_DIR = data;
process.env.LH_AUTH_FILE = path.join(data, "auth.json");
after(() => rmSync(data, {recursive: true}));
const { POST } = await import("../app/api/graph/coverage/extract/route.ts");
const { beginTurn, endTurn, stores } = await import("../src/server/index.ts");
const post = (body: unknown) => POST(new Request("http://localhost/api/graph/coverage/extract", {method: "POST", body: JSON.stringify(body)}));
test("resume route rejects invalid/missing chats and protects an active teaching turn", async () => {
 for (const body of [null, [], {}, {chatId: 4}, "chat"]) assert.equal((await post(body)).status, 400);
 assert.equal((await post({chatId: "missing"})).status, 404);
 const chat = stores.chatStore.createChat("Protected extraction fixture");
 try {
  assert.equal(beginTurn(chat.id), true);
  const response = await post({chatId: chat.id});
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /active turn/);
 } finally { endTurn(chat.id); stores.chatStore.deleteChat(chat.id); }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { filterSlashCommands, parseSlashCommand, type SlashContext } from "../src/core/slash-commands";

const context: SlashContext = { kind: "teach", busy: false, hasPlan: true, hasPendingQuestion: false, nextReady: false, retryable: false };
test("recognises only known commands at the beginning, preserving arguments", () => {
 assert.equal(parseSlashCommand("/"), null);
 assert.equal(parseSlashCommand("//plan"), null);
 assert.equal(parseSlashCommand("a /plan"), null);
 assert.equal(parseSlashCommand("/unknown stuff"), null);
 assert.deepEqual(parseSlashCommand("/skip calculus")?.args, "calculus");
 assert.equal(parseSlashCommand("/commands")?.command.name, "help");
});
test("filters by prefix and availability", () => {
 assert.ok(filterSlashCommands("/", context).some(c => c.name === "plan"));
 assert.deepEqual(filterSlashCommands("/pla", context).map(c => c.name), ["plan"]);
 assert.deepEqual(filterSlashCommands("//", context), []);
 assert.ok(!filterSlashCommands("/", { ...context, hasPlan: false }).some(c => c.name === "plan"));
 assert.ok(!filterSlashCommands("/", { ...context, hasPendingQuestion: true }).some(c => c.name === "next"));
 assert.ok(!filterSlashCommands("/", { ...context, kind: "practice" }).some(c => c.name === "next"));
 assert.ok(filterSlashCommands("/", { ...context, kind: "practice", nextReady: true }).some(c => c.name === "next"));
});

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
test("availability follows session state without blocking navigation commands", () => {
 assert.ok(filterSlashCommands("/", { ...context, kind: "practice" }).some(c => c.name === "export"));
 assert.ok(!filterSlashCommands("/", { ...context, busy: true }).some(c => c.name === "recap"));
 assert.ok(filterSlashCommands("/", { ...context, busy: true }).some(c => c.name === "stop"));
 assert.ok(filterSlashCommands("/", { ...context, hasPendingQuestion: true }).some(c => c.name === "hint"));
 assert.ok(!filterSlashCommands("/", { ...context, concluded: true }).some(c => c.name === "next"));
 assert.ok(!filterSlashCommands("/", { ...context, kind: "notes", isNotes: true }).some(c => c.name === "next"));
 assert.ok(!filterSlashCommands("/", { ...context, coursesLoaded: false }).some(c => c.name === "notes"));
 assert.ok(!filterSlashCommands("/", { ...context, canSend: false }).some(c => c.name === "skip"));
 assert.ok(filterSlashCommands("/", { ...context, canSend: false }).some(c => c.name === "help"));
 assert.ok(filterSlashCommands("/", context).some(c => c.name === "end"));
 assert.ok(!filterSlashCommands("/", { ...context, kind: "practice" }).some(c => c.name === "end"));
 assert.ok(!filterSlashCommands("/", { ...context, kind: "notes", isNotes: true }).some(c => c.name === "end"));
 assert.ok(!filterSlashCommands("/", { ...context, concluded: true }).some(c => c.name === "end"));
 assert.deepEqual(parseSlashCommand("/EXPLAIN multiple\nlines")?.args, "multiple\nlines");
 assert.deepEqual(filterSlashCommands("/plan ", context), []);
});

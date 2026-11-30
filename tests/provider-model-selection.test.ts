import assert from "node:assert/strict";
import { test } from "node:test";
import { availableModelProviders, modelForProvider, providerModels } from "../src/core/model-selection.ts";
import type { ModelCatalogEntry } from "../src/core/contracts/models.ts";
const models = [
	{ provider: "copilot", id: "auto" },
	{ provider: "chatgpt", id: "shared" },
	{ provider: "copilot", id: "shared" },
] as ModelCatalogEntry[];
test("provider filtering never leaks duplicate ids across providers and preserves Auto", () => {
	assert.deepEqual(availableModelProviders(models), ["copilot", "chatgpt"]);
	assert.deepEqual(providerModels(models, "copilot").map((m) => m.id), ["auto", "shared"]);
	assert.equal(modelForProvider(models, "copilot")?.id, "auto");
	assert.equal(modelForProvider(models, "copilot", "shared")?.id, "shared");
	assert.equal(modelForProvider(models, "copilot", "removed")?.id, "auto");
	assert.equal(modelForProvider(models, "disconnected"), undefined);
	assert.deepEqual(availableModelProviders([]), []);
});

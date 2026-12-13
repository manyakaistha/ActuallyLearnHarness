/**
 * Tests for Illustrator (Visual maker) settings: schema sanitization,
 * strong/vision model resolution, PUT body validation, compose helper,
 * and AgentSection SSR rendering.
 */

import React from "react";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { AgentSection, composeVisualSetting } from "../components/settings/agent-section.tsx";
import {
	FACTORY_SETTINGS,
	resolveModelSpec,
	resolveRoleSpec,
	resolveSettings,
	sanitizeUserSettings,
	type AgentSettings,
	type UserSettings,
} from "../src/core/index.ts";
import { parseAgentSettingsBody, SETTINGS_SECTIONS } from "../src/server/settings-body.ts";

describe("Illustrator (agent.visual) settings — sanitization and defaults", () => {
	it("defaults to { preferStrongModel: false, themeAwareSvg: true, pythonAnimations: true }", () => {
		const expected = {
			preferStrongModel: false,
			themeAwareSvg: true,
			pythonAnimations: true,
		};
		assert.deepEqual(FACTORY_SETTINGS.agent.visual, expected);
		assert.deepEqual(resolveSettings(null).agent.visual, expected);
		assert.deepEqual(resolveSettings({ version: 1, agent: {} }).agent.visual, expected);
	});

	it("sanitizeUserSettings keeps valid agent.visual booleans and drops invalid ones individually", () => {
		const valid = sanitizeUserSettings({
			version: 1,
			agent: {
				visual: {
					preferStrongModel: true,
					themeAwareSvg: false,
					pythonAnimations: false,
				},
			},
		});
		assert.deepEqual(valid?.agent?.visual, {
			preferStrongModel: true,
			themeAwareSvg: false,
			pythonAnimations: false,
		});

		const mixed = sanitizeUserSettings({
			version: 1,
			agent: {
				visual: {
					preferStrongModel: "yes",
					themeAwareSvg: false,
					pythonAnimations: 1,
				},
			},
		});
		assert.deepEqual(mixed?.agent?.visual, { themeAwareSvg: false });

		const resolved = resolveSettings(mixed);
		assert.deepEqual(resolved.agent.visual, {
			preferStrongModel: false,
			themeAwareSvg: false,
			pythonAnimations: true,
		});

		const nonObject = sanitizeUserSettings({ version: 1, agent: { visual: "strong" } });
		assert.equal(nonObject?.agent?.visual, undefined);
	});
});

describe("visualMaker model resolution with agent.visual.preferStrongModel", () => {
	const strongSlot = { model: { provider: "anthropic", id: "claude-opus-4-6" }, thinkingLevel: "high" as const };
	const visionSlot = { model: { provider: "openai", id: "gpt-4.1-mini" }, thinkingLevel: "low" as const };

	it("routes visualMaker to vision by default when preferStrongModel is false or absent", () => {
		const record: UserSettings = {
			version: 1,
			models: { strong: strongSlot, vision: visionSlot },
		};
		assert.deepEqual(resolveRoleSpec("visualMaker", record), {
			provider: "openai",
			id: "gpt-4.1-mini",
			thinkingLevel: "low",
		});
		assert.deepEqual(resolveSettings(record).agent.models.visualMaker, {
			provider: "openai",
			id: "gpt-4.1-mini",
			thinkingLevel: "low",
		});
	});

	it("routes visualMaker to models.strong when preferStrongModel is true and no role override is pinned", () => {
		const record: UserSettings = {
			version: 1,
			models: { strong: strongSlot, vision: visionSlot },
			agent: { visual: { preferStrongModel: true } },
		};
		assert.deepEqual(resolveRoleSpec("visualMaker", record), {
			provider: "anthropic",
			id: "claude-opus-4-6",
			thinkingLevel: "high",
		});
		assert.deepEqual(resolveSettings(record).agent.models.visualMaker, {
			provider: "anthropic",
			id: "claude-opus-4-6",
			thinkingLevel: "high",
		});
	});

	it("falls back to vision when preferStrongModel is true but models.strong is unset", () => {
		const record: UserSettings = {
			version: 1,
			models: { vision: visionSlot },
			agent: { visual: { preferStrongModel: true } },
		};
		assert.deepEqual(resolveRoleSpec("visualMaker", record), {
			provider: "openai",
			id: "gpt-4.1-mini",
			thinkingLevel: "low",
		});
	});

	it("explicit agent.models.visualMaker override still wins over preferStrongModel: true", () => {
		const record: UserSettings = {
			version: 1,
			models: { strong: strongSlot, vision: visionSlot },
			agent: {
				visual: { preferStrongModel: true },
				models: {
					visualMaker: {
						model: { provider: "google", id: "gemini-2.5-pro" },
						thinkingLevel: "medium",
					},
				},
			},
		};
		assert.deepEqual(resolveRoleSpec("visualMaker", record), {
			provider: "google",
			id: "gemini-2.5-pro",
			thinkingLevel: "medium",
		});
		assert.deepEqual(resolveSettings(record).agent.models.visualMaker, {
			provider: "google",
			id: "gemini-2.5-pro",
			thinkingLevel: "medium",
		});

		// Thinking-only override still rides the strong slot when preferStrongModel is true.
		assert.deepEqual(
			resolveModelSpec("visualMaker", { thinkingLevel: "max" }, { strong: strongSlot, vision: visionSlot }, { preferStrongModel: true }),
			{ provider: "anthropic", id: "claude-opus-4-6", thinkingLevel: "max" },
		);
	});
});

describe("parseAgentSettingsBody — agent.visual validation and round-trip", () => {
	it("accepts valid agent.visual booleans and merges cleanly without dropping sibling agent settings", () => {
		const input: AgentSettings = {
			workerRequestConcurrency: 4,
			models: { researcher: { model: { provider: "openrouter", id: "qwen/qwen3.8-flash" } } },
			tools: { research: false, visual: true },
			prompts: { "system-prompt.md": true },
			search: { engine: "tavily" },
			graphTools: { enabled: false },
			visual: {
				preferStrongModel: true,
				themeAwareSvg: false,
				pythonAnimations: true,
			},
		};
		const parsed = parseAgentSettingsBody(input);
		assert.equal(parsed.ok, true);
		if (parsed.ok) {
			assert.deepEqual(parsed.settings, input);
			const sanitized = sanitizeUserSettings({ version: 1, agent: parsed.settings });
			assert.deepEqual(sanitized?.agent, input);
		}

		const viaSectionMap = SETTINGS_SECTIONS.agent({ visual: { preferStrongModel: true } });
		assert.deepEqual(viaSectionMap, { ok: true, settings: { visual: { preferStrongModel: true } } });

		const emptyVisual = parseAgentSettingsBody({ visual: {} });
		assert.deepEqual(emptyVisual, { ok: true, settings: { visual: {} } });
	});

	it("rejects non-object visual and non-boolean visual fields cleanly", () => {
		for (const bad of [null, "on", 123, true, []]) {
			const res = parseAgentSettingsBody({ visual: bad });
			assert.equal(res.ok, false, String(bad));
			if (!res.ok) assert.match(res.error, /visual must be an object/);
		}

		for (const field of ["preferStrongModel", "themeAwareSvg", "pythonAnimations"] as const) {
			for (const badValue of ["true", "false", 1, 0, null, {}, []]) {
				const res = parseAgentSettingsBody({ visual: { [field]: badValue } });
				assert.equal(res.ok, false, `${field}=${String(badValue)}`);
				if (!res.ok) assert.match(res.error, new RegExp(`visual\\.${field} must be a boolean`));
			}
		}
	});
});

describe("AgentSection Illustrator UI helpers and SSR", () => {
	it("composeVisualSetting updates one flag while preserving sibling agent and visual settings", () => {
		const before: AgentSettings = {
			workerRequestConcurrency: 6,
			tools: { demo: false },
			graphTools: { enabled: true },
			visual: { preferStrongModel: true, themeAwareSvg: false },
		};
		const next = composeVisualSetting(before, "pythonAnimations", false);
		assert.deepEqual(next, {
			workerRequestConcurrency: 6,
			tools: { demo: false },
			graphTools: { enabled: true },
			visual: { preferStrongModel: true, themeAwareSvg: false, pythonAnimations: false },
		});
		assert.equal(before.visual?.pythonAnimations, undefined, "input object not mutated");
	});

	it("renders Illustrator (Visual maker) toggles and runtime capability pills in SSR", () => {
		const html = renderToStaticMarkup(
			React.createElement(
				InteractionLayersProvider,
				null,
				React.createElement(AgentSection, {
					agent: { visual: { preferStrongModel: true, themeAwareSvg: false, pythonAnimations: true } },
					models: undefined,
					graph: undefined,
					compaction: undefined,
					onSectionChange: () => true,
					onModelsChange: () => {},
					onCompactionChange: () => true,
				}),
			),
		);
		assert.ok(html.includes('data-testid="group-illustrator"'));
		assert.ok(html.includes("Illustrator (Visual maker)"));
		assert.ok(html.includes("Use Strong model for Illustrator"));
		assert.ok(html.includes("Theme-integrated vector SVGs"));
		assert.ok(html.includes("Python animations (Matplotlib / Manim)"));
		assert.ok(html.includes('data-testid="toggle-use-strong-model-for-illustrator"'));
		assert.ok(html.includes('data-testid="toggle-theme-integrated-vector-svgs"'));
		assert.ok(html.includes('data-testid="toggle-python-animations-matplotlib-manim-"'));
		for (const pill of ["Python 3", "Matplotlib", "FFmpeg", "Manim"]) {
			assert.ok(html.includes(pill), pill);
		}
	});
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Resvg } from "@resvg/resvg-js";
import {
	BUILTIN_THEMES,
	DARK_VISUAL_PALETTE,
	DEFAULT_THEME,
	DEFAULT_VISUAL_FONT_MONO,
	DEFAULT_VISUAL_FONT_SANS,
	formatSvgThemePromptGuide,
	isThemeAwareVisual,
	LIGHT_VISUAL_PALETTE,
	paletteFromTheme,
	prepareSvgForRaster,
	resolveThemeSvg,
	resolveVisualThemeTokens,
	usesThemeTokens,
	VISUAL_THEME_TOKEN_MAP,
	type VisualThemePalette,
} from "../src/core/index.ts";

describe("visual palettes & paletteFromTheme", () => {
	it("provides sensible light and dark default palettes", () => {
		assert.equal(LIGHT_VISUAL_PALETTE.mode, "light");
		assert.equal(DARK_VISUAL_PALETTE.mode, "dark");
		assert.notEqual(LIGHT_VISUAL_PALETTE.background, DARK_VISUAL_PALETTE.background);
		assert.notEqual(LIGHT_VISUAL_PALETTE.text, DARK_VISUAL_PALETTE.text);
		for (const p of [LIGHT_VISUAL_PALETTE, DARK_VISUAL_PALETTE]) {
			for (const key of ["background", "surface", "border", "text", "textMuted", "accent", "success", "warning", "error", "code"] as const) {
				assert.match(p[key], /^#[0-9a-fA-F]{6}$/, `${p.mode}.${key}`);
			}
		}
	});

	it("derives exact colors from a LearnHarness Theme and applies overrides", () => {
		const latte = BUILTIN_THEMES.find((t) => t.id === "catppuccin-latte")!;
		const base = paletteFromTheme(latte);
		assert.deepEqual(base, {
			mode: "light",
			background: latte.colors.background,
			surface: latte.colors.surface,
			border: latte.colors.border,
			text: latte.colors.text,
			textMuted: latte.colors.textMuted,
			accent: latte.colors.accent,
			success: latte.colors.success,
			warning: latte.colors.warning,
			error: latte.colors.error,
			code: latte.colors.code,
		});

		const overridden = paletteFromTheme(DEFAULT_THEME, {
			background: "#101010",
			colors: { accent: "#38bdf8", text: "#f8fafc" },
		});
		assert.equal(overridden.mode, "dark");
		assert.equal(overridden.background, "#101010");
		assert.equal(overridden.accent, "#38bdf8");
		assert.equal(overridden.text, "#f8fafc");
		assert.equal(overridden.surface, DEFAULT_THEME.colors.surface);

		const nullBg = paletteFromTheme(DEFAULT_THEME, { background: null });
		assert.equal(nullBg.background, DEFAULT_THEME.colors.background);
	});
});

describe("VISUAL_THEME_TOKEN_MAP", () => {
	it("maps all canonical --lh-* tokens and standard LearnHarness CSS variables", () => {
		const expectedTokens = [
			"--lh-bg",
			"--lh-surface",
			"--lh-card",
			"--lh-border",
			"--lh-fg",
			"--lh-text",
			"--lh-muted",
			"--lh-accent",
			"--lh-success",
			"--lh-warning",
			"--lh-error",
			"--lh-code",
			"--lh-font",
			"--lh-font-mono",
			"--background",
			"--card",
			"--foreground",
			"--muted-foreground",
			"--border",
			"--font-prose",
			"--font-mono",
		];
		for (const token of expectedTokens) {
			assert.equal(typeof VISUAL_THEME_TOKEN_MAP[token], "function", `missing ${token}`);
		}

		const palette: VisualThemePalette = {
			...DARK_VISUAL_PALETTE,
			fontSans: undefined,
			fontMono: undefined,
		};
		const resolved = resolveVisualThemeTokens(palette);
		assert.equal(resolved["--lh-bg"], palette.background);
		assert.equal(resolved["--lh-surface"], palette.surface);
		assert.equal(resolved["--lh-card"], palette.surface);
		assert.equal(resolved["--lh-border"], palette.border);
		assert.equal(resolved["--lh-fg"], palette.text);
		assert.equal(resolved["--lh-text"], palette.text);
		assert.equal(resolved["--lh-muted"], palette.textMuted);
		assert.equal(resolved["--lh-accent"], palette.accent);
		assert.equal(resolved["--lh-success"], palette.success);
		assert.equal(resolved["--lh-warning"], palette.warning);
		assert.equal(resolved["--lh-error"], palette.error);
		assert.equal(resolved["--lh-code"], palette.code);
		assert.equal(resolved["--lh-font"], DEFAULT_VISUAL_FONT_SANS);
		assert.equal(resolved["--lh-font-mono"], DEFAULT_VISUAL_FONT_MONO);
		assert.equal(resolved["--background"], palette.background);
		assert.equal(resolved["--card"], palette.surface);
		assert.equal(resolved["--foreground"], palette.text);
		assert.equal(resolved["--muted-foreground"], palette.textMuted);
		assert.equal(resolved["--border"], palette.border);
		assert.equal(resolved["--font-prose"], DEFAULT_VISUAL_FONT_SANS);
		assert.equal(resolved["--font-mono"], DEFAULT_VISUAL_FONT_MONO);

		const customFonts = resolveVisualThemeTokens({
			...palette,
			fontSans: '"Source Sans 3", sans-serif',
			fontMono: '"JetBrains Mono", monospace',
		});
		assert.equal(customFonts["--lh-font"], '"Source Sans 3", sans-serif');
		assert.equal(customFonts["--font-prose"], '"Source Sans 3", sans-serif');
		assert.equal(customFonts["--lh-font-mono"], '"JetBrains Mono", monospace');
		assert.equal(customFonts["--font-mono"], '"JetBrains Mono", monospace');
	});
});

describe("usesThemeTokens & isThemeAwareVisual", () => {
	it("detects --lh-* tokens, standard color tokens, and data-theme-aware on <svg>", () => {
		assert.equal(usesThemeTokens('<svg><rect fill="var(--lh-surface)"/></svg>'), true);
		assert.equal(usesThemeTokens('<svg><style>.a{stroke:var( --lh-accent , #00f )}</style></svg>'), true);
		assert.equal(usesThemeTokens('<svg><rect fill="var(--background)"/></svg>'), true);
		assert.equal(usesThemeTokens('<svg><rect fill="var(--card)"/></svg>'), true);
		assert.equal(usesThemeTokens('<svg><text fill="var(--foreground)">hi</text></svg>'), true);
		assert.equal(usesThemeTokens('<svg><text fill="var(--muted-foreground)">hi</text></svg>'), true);
		assert.equal(usesThemeTokens('<svg><line stroke="var(--border)"/></svg>'), true);
		assert.equal(usesThemeTokens('<svg width="10" data-theme-aware="true"></svg>'), true);
		assert.equal(usesThemeTokens("<svg data-theme-aware='true'/>"), true);

		// Non-matching cases
		assert.equal(usesThemeTokens(""), false);
		assert.equal(usesThemeTokens('<svg><rect fill="#ffffff"/></svg>'), false);
		assert.equal(usesThemeTokens('<svg><rect fill="var(--card-foreground)"/></svg>'), false);
		assert.equal(usesThemeTokens('<svg><text font-family="var(--font-prose)">hi</text></svg>'), false);
		assert.equal(usesThemeTokens('<svg data-theme-aware="false"><rect data-theme-aware="true"/></svg>'), false);
		assert.equal(usesThemeTokens('<!-- <svg data-theme-aware="true"> var(--lh-bg) --><svg><rect fill="#000"/></svg>'), false);
	});

	it("marks annotated photos non-theme-aware even when svg/flag are present", () => {
		assert.equal(
			isThemeAwareVisual({
				image: { mimeType: "image/png", data: "AAAA" },
				themeAware: true,
				svg: '<svg data-theme-aware="true"><rect fill="var(--lh-accent)"/></svg>',
			}),
			false,
		);
		assert.equal(isThemeAwareVisual({ themeAware: true, svg: '<svg><rect fill="#fff"/></svg>' }), true);
		assert.equal(isThemeAwareVisual({ svg: '<svg><rect fill="var(--lh-bg)"/></svg>' }), true);
		assert.equal(isThemeAwareVisual({ svg: '<svg><rect fill="#ffffff"/></svg>' }), false);
	});
});

describe("resolveThemeSvg", () => {
	const latte = paletteFromTheme(BUILTIN_THEMES.find((t) => t.id === "catppuccin-latte")!);

	it("replaces var(--token) and var(--token, fallback) across attributes, inline style, and <style>", () => {
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">
  <style><![CDATA[
    .box { fill: var(--lh-card, #fff); stroke: var( --lh-border ); }
    .lbl { fill: var(--foreground); font-family: var(--lh-font-mono); }
  ]]></style>
  <rect class="box" width="200" height="100"/>
  <circle cx="50" cy="50" r="20" fill="var(--lh-accent, rgb(0, 120, 255))" stroke="var(--lh-success, rgba(0, 0, 0, 0.5))"/>
  <path d="M0 0 L10 10" style="stroke: var(--lh-error, var(--unknown, #f00)); color: var(--lh-muted);"/>
  <text x="10" y="20" font-family="var(--font-prose)" fill="var(--lh-code)">var(--lh-bg)</text>
</svg>`;
		const out = resolveThemeSvg(svg, latte);
		assert.match(out, new RegExp(`fill: ${latte.surface};`));
		assert.match(out, new RegExp(`stroke: ${latte.border};`));
		assert.match(out, new RegExp(`fill: ${latte.text};`));
		assert.match(out, new RegExp(`fill="${latte.accent}"`));
		assert.match(out, new RegExp(`stroke="${latte.success}"`));
		assert.match(out, new RegExp(`stroke: ${latte.error}; color: ${latte.textMuted};`));
		assert.match(out, new RegExp(`fill="${latte.code}"`));
		assert.match(out, /font-family="system-ui, -apple-system, sans-serif"/);
		// Does not mutate <text> inner content
		assert.ok(out.includes(">var(--lh-bg)<"));
	});

	it("preserves unknown CSS variables and data:image base64 URIs without corruption", () => {
		const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
		const dataUri = `data:image/png;base64,${b64}`;
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
  <style>.u { fill: var(--foo, #abc); background: url("${dataUri}"); stroke: var(--bar, var(--lh-accent)); }</style>
  <image href="${dataUri}" width="10" height="10"/>
  <rect fill="var(--unknown-only)" stroke="var(--unknown-rgba, rgba(1, 2, 3, 0.4))"/>
</svg>`;
		const out = resolveThemeSvg(svg, latte);
		assert.ok(out.includes(`href="${dataUri}"`));
		assert.ok(out.includes(`url("${dataUri}")`));
		assert.ok(out.includes("fill: var(--foo, #abc);"));
		assert.ok(out.includes(`stroke: var(--bar, ${latte.accent});`));
		assert.ok(out.includes('fill="var(--unknown-only)"'));
		assert.ok(out.includes('stroke="var(--unknown-rgba, rgba(1, 2, 3, 0.4))"'));
	});

	it("escapes quotes safely when custom font stacks include quotes inside XML attributes", () => {
		const quotedPalette: VisualThemePalette = {
			...DARK_VISUAL_PALETTE,
			fontSans: '"Source Sans 3", system-ui, sans-serif',
		};
		const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text font-family="var(--lh-font)" style="font-family: var(--lh-font)">Hi</text></svg>';
		const out = resolveThemeSvg(svg, quotedPalette);
		assert.ok(out.includes('font-family="&quot;Source Sans 3&quot;, system-ui, sans-serif"'));
		assert.ok(out.includes('style="font-family: &quot;Source Sans 3&quot;, system-ui, sans-serif"'));
	});
});

describe("prepareSvgForRaster", () => {
	it("resolves tokens, replaces currentColor in styles/color attrs, and chooses surface vs #ffffff backdrop", () => {
		const themeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" data-theme-aware="true">
  <style>.edge { stroke: currentColor; }</style>
  <rect width="120" height="60" fill="var(--lh-surface)"/>
  <circle cx="30" cy="30" r="14" fill="var(--lh-accent)" stroke="currentcolor"/>
  <text x="60" y="36" fill="currentColor" aria-label="uses currentColor">currentColor</text>
</svg>`;
		const prepared = prepareSvgForRaster(themeSvg, DARK_VISUAL_PALETTE);
		assert.equal(prepared.background, DARK_VISUAL_PALETTE.surface);
		assert.ok(prepared.svg.includes(`stroke: ${DARK_VISUAL_PALETTE.text};`));
		assert.ok(prepared.svg.includes(`fill="${DARK_VISUAL_PALETTE.surface}"`));
		assert.ok(prepared.svg.includes(`fill="${DARK_VISUAL_PALETTE.accent}"`));
		assert.ok(prepared.svg.includes(`stroke="${DARK_VISUAL_PALETTE.text}"`));
		assert.ok(prepared.svg.includes(`fill="${DARK_VISUAL_PALETTE.text}"`));
		assert.ok(prepared.svg.includes('aria-label="uses currentColor"'));
		assert.ok(prepared.svg.includes(">currentColor<"));

		// Rasterizes cleanly via @resvg/resvg-js
		const png = new Resvg(prepared.svg, {
			fitTo: { mode: "width", value: 120 },
			background: prepared.background,
		}).render().asPng();
		assert.equal(Buffer.from(png).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

		const staticSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50" fill="#eeeeee"/><path d="M0 0 L10 10" stroke="currentColor"/></svg>';
		const staticPrepared = prepareSvgForRaster(staticSvg, DARK_VISUAL_PALETTE);
		assert.equal(staticPrepared.background, "#ffffff");
		assert.ok(staticPrepared.svg.includes(`stroke="${DARK_VISUAL_PALETTE.text}"`));
	});
});

describe("formatSvgThemePromptGuide", () => {
	it("documents all --lh-* tokens and optionally includes active palette values", () => {
		const baseGuide = formatSvgThemePromptGuide();
		for (const token of ["--lh-bg", "--lh-surface", "--lh-card", "--lh-border", "--lh-fg", "--lh-text", "--lh-muted", "--lh-accent", "--lh-success", "--lh-warning", "--lh-error", "--lh-code", "--lh-font", "--lh-font-mono"]) {
			assert.ok(baseGuide.includes(token), `guide missing ${token}`);
		}
		assert.ok(baseGuide.includes('data-theme-aware="true"'));

		const paletteGuide = formatSvgThemePromptGuide(DARK_VISUAL_PALETTE);
		assert.ok(paletteGuide.includes(DARK_VISUAL_PALETTE.background));
		assert.ok(paletteGuide.includes(DARK_VISUAL_PALETTE.accent));
		assert.ok(paletteGuide.includes("dark"));
	});
});

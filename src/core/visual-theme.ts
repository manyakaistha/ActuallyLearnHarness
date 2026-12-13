/**
 * Semantic SVG visual-theme palette, token map, and pure SVG variable resolver.
 *
 * Pure and browser-safe: shared by the client transcript renderer, the
 * Illustrator / visual-maker prompt builder, and the headless `@resvg/resvg-js`
 * rasterizer without Node built-ins, fs, or DOM dependencies.
 */

import type { Theme, ThemeColors } from "./themes.ts";

export interface VisualThemePalette {
	mode: "dark" | "light";
	background: string;
	surface: string;
	border: string;
	text: string;
	textMuted: string;
	accent: string;
	success: string;
	warning: string;
	error: string;
	code: string;
	fontSans?: string;
	fontMono?: string;
}

export const DEFAULT_VISUAL_FONT_SANS = "system-ui, -apple-system, sans-serif";
export const DEFAULT_VISUAL_FONT_MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

export const LIGHT_VISUAL_PALETTE: VisualThemePalette = {
	mode: "light",
	background: "#ffffff",
	surface: "#f8fafc",
	border: "#cbd5e1",
	text: "#0f172a",
	textMuted: "#475569",
	accent: "#2563eb",
	success: "#16a34a",
	warning: "#d97706",
	error: "#dc2626",
	code: "#0f172a",
	fontSans: DEFAULT_VISUAL_FONT_SANS,
	fontMono: DEFAULT_VISUAL_FONT_MONO,
};

export const DARK_VISUAL_PALETTE: VisualThemePalette = {
	mode: "dark",
	background: "#141414",
	surface: "#1c1c1c",
	border: "#434343",
	text: "#e6e6e6",
	textMuted: "#8d8d8d",
	accent: "#60a5fa",
	success: "#22c55e",
	warning: "#f59e0b",
	error: "#ef4444",
	code: "#e6e6e6",
	fontSans: DEFAULT_VISUAL_FONT_SANS,
	fontMono: DEFAULT_VISUAL_FONT_MONO,
};

function pickColor(value: string | null | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Derive a `VisualThemePalette` from a LearnHarness `Theme` plus optional overrides. */
export function paletteFromTheme(
	theme: Theme,
	overrides?: { background?: string | null; colors?: Partial<ThemeColors> },
): VisualThemePalette {
	const c = theme.colors;
	const oc = overrides?.colors;
	return {
		mode: theme.mode,
		background: pickColor(oc?.background) ?? pickColor(overrides?.background) ?? c.background,
		surface: pickColor(oc?.surface) ?? c.surface,
		border: pickColor(oc?.border) ?? c.border,
		text: pickColor(oc?.text) ?? c.text,
		textMuted: pickColor(oc?.textMuted) ?? c.textMuted,
		accent: pickColor(oc?.accent) ?? c.accent,
		success: pickColor(oc?.success) ?? c.success,
		warning: pickColor(oc?.warning) ?? c.warning,
		error: pickColor(oc?.error) ?? c.error,
		code: pickColor(oc?.code) ?? c.code,
	};
}

export type VisualThemeTokenResolver = (palette: VisualThemePalette) => string;

/** Canonical `--lh-*` figure tokens plus standard LearnHarness CSS variables. */
export const VISUAL_THEME_TOKEN_MAP: Readonly<Record<string, VisualThemeTokenResolver>> = {
	"--lh-bg": (p) => p.background,
	"--lh-surface": (p) => p.surface,
	"--lh-card": (p) => p.surface,
	"--lh-border": (p) => p.border,
	"--lh-fg": (p) => p.text,
	"--lh-text": (p) => p.text,
	"--lh-muted": (p) => p.textMuted,
	"--lh-accent": (p) => p.accent,
	"--lh-success": (p) => p.success,
	"--lh-warning": (p) => p.warning,
	"--lh-error": (p) => p.error,
	"--lh-code": (p) => p.code,
	"--lh-font": (p) => p.fontSans ?? DEFAULT_VISUAL_FONT_SANS,
	"--lh-font-mono": (p) => p.fontMono ?? DEFAULT_VISUAL_FONT_MONO,
	"--background": (p) => p.background,
	"--card": (p) => p.surface,
	"--foreground": (p) => p.text,
	"--muted-foreground": (p) => p.textMuted,
	"--border": (p) => p.border,
	"--font-prose": (p) => p.fontSans ?? DEFAULT_VISUAL_FONT_SANS,
	"--font-mono": (p) => p.fontMono ?? DEFAULT_VISUAL_FONT_MONO,
};

/** Resolve every token in `VISUAL_THEME_TOKEN_MAP` into a flat CSS-var record. */
export function resolveVisualThemeTokens(palette: VisualThemePalette): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [token, resolve] of Object.entries(VISUAL_THEME_TOKEN_MAP)) {
		out[token] = resolve(palette);
	}
	return out;
}

const DATA_URI_RE = /^data:[a-zA-Z0-9/+.-]+(?:;[a-zA-Z0-9=.-]+)*,[^\s"')<>]*/;
const XML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
const SVG_OPEN_TAG_RE = /<svg(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/i;
const DATA_THEME_AWARE_ATTR_RE = /(?:^|\s)data-theme-aware\s*=\s*(?:"true"|'true')(?=\s|\/|$)/i;
const THEME_TOKEN_VAR_RE =
	/\b[vV][aA][rR]\(\s*(?:--lh-[a-zA-Z0-9_-]+|--(?:foreground|background|card|muted-foreground|border))(?=\s*[,)])/;

/**
 * Return true when an SVG references any `var(--lh-...)` or standard color token
 * (`--foreground`, `--background`, `--card`, `--muted-foreground`, `--border`),
 * or declares `data-theme-aware="true"` on the `<svg>` element.
 */
export function usesThemeTokens(svg: string): boolean {
	if (!svg) return false;
	const withoutComments = svg.replace(XML_COMMENT_RE, "");
	const svgTagMatch = SVG_OPEN_TAG_RE.exec(withoutComments);
	if (svgTagMatch?.[1] && DATA_THEME_AWARE_ATTR_RE.test(svgTagMatch[1])) {
		return true;
	}
	// Strip data: URIs before scanning for CSS var() references.
	const scrubbed = withoutComments.replace(/data:[a-zA-Z0-9/+.-]+(?:;[a-zA-Z0-9=.-]+)*,[^\s"')<>]*/g, "");
	return THEME_TOKEN_VAR_RE.test(scrubbed);
}

/**
 * Determine whether a rendered visual result should adapt to the active theme.
 * Annotated photos (`result.image` present) are never themed.
 */
export function isThemeAwareVisual(result: { svg?: string; themeAware?: boolean; image?: unknown }): boolean {
	if (result.image) return false;
	if (result.themeAware === true) return true;
	return usesThemeTokens(result.svg ?? "");
}

function isIdentChar(ch: string | undefined): boolean {
	return ch !== undefined && /[a-zA-Z0-9_-]/.test(ch);
}

/**
 * Resolve known CSS `var(--token)` and `var(--token, fallback)` calls in a CSS
 * property value or stylesheet block, preserving nested parentheses, `data:` URIs,
 * CSS comments, and unknown custom properties.
 */
function resolveCssVars(css: string, tokens: Record<string, string>, insideCssStrings: boolean): string {
	let out = "";
	let i = 0;

	while (i < css.length) {
		// Preserve data: URIs verbatim (e.g. url(data:image/png;base64,...)).
		if (css.startsWith("data:", i)) {
			const dataMatch = DATA_URI_RE.exec(css.slice(i));
			if (dataMatch) {
				out += dataMatch[0];
				i += dataMatch[0].length;
				continue;
			}
		}

		// Preserve CSS comments verbatim when scanning stylesheets.
		if (css[i] === "/" && css[i + 1] === "*") {
			const end = css.indexOf("*/", i + 2);
			const endIdx = end === -1 ? css.length : end + 2;
			out += css.slice(i, endIdx);
			i = endIdx;
			continue;
		}

		// In stylesheet text, preserve quoted CSS string literals (except resolving data: is already skipped).
		if (insideCssStrings && (css[i] === '"' || css[i] === "'")) {
			const quote = css[i]!;
			let j = i + 1;
			while (j < css.length && css[j] !== quote) {
				if (css[j] === "\\") j += 2;
				else j += 1;
			}
			const endIdx = j < css.length ? j + 1 : css.length;
			out += css.slice(i, endIdx);
			i = endIdx;
			continue;
		}

		// Match `var(` case-insensitively at an identifier boundary.
		if (
			(css[i] === "v" || css[i] === "V") &&
			css.slice(i, i + 4).toLowerCase() === "var(" &&
			!isIdentChar(i > 0 ? css[i - 1] : undefined)
		) {
			const parsed = parseBalancedVarCall(css, i + 4);
			if (parsed) {
				const { tokenName, fallback, endIdx } = parsed;
				if (Object.hasOwn(tokens, tokenName)) {
					out += tokens[tokenName]!;
				} else if (fallback !== undefined) {
					const resolvedFallback = resolveCssVars(fallback, tokens, true);
					out += `var(${tokenName}, ${resolvedFallback})`;
				} else {
					out += css.slice(i, endIdx);
				}
				i = endIdx;
				continue;
			}
		}

		out += css[i]!;
		i += 1;
	}

	return out;
}

function parseBalancedVarCall(
	css: string,
	contentStart: number,
): { tokenName: string; fallback: string | undefined; endIdx: number } | null {
	let depth = 1;
	let commaIdx = -1;
	let i = contentStart;

	while (i < css.length && depth > 0) {
		const ch = css[i]!;
		if (ch === '"' || ch === "'") {
			i += 1;
			while (i < css.length && css[i] !== ch) {
				if (css[i] === "\\") i += 2;
				else i += 1;
			}
			i += 1;
			continue;
		}
		if (ch === "(") {
			depth += 1;
		} else if (ch === ")") {
			depth -= 1;
			if (depth === 0) break;
		} else if (ch === "," && depth === 1 && commaIdx === -1) {
			commaIdx = i;
		}
		i += 1;
	}

	if (depth !== 0) return null;

	const rawToken = commaIdx === -1 ? css.slice(contentStart, i) : css.slice(contentStart, commaIdx);
	const tokenName = rawToken.trim();
	if (!tokenName.startsWith("--")) return null;

	const fallback = commaIdx === -1 ? undefined : css.slice(commaIdx + 1, i).trim();
	return { tokenName, fallback, endIdx: i + 1 };
}

function escapeAttrQuotes(value: string, quote: string): string {
	if (quote === '"') return value.replaceAll('"', "&quot;");
	if (quote === "'") return value.replaceAll("'", "&#39;");
	return value;
}

const SVG_TOKEN_OR_STYLE_RE =
	/<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<\?[\s\S]*?(?:\?>|$)|(<style(?:\s+(?:[^<>"']|"[^"]*"|'[^']*')*)?>)([\s\S]*?)(<\/style\s*>)|<\/?[a-zA-Z](?:[^<>"']|"[^"]*"|'[^']*')*>/gi;

const ATTR_RE = /(\s+)([^\s=/>]+)(\s*=\s*)("[^"]*"|'[^']*')/g;
const URI_ATTR_RE = /^(?:href|xlink:href|src)$/i;
const COLOR_OR_STYLE_ATTR_RE = /^(?:style|fill|stroke|color|stop-color|flood-color|lighting-color)$/i;

function resolveStyleBody(body: string, tokens: Record<string, string>, replaceCurrentColorWith?: string): string {
	return body.replace(/(<!\[CDATA\[)([\s\S]*?)(\]\]>)|([\s\S]+?(?=<!\[CDATA\[|$))/g, (_m, cOpen, cBody, cClose, plain) => {
		const css = cBody ?? plain ?? "";
		let resolved = resolveCssVars(css, tokens, true);
		if (replaceCurrentColorWith !== undefined) {
			resolved = replaceCurrentColorInCss(resolved, replaceCurrentColorWith);
		}
		return cOpen ? `${cOpen}${resolved}${cClose}` : resolved;
	});
}

function replaceCurrentColorInCss(css: string, color: string): string {
	let out = "";
	let i = 0;
	while (i < css.length) {
		if (css.startsWith("data:", i)) {
			const dataMatch = DATA_URI_RE.exec(css.slice(i));
			if (dataMatch) {
				out += dataMatch[0];
				i += dataMatch[0].length;
				continue;
			}
		}
		if (css[i] === "/" && css[i + 1] === "*") {
			const end = css.indexOf("*/", i + 2);
			const endIdx = end === -1 ? css.length : end + 2;
			out += css.slice(i, endIdx);
			i = endIdx;
			continue;
		}
		if (css[i] === '"' || css[i] === "'") {
			const quote = css[i]!;
			let j = i + 1;
			while (j < css.length && css[j] !== quote) {
				if (css[j] === "\\") j += 2;
				else j += 1;
			}
			const endIdx = j < css.length ? j + 1 : css.length;
			out += css.slice(i, endIdx);
			i = endIdx;
			continue;
		}
		if (
			(css[i] === "c" || css[i] === "C") &&
			css.slice(i, i + 12).toLowerCase() === "currentcolor" &&
			!isIdentChar(i > 0 ? css[i - 1] : undefined) &&
			!isIdentChar(css[i + 12])
		) {
			out += color;
			i += 12;
			continue;
		}
		out += css[i]!;
		i += 1;
	}
	return out;
}

function transformSvgMarkup(
	svg: string,
	tokens: Record<string, string>,
	replaceCurrentColorWith?: string,
): string {
	return svg.replace(SVG_TOKEN_OR_STYLE_RE, (token, styleOpen: string | undefined, styleBody: string | undefined, styleClose: string | undefined) => {
		if (styleOpen !== undefined && styleBody !== undefined && styleClose !== undefined) {
			const nextOpen = transformTagAttributes(styleOpen, tokens, replaceCurrentColorWith);
			const nextBody = resolveStyleBody(styleBody, tokens, replaceCurrentColorWith);
			return `${nextOpen}${nextBody}${styleClose}`;
		}
		if (token.startsWith("<!--") || token.startsWith("<![CDATA[") || token.startsWith("<?") || token.startsWith("</")) {
			return token;
		}
		return transformTagAttributes(token, tokens, replaceCurrentColorWith);
	});
}

function transformTagAttributes(
	tag: string,
	tokens: Record<string, string>,
	replaceCurrentColorWith?: string,
): string {
	return tag.replace(ATTR_RE, (match, space: string, name: string, equals: string, quotedVal: string) => {
		const quote = quotedVal[0]!;
		const rawVal = quotedVal.slice(1, -1);
		if (URI_ATTR_RE.test(name) && rawVal.trimStart().startsWith("data:")) {
			return match;
		}
		let nextVal = resolveCssVars(rawVal, tokens, false);
		if (replaceCurrentColorWith !== undefined && COLOR_OR_STYLE_ATTR_RE.test(name)) {
			nextVal = replaceCurrentColorInCss(nextVal, replaceCurrentColorWith);
		}
		if (nextVal === rawVal) return match;
		return `${space}${name}${equals}${quote}${escapeAttrQuotes(nextVal, quote)}${quote}`;
	});
}

/**
 * Resolve all known `var(--...)` references in an SVG against `palette`.
 * Preserves `data:image/...` URIs, XML comments, `<text>` contents, and unknown CSS variables.
 */
export function resolveThemeSvg(svg: string, palette: VisualThemePalette): string {
	const tokens = resolveVisualThemeTokens(palette);
	return transformSvgMarkup(svg, tokens);
}

/**
 * Prepare an SVG for standalone rasterization (e.g. `@resvg/resvg-js`):
 * resolves all theme variables, replaces `currentColor` with `palette.text`,
 * and picks the matching backdrop (`palette.surface` if theme-aware, else `#ffffff`).
 */
export function prepareSvgForRaster(
	svg: string,
	palette: VisualThemePalette,
): { svg: string; background: string } {
	const themeAware = usesThemeTokens(svg);
	const tokens = resolveVisualThemeTokens(palette);
	const resolved = transformSvgMarkup(svg, tokens, palette.text);
	return {
		svg: resolved,
		background: themeAware ? palette.surface : "#ffffff",
	};
}

/** Concise reference block documenting `--lh-*` tokens for the Illustrator subagent prompt. */
export function formatSvgThemePromptGuide(palette?: VisualThemePalette): string {
	const p = palette;
	const row = (token: string, role: string, value?: string): string =>
		value ? `- \`${token}\` (${value}) — ${role}` : `- \`${token}\` — ${role}`;

	const lines = [
		"Theme-Aware SVG Tokens (`data-theme-aware=\"true\"` on `<svg>`):",
		"Use semantic `var(--lh-*)` tokens instead of hardcoded light/dark colors so figures adapt to the learner's active theme (use transparent or `var(--lh-surface)` canvas; reserve hardcoded colors only for explicit physical/literal color meanings or annotated photos).",
		row("--lh-bg", "page / outer canvas background", p?.background),
		row("--lh-surface", "figure card / container fill (alias: `--lh-card`)", p?.surface),
		row("--lh-border", "strokes, gridlines, axes, box borders", p?.border),
		row("--lh-fg", "primary ink for text, labels, main lines (alias: `--lh-text`)", p?.text),
		row("--lh-muted", "secondary labels, ticks, subtle annotations", p?.textMuted),
		row("--lh-accent", "primary highlight, callouts, focal curves", p?.accent),
		row("--lh-success", "positive / valid states", p?.success),
		row("--lh-warning", "caution / intermediate highlights", p?.warning),
		row("--lh-error", "negative / error / invalid states", p?.error),
		row("--lh-code", "inline code / symbol ink", p?.code),
		row("--lh-font", "prose / label sans-serif stack", p?.fontSans ?? (p ? DEFAULT_VISUAL_FONT_SANS : undefined)),
		row("--lh-font-mono", "monospace stack for code & numeric values", p?.fontMono ?? (p ? DEFAULT_VISUAL_FONT_MONO : undefined)),
	];

	if (p) {
		lines.push(`Active preview theme mode: \`${p.mode}\`.`);
	}

	return lines.join("\n");
}

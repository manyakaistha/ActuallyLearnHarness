import React, { act, useState } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup as renderMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { VisualOutputCard } from "../components/artifacts/visual-card.tsx";
import { EmbeddedVisualCard } from "../components/artifacts/embedded-visual-card.tsx";
import { artifactRenderers } from "../components/artifacts/index.ts";
import { MermaidOverlay, SessionMermaidContext } from "../components/session-overlay.tsx";
import { BUILTIN_THEMES, type VisualResult } from "../src/core/index.ts";

const renderToStaticMarkup = (node: React.ReactNode) =>
	renderMarkup(<InteractionLayersProvider>{node}</InteractionLayersProvider>);

const THEMED_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160" viewBox="0 0 320 160" data-theme-aware="true"><rect width="320" height="160" fill="var(--lh-surface)" stroke="var(--lh-border)"/><circle cx="80" cy="80" r="24" fill="var(--lh-accent)"/><text x="140" y="84" fill="var(--lh-fg)">Wave</text></svg>`;
const LEGACY_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120"><rect width="240" height="120" fill="#ffffff"/><text x="20" y="60" fill="#111111">Legacy</text></svg>`;
const PREFIX = "data:image/svg+xml;charset=utf-8,";

function setupDom() {
	const dom = parseHTML("<html><body></body></html>");
	const names = ["window", "document", "Element", "HTMLElement", "navigator", "IS_REACT_ACT_ENVIRONMENT"] as const;
	const originals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
	const overrides: Record<(typeof names)[number], unknown> = {
		window: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		navigator: dom.window.navigator,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const name of names) {
		Object.defineProperty(globalThis, name, {
			configurable: true,
			writable: true,
			value: overrides[name],
		});
	}
	const host = dom.document.createElement("div");
	dom.document.body.append(host);
	const root = createRoot(host);
	const cleanup = async () => {
		try {
			await act(async () => root.unmount());
		} finally {
			host.remove();
			for (const [i, name] of names.entries()) {
				if (originals[i]) Object.defineProperty(globalThis, name, originals[i]!);
				else Reflect.deleteProperty(globalThis, name);
			}
		}
	};
	return { dom, host, root, cleanup };
}

function decodeSvgDataUrl(src: string): string {
	assert.ok(src.startsWith(PREFIX));
	return decodeURIComponent(src.slice(PREFIX.length));
}

describe("VisualOutputCard upgrade", () => {
	it("resolves --lh-* tokens for theme-aware SVGs without bg-white and hides legacy invert toggle", () => {
		const latte = BUILTIN_THEMES.find((t) => t.id === "catppuccin-latte")!;
		const html = renderToStaticMarkup(
			<AppearanceProvider initialTheme={latte} initialAppearance={{ theme: latte.id }}>
				<VisualOutputCard
					output={{
						svg: THEMED_SVG,
						title: "Standing Wave",
						themeAware: true,
						generator: "matplotlib",
						sourceCode: "import matplotlib.pyplot as plt\nplt.plot([0, 1], [0, 1])",
					} satisfies VisualResult}
				/>
			</AppearanceProvider>,
		);
		const { document } = parseHTML(html);
		const holder = document.querySelector('[data-testid="visual-svg"]')!;
		assert.ok(!holder.classList.contains("bg-white"), "no stark bg-white on theme-aware SVG");
		assert.ok(holder.classList.contains("border-border/60"));
		const img = holder.querySelector("img")!;
		const resolved = decodeSvgDataUrl(img.getAttribute("src")!);
		assert.ok(!resolved.includes("var(--lh-surface)"), "tokens resolved");
		assert.ok(resolved.includes(latte.colors.surface), "uses Catppuccin Latte surface");
		assert.ok(resolved.includes(latte.colors.accent), "uses Catppuccin Latte accent");
		assert.ok(resolved.includes(latte.colors.text), "uses Catppuccin Latte text");
		assert.equal(document.querySelector('[data-testid="visual-badge"]')?.textContent, "Matplotlib SVG");
		assert.ok(document.querySelector('[data-testid="visual-copy-svg"]'), "shows Copy SVG button");
		assert.ok(document.querySelector('[data-testid="visual-download"]'), "shows Download SVG button");
		assert.ok(document.querySelector('[data-testid="visual-source-toggle"]'), "shows source toggle");
		assert.ok(!html.includes("toggle-invert-figure-brightness"), "hides legacy invert toggle");
	});

	it("supports Copy SVG, source toggle, themed fullscreen stage, and theme-resolved download", async () => {
		const mocha = BUILTIN_THEMES.find((t) => t.id === "catppuccin-mocha")!;
		const { dom, host, root, cleanup } = setupDom();
		const originalCreateUrl = URL.createObjectURL;
		const originalRevokeUrl = URL.revokeObjectURL;
		const originalCreateElement = dom.document.createElement;
		let copiedText = "";
		let downloadedBlob: Blob | undefined;
		let downloadedName = "";
		let openedThemed: boolean | undefined;

		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			writable: true,
			value: {
				...(dom.window.navigator ?? {}),
				clipboard: {
					writeText: async (text: string) => {
						copiedText = text;
					},
				},
			},
		});

		URL.createObjectURL = (blob) => {
			assert.ok(blob instanceof Blob);
			downloadedBlob = blob;
			return "blob:themed-svg";
		};
		URL.revokeObjectURL = () => {};
		dom.document.createElement = ((...args: Parameters<typeof originalCreateElement>) => {
			const el = originalCreateElement.apply(dom.document, args);
			if (args[0] === "a") {
				el.click = () => {
					downloadedName = el.getAttribute("download") ?? "";
				};
			}
			return el;
		}) as typeof originalCreateElement;

		function Harness() {
			const [focus, setFocus] = useState<{ svg: string; inverted: boolean; themed?: boolean } | null>(null);
			return (
				<AppearanceProvider initialTheme={mocha} initialAppearance={{ theme: mocha.id }}>
					<SessionMermaidContext.Provider
						value={{
							openMermaid: () => {},
							openFigure: (svg, inverted, opts) => {
								openedThemed = opts?.themed;
								setFocus({ svg, inverted, themed: opts?.themed });
							},
						}}
					>
						<VisualOutputCard
							output={{
								svg: THEMED_SVG,
								title: "Mocha Diagram",
								themeAware: true,
								sourceCode: "print('hello')",
							} satisfies VisualResult}
						/>
						{focus && (
							<MermaidOverlay
								svg={focus.svg}
								inverted={focus.inverted}
								themed={focus.themed}
								onClose={() => setFocus(null)}
							/>
						)}
					</SessionMermaidContext.Provider>
				</AppearanceProvider>
			);
		}

		try {
			await act(async () => root.render(<InteractionLayersProvider><Harness /></InteractionLayersProvider>));
			await act(async () => {
				host.querySelector('[data-testid="visual-copy-svg"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
			});
			assert.ok(copiedText.includes(mocha.colors.surface), "copies resolved SVG");
			assert.ok(!copiedText.includes("var(--lh-surface)"));

			await act(async () => {
				host.querySelector('[data-testid="visual-source-toggle"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
			});
			assert.match(host.querySelector('[data-testid="visual-source-panel"]')?.textContent ?? "", /print\('hello'\)/);

			await act(async () => {
				host.querySelector('[data-testid="visual-download"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
			});
			assert.equal(downloadedName, "mocha-diagram.svg");
			assert.ok(downloadedBlob);
			assert.ok((await downloadedBlob.text()).includes(mocha.colors.accent), "downloaded SVG has theme tokens resolved");

			await act(async () => {
				host.querySelector('[data-testid="visual-open"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
			});
			assert.equal(openedThemed, true);
			const overlayHolder = host.querySelector("[data-lh-overlay-chart]")!;
			assert.ok(overlayHolder.classList.contains("bg-card"), "fullscreen uses themed bg-card surface");
			assert.ok(!overlayHolder.classList.contains("bg-white"), "fullscreen omits bg-white for themed figures");
		} finally {
			URL.createObjectURL = originalCreateUrl;
			URL.revokeObjectURL = originalRevokeUrl;
			dom.document.createElement = originalCreateElement;
			await cleanup();
		}
	});

	it("retains bg-white, invert toggle, and original bytes download for legacy SVGs", async () => {
		const { dom, host, root, cleanup } = setupDom();
		const originalCreateUrl = URL.createObjectURL;
		const originalRevokeUrl = URL.revokeObjectURL;
		const originalCreateElement = dom.document.createElement;
		let downloadedBlob: Blob | undefined;
		URL.createObjectURL = (blob) => {
			assert.ok(blob instanceof Blob);
			downloadedBlob = blob;
			return "blob:legacy";
		};
		URL.revokeObjectURL = () => {};
		dom.document.createElement = ((...args: Parameters<typeof originalCreateElement>) => {
			const el = originalCreateElement.apply(dom.document, args);
			if (args[0] === "a") el.click = () => {};
			return el;
		}) as typeof originalCreateElement;

		try {
			await act(async () => root.render(<InteractionLayersProvider><VisualOutputCard output={{ svg: LEGACY_SVG }} /></InteractionLayersProvider>));
			const holder = host.querySelector('[data-testid="visual-svg"]')!;
			assert.ok(holder.classList.contains("bg-white"), "legacy SVG keeps bg-white");
			assert.ok(host.querySelector('[data-testid="toggle-invert-figure-brightness"]'), "legacy SVG keeps invert toggle");
			await act(async () => {
				host.querySelector('[data-testid="visual-download"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
			});
			assert.equal(await downloadedBlob!.text(), LEGACY_SVG);
		} finally {
			URL.createObjectURL = originalCreateUrl;
			URL.revokeObjectURL = originalRevokeUrl;
			dom.document.createElement = originalCreateElement;
			await cleanup();
		}
	});

	it("renders Python animations with video, poster, engine badge, speed control, and Python source viewer even when svg is empty", async () => {
		const { dom, host, root, cleanup } = setupDom();
		const animationResult: VisualResult = {
			svg: "",
			title: "Fourier Epicycles",
			generator: "manim",
			media: {
				file: "fourier-123.mp4",
				mimeType: "video/mp4",
				posterFile: "fourier-123-poster.png",
				engine: "manim",
				sourceCode: "from manim import *\nclass FourierScene(Scene):\n    pass",
			},
		};
		try {
			await act(async () =>
				root.render(
					<InteractionLayersProvider>
						<VisualOutputCard output={animationResult} />
					</InteractionLayersProvider>,
				),
			);
			assert.equal(host.querySelector('[data-testid="visual-card-failed"]'), null, "empty svg with media is NOT failed");
			const stage = host.querySelector('[data-testid="visual-animation"]')!;
			const video = stage.querySelector("video") as HTMLVideoElement;
			assert.ok(video, "renders <video>");
			assert.equal(video.getAttribute("src"), "/api/visual-media/fourier-123.mp4");
			assert.equal(video.getAttribute("poster"), "/api/visual-media/fourier-123-poster.png");
			assert.equal(host.querySelector('[data-testid="visual-engine"]')?.textContent, "Manim");

			const speedBtn = host.querySelector('[data-testid="visual-speed"]')!;
			assert.equal(speedBtn.textContent, "1×");
			await act(async () => {
				speedBtn.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
			});
			assert.equal(speedBtn.textContent, "1.5×");
			assert.equal(video.playbackRate, 1.5);

			const downloadLink = host.querySelector('[data-testid="visual-download"]')!;
			assert.equal(downloadLink.getAttribute("href"), "/api/visual-media/fourier-123.mp4");
			assert.equal(downloadLink.getAttribute("download"), "fourier-epicycles.mp4");

			assert.equal(host.querySelector('[data-testid="visual-source-panel"]'), null, "source collapsed by default");
			await act(async () => {
				host.querySelector('[data-testid="visual-source-toggle"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
			});
			const sourcePanel = host.querySelector('[data-testid="visual-source-panel"]')!;
			assert.match(sourcePanel.textContent ?? "", /class FourierScene\(Scene\)/);
		} finally {
			await cleanup();
		}
	});

	it("renders GIF animations as img without video speed controls", () => {
		const html = renderToStaticMarkup(
			<VisualOutputCard
				output={{
					svg: "",
					title: "Gradient Descent",
					media: {
						file: "gd.gif",
						mimeType: "image/gif",
						engine: "matplotlib",
					},
				} satisfies VisualResult}
			/>,
		);
		const { document } = parseHTML(html);
		const img = document.querySelector('[data-testid="visual-animation"] img')!;
		assert.equal(img.getAttribute("src"), "/api/visual-media/gd.gif");
		assert.equal(document.querySelector('[data-testid="visual-engine"]')?.textContent, "Matplotlib");
		assert.equal(document.querySelector('[data-testid="visual-speed"]'), null);
	});
});

describe("EmbeddedVisualCard", () => {
	it("registers embed_session_visual in artifactRenderers and renders carried-over themed SVG & animation visuals with From session pill", () => {
		assert.equal(artifactRenderers.embed_session_visual, EmbeddedVisualCard);

		const svgHtml = renderToStaticMarkup(
			<EmbeddedVisualCard
				part={{
					type: "tool-embed_session_visual",
					toolCallId: "call_1",
					state: "output-available",
					input: { visualRef: "v1" },
					output: {
						visualRef: "v1",
						sourceChatId: "chat_src",
						sourceMessageId: "msg_1",
						caption: "Carried Wave",
						kind: "visual",
						visual: {
							svg: THEMED_SVG,
							themeAware: true,
						},
					},
				}}
			/>,
		);
		const svgDoc = parseHTML(svgHtml).document;
		assert.ok(svgDoc.querySelector('[data-testid="embedded-visual-card"]'));
		assert.equal(svgDoc.querySelector('[data-testid="embedded-visual-provenance"]')?.textContent, "From session");
		assert.match(svgHtml, /Carried Wave/);
		assert.ok(!svgDoc.querySelector('[data-testid="visual-svg"]')?.classList.contains("bg-white"));

		const animHtml = renderToStaticMarkup(
			<EmbeddedVisualCard
				part={{
					type: "tool-embed_session_visual",
					toolCallId: "call_2",
					state: "output-available",
					input: { visualRef: "v2" },
					output: {
						visualRef: "v2",
						sourceChatId: "chat_src",
						sourceMessageId: "msg_2",
						caption: "Carried Orbit",
						kind: "visual",
						visual: {
							svg: "",
							media: {
								file: "orbit.mp4",
								mimeType: "video/mp4",
								engine: "matplotlib",
							},
						},
					},
				}}
			/>,
		);
		const animDoc = parseHTML(animHtml).document;
		assert.equal(animDoc.querySelector('[data-testid="embedded-visual-provenance"]')?.textContent, "From session");
		assert.equal(animDoc.querySelector("video")?.getAttribute("src"), "/api/visual-media/orbit.mp4");
		assert.equal(animDoc.querySelector('[data-testid="visual-engine"]')?.textContent, "Matplotlib");
		assert.match(animHtml, /Carried Orbit/);
	});
});

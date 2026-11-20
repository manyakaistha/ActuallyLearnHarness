import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AssistantNotice, Chat, assistantNoticesOf } from "../components/chat.tsx";
import type { LhMessage } from "../src/core/native-messages.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

test("assistantNoticesOf reads lhNotice only from assistant messages", () => {
	const messages: LhMessage[] = [
		{ id: "u1", role: "user", content: "Hi", timestamp: 1, lhNotice: "ignored user notice" },
		{
			id: "a1",
			role: "assistant",
			api: "openai-completions",
			provider: "antigravity",
			model: "gemini-4-neon",
			stopReason: "stop",
			usage,
			timestamp: 2,
			content: [{ type: "text", text: "Hello" }],
			lhNotice: "Paid reached its Antigravity quota, resets 15:42; switched to Student",
		},
		{
			id: "a2",
			role: "assistant",
			api: "openai-completions",
			provider: "antigravity",
			model: "gemini-4-neon",
			stopReason: "stop",
			usage,
			timestamp: 3,
			content: [{ type: "text", text: "Plain" }],
			lhNotice: "   ",
		},
	];
	const notices = assistantNoticesOf(messages);
	assert.equal(notices.size, 1);
	assert.equal(notices.get("a1"), "Paid reached its Antigravity quota, resets 15:42; switched to Student");
});

test("AssistantNotice renders muted line with lucide icon", () => {
	const html = renderToStaticMarkup(
		<AssistantNotice notice="Paid reached its Antigravity quota, resets 15:42; switched to Student" />,
	);
	assert.match(html, /data-testid="assistant-notice"/);
	assert.match(html, /text-xs text-muted-foreground/);
	assert.match(html, /<svg/);
	assert.match(html, /Paid reached its Antigravity quota, resets 15:42; switched to Student/);
});

test("Chat renders failover lhNotice directly above the corresponding assistant reply", async () => {
	const messages: LhMessage[] = [
		{ id: "u1", role: "user", content: "Explain recursion.", timestamp: 1 },
		{
			id: "a1",
			role: "assistant",
			api: "openai-completions",
			provider: "antigravity",
			model: "gemini-4-neon",
			stopReason: "toolUse",
			usage,
			timestamp: 2,
			content: [{ type: "toolCall", id: "tc-1", name: "lookup", arguments: {} }],
		},
		{
			id: "tr1",
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "lookup",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		},
		{
			id: "a2",
			role: "assistant",
			api: "openai-completions",
			provider: "antigravity",
			model: "gemini-4-neon",
			stopReason: "stop",
			usage,
			timestamp: 4,
			lhNotice: "Paid reached its Antigravity quota, resets 15:42; switched to Student",
			content: [{ type: "text", text: "Recursion calls itself on a smaller subproblem." }],
		},
	];

	const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
	Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
	let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
	try {
		fixture = await mountPluginChrome(
			{ activate() {} },
			<Chat chatId="chat-notice" title="Notice Test" initialMessages={messages} />,
			{
				pathname: "/chat/chat-notice",
				prepareDom(dom) {
					const prototype = dom.window.HTMLElement.prototype;
					const saved = [
						[dom.window, "location"],
						[dom.window, "localStorage"],
						[prototype, "getAnimations"],
						[prototype, "offsetWidth"],
					].map(([object, key]) => ({
						object: object as object,
						key: key as string,
						descriptor: Object.getOwnPropertyDescriptor(object, key as string),
					}));
					Object.defineProperty(dom.window, "location", {
						configurable: true,
						value: new URL("http://fixture/chat/chat-notice"),
					});
					Object.defineProperty(dom.window, "localStorage", {
						configurable: true,
						value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
					});
					Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
					Object.defineProperty(prototype, "offsetWidth", {
						configurable: true,
						get() {
							return this.clientWidth;
						},
					});
					return () => {
						for (const { object, key, descriptor } of saved) {
							if (descriptor) Object.defineProperty(object, key, descriptor);
							else Reflect.deleteProperty(object, key);
						}
					};
				},
				fetch: async (input) => {
					const url = String(input);
					if (url === "/api/models") return Response.json({ providers: [], models: [], slots: {} });
					if (url === "/api/settings") return Response.json({});
					if (url === "/api/chats/chat-notice") return Response.json({ id: "chat-notice", messages });
					if (url === "/api/chats/chat-notice/side-chats") return Response.json({ threads: [] });
					if (url === "/api/jobs?chatId=chat-notice") return Response.json({ jobs: [], turnInFlight: false });
					return Response.json({});
				},
			},
		);

		await act(async () => {});
		const notice = fixture.document.querySelector('[data-testid="assistant-notice"]');
		assert.ok(notice, "notice should render inside assistant transcript");
		assert.match(
			notice.textContent ?? "",
			/Paid reached its Antigravity quota, resets 15:42; switched to Student/,
		);
		const html = fixture.document.body.innerHTML;
		const noticePos = html.indexOf("Paid reached its Antigravity quota, resets 15:42; switched to Student");
		const replyPos = html.indexOf("Recursion calls itself on a smaller subproblem.");
		assert.ok(noticePos >= 0 && replyPos > noticePos, "notice must appear directly above the assistant reply");
	} finally {
		await fixture?.close();
		if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
		else Reflect.deleteProperty(globalThis, "ResizeObserver");
	}
});

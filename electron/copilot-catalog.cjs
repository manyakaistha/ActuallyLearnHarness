"use strict";

/** Project account discovery into SDK models; never accept remote URLs or headers. */
function discoverCopilotModels(raw, nativeModels, baseUrl) {
	if (!Array.isArray(raw?.data)) throw new Error("Invalid Copilot catalog");
	const known = new Set(nativeModels.map((model) => model.id));
	const headers = nativeModels[0]?.headers;
	const models = [];
	for (const item of raw.data.slice(0, 500)) {
		if (typeof item?.id !== "string" || !item.id || item.id.length > 200 || /[\s\x00-\x1f]/.test(item.id) || known.has(item.id)) continue;
		const caps = item.capabilities, supports = caps?.supports, limits = caps?.limits;
		if (caps?.type !== "chat" || supports?.tool_calls !== true || supports.streaming === false || item.policy?.state === "disabled") continue;
		const endpoints = item.supported_endpoints;
		// Legacy GPT-4.1 account records omit supported_endpoints; its Copilot
		// chat/completions route is verified by the live installation check.
		const api = Array.isArray(endpoints)
			? endpoints.includes("/responses") ? "openai-responses" : endpoints.includes("/v1/messages") ? "anthropic-messages" : endpoints.includes("/chat/completions") ? "openai-completions" : null
			: /^gpt-4\.1(?:-|$)/.test(item.id) ? "openai-completions" : null;
		if (!api || !Number.isSafeInteger(limits?.max_context_window_tokens) || limits.max_context_window_tokens <= 0 || !Number.isSafeInteger(limits?.max_output_tokens) || limits.max_output_tokens <= 0) continue;
		const efforts = Array.isArray(supports.reasoning_effort) ? supports.reasoning_effort : [];
		const thinkingLevelMap = Object.fromEntries(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => [level, efforts.includes(level === "off" ? "none" : level) ? level === "off" ? "none" : level : null]));
		models.push({
			id: item.id, name: typeof item.name === "string" ? item.name.slice(0, 200) : item.id,
			provider: "github-copilot", api, baseUrl, type: "chat",
			reasoning: efforts.length > 0, ...(efforts.length ? { thinkingLevelMap } : {}),
			input: supports.vision === true ? ["text", "image"] : ["text"],
			contextWindow: limits.max_context_window_tokens, maxTokens: limits.max_output_tokens,
			// SDK accounting requires numeric rates. The public DTO marks these
			// unknown rather than presenting discovery's absent prices as free.
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, copilotAccountModel: true,
			...(headers ? { headers: { ...headers } } : {}),
		});
		known.add(item.id);
	}
	return models;
}

module.exports = { discoverCopilotModels };

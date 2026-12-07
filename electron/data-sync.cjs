/** Flush through the server that owns the data-write gate, before killing it. */
async function flushDataSync(url, secret, fetchImpl = fetch) {
	if (!url) return;
	const response = await fetchImpl(new URL("/api/settings/sync", url), {
		method: "POST",
		headers: { "Content-Type": "application/json", ...(secret ? { "x-learnharness-desktop": secret } : {}) },
		body: JSON.stringify({ action: "quit" }),
		signal: AbortSignal.timeout(8000),
	});
	if (!response.ok) throw new Error(`Quit sync: HTTP ${response.status}`);
}
module.exports = { flushDataSync };

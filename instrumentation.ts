/** Plugins use the documented per-server initialization hook. A plugin failure
 * must not prevent access to existing learning data or teaching/practice. */
export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		// Node's 250 ms per-address default abandons slow IPv4 connects on DNS64 networks with no IPv6 route.
		(await import("node:net")).setDefaultAutoSelectFamilyAttemptTimeout(2000);
		const { initializeModelCatalog } = await import("./src/server/remote-model-catalog.ts");
		initializeModelCatalog();
		const { initializeMcpRuntime } = await import("./src/server/mcp-runtime.ts");
		await initializeMcpRuntime().catch(error => console.error("[mcp] initialization failed:", error));
		const { initializeDataSync } = await import("./src/server/data-sync-runtime.ts");
		// Keep HTTP startup independent of the network. Extraction and plugins
		// start only after the bounded pull has released the data-write gate.
		void initializeDataSync().finally(async () => {
			const { reconcileMcpRuntime } = await import("./src/server/mcp-runtime.ts");
			await reconcileMcpRuntime().catch(error => console.error("[mcp] post-sync reconciliation failed:", error));
			const { initializeAutoExtraction } = await import("./src/server/auto-extraction.ts");
			initializeAutoExtraction();
			const { initializePlugins } = await import("./src/server/plugins.ts");
			try { await initializePlugins(); }
			catch (error) { console.error("[plugins] Initialization failed; plugin management will report the error:", error); }
		}).catch(error => console.error("[data-sync] initialization failed:", error));
	}
}

/** Debounced background work; storage and model calls are supplied by the host. */
export interface ExtractionSchedulerDeps {
	chatIds(): string[];
	eligible(chatId: string): boolean;
	enabled(): boolean;
	concurrency(): number;
	run(chatId: string, shouldContinue: () => boolean): Promise<void>;
	onError(error: unknown): void;
	debounceMs?: number;
	retryMs?: number;
}

export function createExtractionScheduler(deps: ExtractionSchedulerDeps) {
	const queued = new Set<string>();
	const cooldown = new Map<string, number>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let active: Promise<void> | undefined;
	let disposed = false;
	const allowed = (id: string) => !disposed && deps.enabled() && deps.eligible(id);
	function flush(): Promise<void> {
		if (active) return active;
		active = (async () => {
			try {
				if (!deps.enabled() || disposed) { queued.clear(); return; }
				const worker = async () => {
					while (queued.size && !disposed && deps.enabled()) {
						const id = queued.values().next().value!;
						queued.delete(id);
						if (!allowed(id) || (cooldown.get(id) ?? 0) > Date.now()) continue;
						try {
							await deps.run(id, () => allowed(id));
							if (allowed(id)) cooldown.set(id, Date.now() + (deps.retryMs ?? 60_000));
							else cooldown.delete(id);
						} catch (error) {
							cooldown.set(id, Date.now() + (deps.retryMs ?? 60_000));
							deps.onError(error);
						}
					}
				};
				await Promise.all(Array.from({length: Math.max(1, Math.min(2, deps.concurrency()))}, worker));
			} catch (error) { deps.onError(error); }
		})().finally(() => { active = undefined; });
		return active;
	}
	function schedule(chatId: string) {
		if (disposed || !deps.enabled()) return;
		queued.add(chatId);
		clearTimeout(timer);
		timer = setTimeout(() => { void flush(); }, deps.debounceMs ?? 1500);
		timer.unref();
	}
	function sweep() {
		try { if (deps.enabled() && !disposed) for (const id of deps.chatIds()) queued.add(id); }
		catch (error) { deps.onError(error); }
		return flush();
	}
	return { schedule, sweep, flush, dispose() { disposed = true; clearTimeout(timer); queued.clear(); } };
}

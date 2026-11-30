/** Bound provider calls even when a stream ignores cancellation. No graph writes belong here. */
export async function extractionCall<T>(call: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal, timeoutMs = 120_000, attempts = 3): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		parent?.throwIfAborted();
		const controller = new AbortController();
		const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		try {
			const cancelled = new Promise<never>((_, reject) => {
				onAbort = () => reject(signal.reason);
				signal.addEventListener('abort', onAbort, { once: true });
				timer = setTimeout(() => controller.abort(new Error('Extraction provider timed out; resume to retry')), timeoutMs);
			});
			return await Promise.race([call(signal), cancelled]);
		} catch (error) {
			parent?.throwIfAborted();
			if (attempt + 1 >= attempts || !/timeout|timed out|429|rate.limit|network|fetch|503|502|ECONN/i.test(String(error))) throw error;
		} finally {
			clearTimeout(timer);
			if (onAbort) signal.removeEventListener('abort', onAbort);
		}
		await new Promise<void>((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
	}
}

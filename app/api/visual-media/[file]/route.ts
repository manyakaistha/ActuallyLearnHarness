import fsSync from "node:fs";
import fs from "node:fs/promises";
import { Readable } from "node:stream";
import { resolveVisualMediaFile } from "@/src/server";

export const dynamic = "force-dynamic";

function parseByteRange(rangeHeader: string, size: number): { start: number; end: number } | null {
	const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
	if (!match) return null;
	const startRaw = match[1] ?? "";
	const endRaw = match[2] ?? "";
	if (!startRaw && !endRaw) return null;
	if (size <= 0) return null;

	let start: number;
	let end: number;
	if (!startRaw) {
		const suffix = Number(endRaw);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(startRaw);
		end = endRaw ? Math.min(Number(endRaw), size - 1) : size - 1;
	}

	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
		return null;
	}
	return { start, end };
}

export async function GET(request: Request, ctx: { params: Promise<{ file: string }> }) {
	const { file } = await ctx.params;
	const resolved = resolveVisualMediaFile(file);
	if (!resolved) {
		return Response.json({ error: "Invalid visual media filename" }, { status: 400 });
	}

	let stat: fsSync.Stats;
	try {
		stat = await fs.lstat(/* turbopackIgnore: true */ resolved.filePath);
	} catch {
		return Response.json({ error: "Visual media file not found" }, { status: 404 });
	}
	if (!stat.isFile()) {
		return Response.json({ error: "Visual media file not found" }, { status: 404 });
	}

	const size = stat.size;
	const baseHeaders = {
		"Accept-Ranges": "bytes",
		"Content-Type": resolved.mimeType,
		"X-Content-Type-Options": "nosniff",
		"Cache-Control": "private, max-age=3600",
	};

	const rangeHeader = request.headers.get("range");
	if (rangeHeader !== null) {
		const range = parseByteRange(rangeHeader, size);
		if (!range) {
			return new Response(null, {
				status: 416,
				headers: {
					...baseHeaders,
					"Content-Range": `bytes */${size}`,
				},
			});
		}

		const chunkSize = range.end - range.start + 1;
		const stream = fsSync.createReadStream(/* turbopackIgnore: true */ resolved.filePath, { start: range.start, end: range.end });
		const body = Readable.toWeb(stream) as unknown as BodyInit;
		return new Response(body, {
			status: 206,
			headers: {
				...baseHeaders,
				"Content-Range": `bytes ${range.start}-${range.end}/${size}`,
				"Content-Length": String(chunkSize),
			},
		});
	}

	if (size === 0) {
		return new Response(new Uint8Array(0), {
			status: 200,
			headers: {
				...baseHeaders,
				"Content-Length": "0",
			},
		});
	}

	const stream = fsSync.createReadStream(/* turbopackIgnore: true */ resolved.filePath);
	const body = Readable.toWeb(stream) as unknown as BodyInit;
	return new Response(body, {
		status: 200,
		headers: {
			...baseHeaders,
			"Content-Length": String(size),
		},
	});
}

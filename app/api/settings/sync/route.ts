import { dataSyncStatus, dataSyncRequest, readDataSyncConflict } from "@/src/server";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	try {
		const copy = new URL(request.url).searchParams.get("conflict");
		if (copy) return new Response(new Uint8Array(readDataSyncConflict(copy)), { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(copy.split("/").at(-1)!)}`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
		return Response.json(await dataSyncStatus(), { headers: { "Cache-Control": "no-store" } });
	} catch (error) { return Response.json({ error: (error as Error).message }, { status: 400 }); }
}
export async function POST(request: Request) {
	try { return Response.json(await dataSyncRequest(await request.json())); }
	catch (error) {
		return Response.json({ error: (error as Error).message }, { status: (error as Error).name === "DataDirectoryBusyError" || /already running/.test((error as Error).message) ? 409 : 400 });
	}
}

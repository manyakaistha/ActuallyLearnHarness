import { addPaper, listPapers, paperInput, DataDirectoryBusyError, PaperInputError } from "@/src/server";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function GET() { return Response.json({ papers: listPapers() }, { headers: { "Cache-Control": "no-store" } }); }
export async function POST(request: Request) {
	try {
		const input = await paperInput(request);
		const result = addPaper(input.bytes, { arxivId: input.arxivId, rebuild: new URL(request.url).searchParams.get("rebuild") === "1" });
		return Response.json({ paper: result.paper, id: result.paper.id, status: result.paper.status, reused: result.reused }, { status: result.reused ? 200 : 202 });
	} catch (error) {
		const status = error instanceof PaperInputError ? 400 : error instanceof DataDirectoryBusyError ? 409 : 500;
		return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status });
	}
}

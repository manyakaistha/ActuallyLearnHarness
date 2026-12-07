import { isPaperId } from "@/src/core";
import { readDossier, readPaperIndex, paperEntry } from "@/src/server";
export const dynamic = "force-dynamic";
export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
	const { id } = await ctx.params;
	if (!isPaperId(id)) return Response.json({ error: "Invalid paper id" }, { status: 400 });
	const dossier = readDossier(id);
	if (!dossier) return Response.json({ error: "Paper not found" }, { status: 404 });
	return Response.json({ paper: paperEntry(id, dossier), dossier, status: dossier.status, index: readPaperIndex(id) }, { headers: { "Cache-Control": "no-store" } });
}

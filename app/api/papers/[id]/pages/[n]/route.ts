import { isPaperId } from "@/src/core";
import { paperPage } from "@/src/server";
export const dynamic = "force-dynamic";
export async function GET(_request: Request, ctx: { params: Promise<{ id: string; n: string }> }) {
	const { id, n } = await ctx.params;
	if (!isPaperId(id) || !/^[1-9]\d{0,3}$/.test(n) || Number(n) > 1000) return Response.json({ error: "Invalid paper id or page" }, { status: 400 });
	const bytes = await paperPage(id, Number(n));
	if (!bytes) return Response.json({ error: "Page not found" }, { status: 404 });
	return new Response(bytes as BodyInit, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

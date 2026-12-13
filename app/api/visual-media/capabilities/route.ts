import { detectPythonVisualCapabilities } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
	const refresh = new URL(request.url).searchParams.get("refresh") === "1";
	const capabilities = await detectPythonVisualCapabilities(refresh ? { refresh: true } : undefined);
	return Response.json(capabilities, {
		headers: {
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

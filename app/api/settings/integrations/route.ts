import { getMcpConfigSnippets } from "@/src/server";

export function GET() {
	return Response.json({ snippets: getMcpConfigSnippets() });
}

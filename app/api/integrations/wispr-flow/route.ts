import {
	apiRequestRefusal,
	disconnectWisprFlow,
	getWisprFlowStatus,
	startWisprFlowConnect,
	testWisprFlowConnection,
	WisprFlowAuthError,
} from "@/src/server";

export const dynamic = "force-dynamic";

const jsonNoStore = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request) {
	const refusal = apiRequestRefusal(request);
	if (refusal) return jsonNoStore({ error: refusal }, 403);
	try {
		return jsonNoStore(await getWisprFlowStatus());
	} catch (error) {
		return jsonNoStore({ error: error instanceof Error ? error.message : "Could not read Wispr Flow status." }, 500);
	}
}

export async function POST(request: Request) {
	const refusal = apiRequestRefusal(request);
	if (refusal) return jsonNoStore({ error: refusal }, 403);

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return jsonNoStore({ error: "Invalid JSON body." }, 400);
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return jsonNoStore({ error: "Invalid JSON body." }, 400);
	}

	const payload = body as Record<string, unknown>;
	const action = payload.action;

	if (action === "connect") {
		if (payload.serverUrl !== undefined && typeof payload.serverUrl !== "string") {
			return jsonNoStore({ error: "serverUrl must be a string." }, 400);
		}
		try {
			return jsonNoStore(await startWisprFlowConnect(payload.serverUrl));
		} catch (error) {
			const status = error instanceof WisprFlowAuthError ? 400 : 502;
			return jsonNoStore({ error: error instanceof Error ? error.message : "Could not start Wispr Flow OAuth." }, status);
		}
	}

	if (action === "disconnect") {
		try {
			return jsonNoStore({ status: await disconnectWisprFlow() });
		} catch (error) {
			return jsonNoStore({ error: error instanceof Error ? error.message : "Could not disconnect Wispr Flow." }, 500);
		}
	}

	if (action === "test") {
		try {
			return jsonNoStore({ status: await testWisprFlowConnection() });
		} catch (error) {
			const status = error instanceof WisprFlowAuthError ? 401 : 502;
			return jsonNoStore({ error: error instanceof Error ? error.message : "Wispr Flow connection test failed." }, status);
		}
	}

	return jsonNoStore({ error: "Unknown Wispr Flow action." }, 400);
}

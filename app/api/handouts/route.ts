import { listHandouts, generateHandout } from "@/src/server";
export const GET = listHandouts;
export async function POST(request: Request) { return generateHandout(request); }

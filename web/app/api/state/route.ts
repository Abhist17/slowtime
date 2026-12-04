import { connection } from "next/server";
import { dashboardState } from "@/lib/state";

// One payload for the whole page, polled every second. Always request-time: it is a live market.
export async function GET() {
  await connection();
  try {
    return Response.json(await dashboardState(), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return Response.json({ error: (e as Error).message.slice(0, 200) }, { status: 502 });
  }
}

import { NextResponse } from "next/server";
import { getCurrentUserRowId } from "@/lib/auth/clerk";
import { disconnectApp } from "@/lib/auth/oauth";

export const dynamic = "force-dynamic";

// DELETE, so another site cannot trigger it with a form or a link.
export async function DELETE(_req: Request, ctx: { params: Promise<{ clientId: string }> }) {
  const { clientId } = await ctx.params;
  const ended = await disconnectApp(await getCurrentUserRowId(), clientId);
  if (!ended) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}

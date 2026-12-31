import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

const isProtectedRoute = createRouteMatcher([
  "/accounts(.*)",
  "/connect(.*)",
  "/api/accounts(.*)",
  "/api/connected-apps(.*)",
  "/api/oauth/authorize(.*)",
]);

const isPublicApi = createRouteMatcher([
  "/api/mcp(.*)",
  "/api/oauth/token(.*)",
  "/api/oauth/register(.*)",
  "/api/oauth/revoke(.*)",
  "/api/attachments/(.*)",
  "/.well-known/(.*)",
]);

export default clerkMiddleware(async (auth, req) => {
  if (isPublicApi(req)) return NextResponse.next();
  if (isProtectedRoute(req)) {
    await auth.protect();
  }
  return NextResponse.next();
});

// /api/uploads is left out on purpose: its route checks a signed token before
// reading anything, and Next cuts request bodies at 10 MB when middleware runs.
export const config = {
  matcher: [
    "/((?!_next|api/uploads/|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api(?!/uploads/)|trpc)(.*)",
  ],
};

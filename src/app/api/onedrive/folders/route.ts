import { getAuthenticatedUser } from "@/lib/auth";
import { canAccessAdmin } from "@/lib/authorization";
import { browseOneDriveFolders } from "@/lib/onedrive-folder-browser";

export const runtime = "nodejs";

// Read-only folder browser for the signed-in teacher's or superadmin's own OneDrive.
export async function GET(request: Request) {
  const user = await getAuthenticatedUser();
  if (!user) return noStore(Response.json({ status: "error", message: "Niet aangemeld." }, { status: 401 }));
  if (!canAccessAdmin(user)) return noStore(Response.json({ status: "error", message: "Geen toegang." }, { status: 403 }));
  const folderId = new URL(request.url).searchParams.get("folderId")?.trim() || null;
  const result = await browseOneDriveFolders(user.id, folderId);
  return noStore(Response.json(result));
}

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  return response;
}

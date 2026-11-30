import { graphJson, hasOneDriveAuthorization } from "@/lib/onedrive";
import { SourceFileNotFoundError, SourceTransientError } from "@/lib/source-errors";
import { getDefaultStorageConnection } from "@/lib/storage-connections";

export interface OneDriveFolderSummary {
  id: string;
  name: string;
}

export interface OneDriveFolderLocation extends OneDriveFolderSummary {
  driveId: string;
  /** Readable path inside the user's OneDrive, "" for the root. Display only. */
  path: string;
  parentId: string | null;
}

export type OneDriveFolderBrowseResult =
  | { status: "ok"; folder: OneDriveFolderLocation; children: OneDriveFolderSummary[] }
  | { status: "not-connected"; message: string }
  | { status: "error"; message: string };

interface GraphFolderItem {
  id?: string;
  name?: string;
  folder?: Record<string, unknown>;
  root?: Record<string, unknown>;
  parentReference?: { driveId?: string; id?: string; path?: string };
}

interface GraphFolderChildren {
  value?: GraphFolderItem[];
  "@odata.nextLink"?: string;
}

export interface OneDriveFolderBrowserDependencies {
  getConnection?: typeof getDefaultStorageConnection;
  hasAuthorization?: typeof hasOneDriveAuthorization;
  graph?: <T>(pathOrUrl: string, storageConnectionId?: string) => Promise<T>;
}

const ITEM_SELECT = "$select=id,name,folder,root,parentReference";
const MAX_CHILD_PAGES = 20;
const NOT_CONNECTED_MESSAGE = "Verbind eerst je eigen OneDrive via Verbindingen om een map te kiezen.";

/**
 * Lists the subfolders of one folder in the acting user's own OneDrive.
 * Only `/me/drive` is used, so another user's drive or a shared item can never
 * be browsed through this function; files are never returned.
 */
export async function browseOneDriveFolders(
  userId: string,
  folderId: string | null,
  dependencies: OneDriveFolderBrowserDependencies = {},
): Promise<OneDriveFolderBrowseResult> {
  if (folderId !== null && !isOneDriveItemId(folderId)) return { status: "error", message: "Deze OneDrive-map is ongeldig." };
  const connection = await (dependencies.getConnection ?? getDefaultStorageConnection)(userId, "onedrive");
  if (!connection || !await (dependencies.hasAuthorization ?? hasOneDriveAuthorization)(userId)) {
    return { status: "not-connected", message: NOT_CONNECTED_MESSAGE };
  }
  const graph = dependencies.graph ?? graphJson;
  const itemPath = folderId === null ? "/me/drive/root" : `/me/drive/items/${encodeURIComponent(folderId)}`;
  try {
    const item = await graph<GraphFolderItem>(`${itemPath}?${ITEM_SELECT}`, connection.id);
    const folder = folderLocation(item);
    if (!folder) return { status: "error", message: "Dit is geen map in jouw OneDrive." };
    const children: OneDriveFolderSummary[] = [];
    let next: string | undefined = `/me/drive/items/${encodeURIComponent(folder.id)}/children?$select=id,name,folder&$top=200`;
    for (let page = 0; next && page < MAX_CHILD_PAGES; page += 1) {
      const response: GraphFolderChildren = await graph<GraphFolderChildren>(next, connection.id);
      for (const child of response.value ?? []) {
        if (child.folder && typeof child.id === "string" && child.id && typeof child.name === "string") children.push({ id: child.id, name: child.name });
      }
      next = response["@odata.nextLink"];
    }
    children.sort((left, right) => left.name.localeCompare(right.name, "nl", { numeric: true, sensitivity: "base" }));
    return { status: "ok", folder, children };
  } catch (error) {
    return browseError(error);
  }
}

export function isOneDriveItemId(value: string): boolean {
  return value.length > 0 && value.length <= 200 && /^[A-Za-z0-9!._-]+$/.test(value);
}

function folderLocation(item: GraphFolderItem): OneDriveFolderLocation | null {
  if (typeof item.id !== "string" || !item.id || !(item.folder || item.root)) return null;
  const driveId = item.parentReference?.driveId;
  if (typeof driveId !== "string" || !driveId) return null;
  const isRoot = Boolean(item.root);
  const parentPath = isRoot ? "" : readablePath(item.parentReference?.path);
  const name = isRoot ? "Mijn bestanden" : item.name ?? "";
  return {
    id: item.id,
    name,
    driveId,
    path: isRoot ? "" : [parentPath, name].filter(Boolean).join("/"),
    parentId: isRoot ? null : item.parentReference?.id ?? null,
  };
}

function readablePath(graphPath: string | undefined): string {
  // Graph reports e.g. "/drive/root:/6WIS/Oefeningen" for the parent folder.
  const relative = (graphPath ?? "").replace(/^\/drives?\/[^:]*root:?/, "").replace(/^\/+/, "");
  try {
    return decodeURIComponent(relative);
  } catch {
    return relative;
  }
}

function browseError(error: unknown): OneDriveFolderBrowseResult {
  if (error instanceof SourceFileNotFoundError) return { status: "error", message: "Deze map bestaat niet (meer) in jouw OneDrive." };
  if (error instanceof SourceTransientError) return { status: "error", message: "OneDrive is tijdelijk niet beschikbaar. Probeer later opnieuw." };
  if (error instanceof Error && /verlopen|nog niet verbonden/i.test(error.message)) {
    return { status: "not-connected", message: "Je OneDrive-verbinding is verlopen. Verbind opnieuw via Verbindingen." };
  }
  return { status: "error", message: "De mappen in OneDrive konden niet worden geladen. Probeer opnieuw." };
}

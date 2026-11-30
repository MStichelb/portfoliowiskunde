import { describe, expect, it, vi } from "vitest";

import { browseOneDriveFolders, isOneDriveItemId, type OneDriveFolderBrowserDependencies } from "./onedrive-folder-browser";
import { SourceFileNotFoundError, SourceTransientError } from "./source-errors";

const connection = { id: "connection-teacher-1", ownerUserId: "teacher-1", provider: "onedrive" as const, displayName: "Persoonlijke OneDrive", status: "active" as const };

function dependencies(responses: Record<string, unknown>, overrides: Partial<OneDriveFolderBrowserDependencies> = {}) {
  const graph = vi.fn(async (path: string, _connectionId?: string) => {
    void _connectionId;
    if (!(path in responses)) throw new Error(`Unexpected Graph path ${path}`);
    const response = responses[path];
    if (response instanceof Error) throw response;
    return response;
  });
  return {
    graph,
    deps: {
      getConnection: vi.fn(async () => connection),
      hasAuthorization: vi.fn(async () => true),
      graph: graph as unknown as OneDriveFolderBrowserDependencies["graph"],
      ...overrides,
    } satisfies OneDriveFolderBrowserDependencies,
  };
}

const rootPath = "/me/drive/root?$select=id,name,folder,root,parentReference";
const childrenPath = (id: string) => `/me/drive/items/${id}/children?$select=id,name,folder&$top=200`;

describe("browseOneDriveFolders", () => {
  it("lists only subfolders of the user's own OneDrive root, sorted naturally and across pages", async () => {
    const nextLink = "https://graph.microsoft.com/v1.0/me/drive/items/root-id/children?$skiptoken=2";
    const { graph, deps } = dependencies({
      [rootPath]: { id: "root-id", name: "root", root: {}, folder: { childCount: 3 }, parentReference: { driveId: "drive-1" } },
      [childrenPath("root-id")]: {
        value: [
          { id: "f-10", name: "Klas 10", folder: {} },
          { id: "file-1", name: "rapport.pdf", file: {} },
          { id: "f-2", name: "Klas 2", folder: {} },
        ],
        "@odata.nextLink": nextLink,
      },
      [nextLink]: { value: [{ id: "f-a", name: "archief", folder: {} }] },
    });

    const result = await browseOneDriveFolders("teacher-1", null, deps);

    expect(result).toEqual({
      status: "ok",
      folder: { id: "root-id", name: "Mijn bestanden", driveId: "drive-1", path: "", parentId: null },
      children: [{ id: "f-a", name: "archief" }, { id: "f-2", name: "Klas 2" }, { id: "f-10", name: "Klas 10" }],
    });
    expect(deps.getConnection).toHaveBeenCalledWith("teacher-1", "onedrive");
    expect(graph.mock.calls.every(([, connectionId]) => connectionId === "connection-teacher-1")).toBe(true);
  });

  it("returns the drive, folder ID, readable path and parent of a nested folder", async () => {
    const { deps } = dependencies({
      "/me/drive/items/f-oef?$select=id,name,folder,root,parentReference": {
        id: "f-oef", name: "Oefeningen", folder: {}, parentReference: { driveId: "drive-1", id: "f-6wis", path: "/drive/root:/School%20jaar/6WIS" },
      },
      [childrenPath("f-oef")]: { value: [] },
    });

    const result = await browseOneDriveFolders("teacher-1", "f-oef", deps);

    expect(result).toEqual({
      status: "ok",
      folder: { id: "f-oef", name: "Oefeningen", driveId: "drive-1", path: "School jaar/6WIS/Oefeningen", parentId: "f-6wis" },
      children: [],
    });
  });

  it("asks for the user's own connection before touching Graph", async () => {
    const { graph, deps } = dependencies({}, { getConnection: vi.fn(async () => null) });
    await expect(browseOneDriveFolders("teacher-1", null, deps)).resolves.toMatchObject({ status: "not-connected" });

    const disconnected = dependencies({}, { hasAuthorization: vi.fn(async () => false) });
    await expect(browseOneDriveFolders("teacher-1", null, disconnected.deps)).resolves.toMatchObject({ status: "not-connected" });
    expect(graph).not.toHaveBeenCalled();
    expect(disconnected.graph).not.toHaveBeenCalled();
  });

  it("rejects malformed folder IDs without calling Graph", async () => {
    const { graph, deps } = dependencies({});
    for (const folderId of ["../root", "a/b", "x?y=1", "a".repeat(201)]) {
      await expect(browseOneDriveFolders("teacher-1", folderId, deps)).resolves.toEqual({ status: "error", message: "Deze OneDrive-map is ongeldig." });
    }
    expect(graph).not.toHaveBeenCalled();
    expect(isOneDriveItemId("01ABCDEF!123")).toBe(true);
  });

  it("refuses files and items without drive context", async () => {
    const { deps } = dependencies({ "/me/drive/items/file-1?$select=id,name,folder,root,parentReference": { id: "file-1", name: "a.pdf", file: {}, parentReference: { driveId: "drive-1" } } });
    await expect(browseOneDriveFolders("teacher-1", "file-1", deps)).resolves.toEqual({ status: "error", message: "Dit is geen map in jouw OneDrive." });
  });

  it("maps Graph failures to user-facing states", async () => {
    const path = "/me/drive/items/f-1?$select=id,name,folder,root,parentReference";
    await expect(browseOneDriveFolders("teacher-1", "f-1", dependencies({ [path]: new SourceFileNotFoundError("x") }).deps))
      .resolves.toEqual({ status: "error", message: "Deze map bestaat niet (meer) in jouw OneDrive." });
    await expect(browseOneDriveFolders("teacher-1", "f-1", dependencies({ [path]: new SourceTransientError("x") }).deps))
      .resolves.toMatchObject({ status: "error", message: expect.stringContaining("tijdelijk") });
    await expect(browseOneDriveFolders("teacher-1", "f-1", dependencies({ [path]: new Error("De OneDrive-verbinding is verlopen. Verbind opnieuw in het beheer.") }).deps))
      .resolves.toMatchObject({ status: "not-connected" });
    await expect(browseOneDriveFolders("teacher-1", "f-1", dependencies({ [path]: new Error("token secret leaked?") }).deps))
      .resolves.toEqual({ status: "error", message: "De mappen in OneDrive konden niet worden geladen. Probeer opnieuw." });
  });
});

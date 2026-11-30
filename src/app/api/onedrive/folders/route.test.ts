import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  browseOneDriveFolders: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getAuthenticatedUser: mocks.getAuthenticatedUser }));
vi.mock("@/lib/onedrive-folder-browser", () => ({ browseOneDriveFolders: mocks.browseOneDriveFolders }));

import { GET } from "./route";

function user(role: "student" | "teacher" | "superadmin", status: "active" | "disabled" = "active") {
  return { id: `${role}-1`, displayName: role, firstName: null, lastName: null, email: null, role, status, classGroupOverrideId: null };
}

describe("GET /api/onedrive/folders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.browseOneDriveFolders.mockResolvedValue({ status: "ok", folder: { id: "root" }, children: [] });
  });

  it("requires a session", async () => {
    mocks.getAuthenticatedUser.mockResolvedValue(null);
    const response = await GET(new Request("http://localhost/api/onedrive/folders"));
    expect(response.status).toBe(401);
    expect(mocks.browseOneDriveFolders).not.toHaveBeenCalled();
  });

  it("keeps students out", async () => {
    mocks.getAuthenticatedUser.mockResolvedValue(user("student"));
    const response = await GET(new Request("http://localhost/api/onedrive/folders"));
    expect(response.status).toBe(403);
    expect(mocks.browseOneDriveFolders).not.toHaveBeenCalled();
  });

  it("browses only the signed-in teacher's own OneDrive and is never cached", async () => {
    mocks.getAuthenticatedUser.mockResolvedValue(user("teacher"));
    const response = await GET(new Request("http://localhost/api/onedrive/folders?folderId=%2001ABC!12%20"));
    expect(response.status).toBe(200);
    expect(mocks.browseOneDriveFolders).toHaveBeenCalledWith("teacher-1", "01ABC!12");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
    await expect(response.json()).resolves.toMatchObject({ status: "ok" });
  });

  it("starts at the root when no folder is requested", async () => {
    mocks.getAuthenticatedUser.mockResolvedValue(user("superadmin"));
    await GET(new Request("http://localhost/api/onedrive/folders?folderId="));
    expect(mocks.browseOneDriveFolders).toHaveBeenCalledWith("superadmin-1", null);
  });
});

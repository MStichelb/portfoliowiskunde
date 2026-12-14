import { FlashToast } from "@/app/components/flash-toast";
import { ArrowLeft } from "lucide-react";
import Link from "@/app/components/app-link";

import { UserManagementView, type UserListSearchParams } from "@/app/components/user-management-view";
import { requireAdmin } from "@/lib/auth";
import { getConfiguredTeacherGroupId } from "@/lib/identity";
import { getLearningSpaces } from "@/lib/repositories";
import {
  listKnownClassGroups,
  listKnownExternalGroups,
  listManagedGroupUsers,
  listManagedMemberships,
  listManagedStorageConnections,
  listManagedUserAccess,
  listManagedUsers,
} from "@/lib/user-management";

export const dynamic = "force-dynamic";

export default async function UserManagementPage({ searchParams }: { searchParams: Promise<UserListSearchParams & { error?: string; saved?: string }> }) {
  await requireAdmin();
  const [params, users, spaces, memberships, access, storageConnections, classGroups, externalGroups, groupUsers, teacherGroupId] = await Promise.all([
    searchParams,
    listManagedUsers(),
    getLearningSpaces(),
    listManagedMemberships(),
    listManagedUserAccess(),
    listManagedStorageConnections(),
    listKnownClassGroups(),
    listKnownExternalGroups(),
    listManagedGroupUsers(),
    getConfiguredTeacherGroupId(),
  ]);
  const teacherGroups = externalGroups.filter((group) => group.provider === "smartschool");
  return <main className="page-shell admin-page user-management-page">
    <Link className="secondary-button compact-back-button" href="/admin"><ArrowLeft size={16} aria-hidden />Terug naar beheer</Link>
    <header className="page-header"><p className="eyebrow">Globaal beheer</p><h1>Gebruikers</h1><p>Beheer lokale rollen, klas, publieke toegang en accountstatus. Smartschool kent nooit zelf applicatierollen toe.</p></header>
    {params.saved ? <FlashToast type="success" message="Wijziging opgeslagen." feedbackKey="saved" /> : null}
    {params.error ? <FlashToast type="error" message={params.error} feedbackKey="error" /> : null}
    <UserManagementView users={users} spaces={spaces} memberships={memberships} access={access} storageConnections={storageConnections} groupUsers={groupUsers} classGroups={classGroups} teacherGroups={teacherGroups} teacherGroupId={teacherGroupId} params={params} />
  </main>;
}

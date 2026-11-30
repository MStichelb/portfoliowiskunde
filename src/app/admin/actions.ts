"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import path from "node:path";
import { z } from "zod";

import { endAdminSession, requireAdmin, requireAdminUser } from "@/lib/auth";
import { bulkSelectionError } from "@/lib/admin-validation";
import { adminExerciseNoteReturnHref } from "@/lib/admin-routes";
import { CollectionTerminologyError, initialLearningSpaceDescription, learningSpaceTerminologyLabel } from "@/lib/collection-terminology";
import { WIZARD_DEFAULT_DESCRIPTION, parseCreationProfileDraft, validateCreationStep, MISSING_PROFILE_MESSAGE, MISSING_SOURCE_MESSAGE, type CreationProfileChoice, type CreationResult } from "@/lib/learning-space-creation-wizard";
import { getActiveSourceProfileForLearningSpace } from "@/lib/source-profiles";
import { requireLearningSpaceConfiguration, requireLearningSpaceCreation, requireLearningSpaceManagement } from "@/lib/authorization";
import { exerciseNoteSchema } from "@/lib/exercise-note";
import { EXERCISE_LEVELS, validateExerciseLevelOverrideInput, type ExerciseLevel, type ExerciseLevelOverrideInput } from "@/lib/exercise-level";
import { validateExerciseLevelPresentation } from "@/lib/exercise-level-presentation";
import { errorReportTeacherResponseSchema } from "@/lib/error-report-teacher-response";
import { canPermanentlyDeleteLearningSpace } from "@/lib/learning-space-lifecycle";
import { parseBrusselsDateTime, type ChildVisibilityMode, type PortfolioVisibilityMode } from "@/lib/publication";
import { portfolioCustomMessageSchema } from "@/lib/portfolio-custom-message";
import {
  getAdminPortfolioAny,
  getAdminPortfolios,
  getAdminExercise,
  getErrorReportThreadLearningSpaceId,
  getErrorReportLearningSpaceId,
  getAdminLearningSpaceBySlug,
  archiveLearningSpace,
  createLearningSpaceForOwner,
  createTheme,
  deleteTheme,
  moveTheme,
  getLearningSpace,
  updateLearningSpace,
  updateTheme,
  setExercisePublication,
  setExerciseVisibility,
  setExerciseAlternativeVisibility,
  setExerciseLevelOverride,
  setExerciseNote,
  setPortfolioPublication,
  setPortfolioTitle,
  setPortfolioCardColor,
  setPortfolioCustomMessage,
  setPortfolioExternalLinks,
  setPortfolioTheme,
  saveErrorReportThreadNote,
  setErrorReportHandled,
  setErrorReportTeacherResponse,
  setErrorReportTeacherResponseAndHandled,
  deleteErrorReport,
  deleteOldDoneErrorThreads,
  setSectionPublication,
  setSectionVisibility,
  setErrorReportThreadStatus,
  toggleErrorReportThreadPin,
  archiveMissingIndexItems,
  permanentlyDeleteLearningSpace,
  restoreLearningSpace,
  setLearningSpaceEditorsCanManageAccess,
  type LearningSpaceInput,
  type LearningSpaceSourceInput,
} from "@/lib/repositories";
import { DEFAULT_LEARNING_SPACE_COLOR, DEFAULT_LEARNING_SPACE_DESCRIPTION, DEFAULT_PORTFOLIO_COLOR, isHexColor, normalizeHexColor } from "@/lib/ui-colors";
import { compareLearningSpaceSources, switchLearningSpaceSource, type SourceSwitchPreview } from "@/lib/source-switch";
import { synchronizeSource } from "@/lib/sync";
import { SourceConfigurationError, userFacingSourceError } from "@/lib/source-errors";
import { ensureStorageConnection, getStorageConnection } from "@/lib/storage-connections";
import { SubjectSelectionError } from "@/lib/subjects";

const childModeSchema = z.enum(["hidden", "visible"]);
const portfolioModeSchema = z.enum(["hidden", "visible"]);
export interface AdminActionState { error: string | null; technical?: boolean; success?: boolean; }
export interface PortfolioSettingsResult { themeId: string | null; error?: string; validationError?: string; }
export interface SourceSwitchActionState extends AdminActionState { preview?: SourceSwitchPreview; switched?: boolean; }
export interface EditorPermissionsActionState { saved: boolean; error: string | null; }

export async function syncAction() {
  await requireAdmin();
  await synchronizeSource();
  revalidatePath("/");
  revalidatePath("/admin");
}

export async function syncSpaceAction(_previousState: AdminActionState, formData: FormData): Promise<AdminActionState> {
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceManagement(learningSpaceId);
  const space = await getLearningSpace(learningSpaceId);
  if (!space) return { error: "Leeromgeving niet gevonden." };
  if (!space.isActive) return { error: "Deze leeromgeving is gearchiveerd en kan niet worden gesynchroniseerd." };
  try {
    const result = await synchronizeSource(learningSpaceId);
    if (result.skipped) return { error: "skipReason" in result && result.skipReason === "archived"
      ? "Deze leeromgeving is gearchiveerd en kan niet worden gesynchroniseerd."
      : "skipReason" in result && result.skipReason === "configuration"
      ? "Stel eerst een bronprofiel en een bron in voordat je synchroniseert."
      : "Er loopt al een synchronisatie voor deze leeromgeving." };
  } catch (error) {
    const message = userFacingSourceError(error);
    if (message) return { error: message };
    if (error instanceof Error && /^Oefeningscode .+ komt meerdere keren voor binnen portfolio /.test(error.message)) return { error: error.message };
    return { error: "Synchroniseren is niet gelukt. Probeer opnieuw of controleer de verbinding met de bron." };
  }
  revalidatePath("/admin");
  return { error: null, success: true };
}

export async function compareSourcesAction(_previousState: SourceSwitchActionState, formData: FormData): Promise<SourceSwitchActionState> {
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceConfiguration(learningSpaceId);
  const targetSourceId = stringValue(formData, "targetSourceId");
  if (!learningSpaceId || !targetSourceId) return { error: "Switchdoel ontbreekt." };
  try {
    const preview = await compareLearningSpaceSources(learningSpaceId, targetSourceId);
    return { error: null, preview };
  } catch (error) {
    return { error: userFacingSourceError(error) ?? "De bron kon niet worden gecontroleerd. Probeer opnieuw.", technical: !(error instanceof SourceConfigurationError) };
  }
}

export async function switchSourceAction(_previousState: SourceSwitchActionState, formData: FormData): Promise<SourceSwitchActionState> {
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceConfiguration(learningSpaceId);
  const targetSourceId = stringValue(formData, "targetSourceId");
  if (!learningSpaceId || !targetSourceId) return { error: "Switchdoel ontbreekt." };
  try {
    const result = await switchLearningSpaceSource(learningSpaceId, targetSourceId, true);
    revalidatePath("/");
    revalidatePath("/admin");
    const space = await getLearningSpace(learningSpaceId);
    if (space) revalidatePath(`/admin/${encodeURIComponent(space.slug)}`);
    return { error: null, preview: result, switched: result.switched };
  } catch (error) {
    return { error: userFacingSourceError(error) ?? "Overschakelen is niet gelukt. Probeer opnieuw.", technical: !(error instanceof SourceConfigurationError) };
  }
}

export async function archiveMissingIndexAction(formData: FormData) {
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceManagement(learningSpaceId);
  if (!await getLearningSpace(learningSpaceId)) return { error: "Leeromgeving niet gevonden." };
  try { await archiveMissingIndexItems(learningSpaceId); } catch { return { error: "De index kon niet worden opgeschoond. Probeer opnieuw." }; }
  revalidatePath("/admin");
}

export async function archiveLearningSpaceAction(formData: FormData) {
  const id = stringValue(formData, "id");
  await requireSpaceConfiguration(id);
  const space = await getLearningSpace(id);
  if (!space || !space.isActive) return;
  await archiveLearningSpace(id);
  revalidatePath("/");
  revalidatePath("/admin");
  redirect(`/admin/${encodeURIComponent(space.slug)}/instellingen`);
}

export async function restoreLearningSpaceAction(formData: FormData) {
  const id = stringValue(formData, "id");
  await requireSpaceConfiguration(id);
  const space = await getLearningSpace(id);
  if (!space || space.isActive) return;
  await restoreLearningSpace(id);
  revalidatePath("/");
  revalidatePath("/admin");
  redirect(`/admin/${encodeURIComponent(space.slug)}/instellingen`);
}

export async function permanentlyDeleteLearningSpaceAction(formData: FormData) {
  await requireAdmin();
  const id = stringValue(formData, "id");
  const confirmationSlug = stringValue(formData, "confirmationSlug");
  const space = id ? await getLearningSpace(id) : null;
  if (!space || confirmationSlug !== space.slug) return;
  if (!canPermanentlyDeleteLearningSpace(space)) redirect("/admin?error=archive-before-delete");
  if (!await permanentlyDeleteLearningSpace(id)) redirect("/admin?error=delete-failed");
  revalidatePath("/");
  revalidatePath("/admin");
  redirect("/admin");
}

export async function saveLearningSpaceAction(_previousState: AdminActionState, formData: FormData): Promise<AdminActionState> {
  const id = stringValue(formData, "id");
  const admin = await requireSpaceConfiguration(id);
  const existing = await getLearningSpace(id);
  if (!existing) return { error: "Leeromgeving niet gevonden." };
  let input: ReturnType<typeof learningSpaceInput>;
  try {
    input = learningSpaceInput(formData);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "De instellingen zijn ongeldig." };
  }
  try { input = await assignOwnedStorageConnections(input, admin.id, existing); }
  catch (error) {
    if (error instanceof Error && error.message === "Storageverbinding behoort niet aan deze gebruiker.") return { error: error.message };
    return { error: "De bronverbinding kon niet worden opgeslagen. Probeer opnieuw.", technical: true };
  }
  const matchingSlug = await getAdminLearningSpaceBySlug(input.slug);
  if (matchingSlug && matchingSlug.id !== id) return { error: "Deze URL is al in gebruik. Kies een andere URL." };
  try {
    await updateLearningSpace(id, input);
  } catch (error) {
    if (error instanceof SubjectSelectionError) return { error: error.message };
    if (error instanceof CollectionTerminologyError) return { error: error.message };
    if (isUniqueConstraintError(error)) return { error: "Deze URL is al in gebruik. Kies een andere URL." };
    return { error: "De instellingen konden niet worden opgeslagen. Probeer opnieuw.", technical: true };
  }
  revalidatePath("/admin");
  redirect(`/admin/${encodeURIComponent(input.slug)}/instellingen?saved=1`);
}

export async function saveLearningSpaceEditorPermissionsAction(learningSpaceId: string, enabled: boolean): Promise<EditorPermissionsActionState> {
  if (typeof enabled !== "boolean") return { saved: false, error: "De gekozen instelling is ongeldig." };
  await requireSpaceConfiguration(learningSpaceId);
  try {
    await setLearningSpaceEditorsCanManageAccess(learningSpaceId, enabled);
    return { saved: true, error: null };
  } catch {
    return { saved: false, error: "De bewerkersrechten konden niet worden opgeslagen." };
  }
}

export async function createLearningSpaceAction(formData: FormData): Promise<void | CreationResult> {
  const admin = await requireAdminUser();
  requireLearningSpaceCreation(admin);
  const wizard = stringValue(formData, "creationFlow") === "wizard";
  if (wizard) {
    for (let step = 1; step <= 4; step++) {
      const error = validateCreationStep(step, formData);
      if (error) return { error, step };
    }
  }
  const returnToAdmin = stringValue(formData, "returnTo") === "admin";
  let input: ReturnType<typeof learningSpaceInput>;
  try {
    const creationForm = new FormData();
    for (const [key, value] of formData.entries()) creationForm.append(key, value);
    if (wizard) {
      creationForm.delete("primaryProviderType");
      creationForm.delete("mirrorEnabled");
      if (!stringValue(formData, "description")) creationForm.set("description", WIZARD_DEFAULT_DESCRIPTION);
      if (stringValue(formData, "sourceSetup") === "later") creationForm.set("sourceType", "local");
    }
    input = learningSpaceInput(creationForm, true);
    if (wizard) {
      const mode = stringValue(formData, "profileMode") as CreationProfileChoice["mode"];
      input.creationProfileChoice = mode === "new" || mode === "later" ? { mode } : { mode, id: stringValue(formData, "profileSelectionId") };
      const choice = input.creationProfileChoice;
      if (formData.has("profileDraftEnabled") && choice && (choice.mode === "template" || choice.mode === "copy" || choice.mode === "new")) {
        input.creationProfileChoice = { ...choice, config: parseCreationProfileDraft(formData) };
      }
      if (stringValue(formData, "sourceSetup") === "later") {
        input = { ...input, skipSourceOnCreation: true, sourceType: "local", localSourcePath: null, oneDriveDriveId: null, oneDriveFolderId: null, googleDriveFolderId: null };
      }
    }
    input = await assignOwnedStorageConnections(input, admin.id);
  } catch (error) {
    if (wizard) return { error: error instanceof Error ? error.message : "Controleer de ingevulde gegevens.", step: 4 };
    redirect(`/admin?create=1&createError=${error instanceof SubjectSelectionError ? "subject" : "invalid"}`);
  }
  if (await getAdminLearningSpaceBySlug(input.slug)) {
    if (wizard) return { error: "Deze URL bestaat al. Kies een andere URL.", step: 1 };
    redirect("/admin?create=1&createError=duplicate");
  }
  let space;
  try {
    space = await createLearningSpaceForOwner(input, admin.id);
  } catch (error) {
    if (wizard) return { error: isUniqueConstraintError(error) ? "Deze URL of profielnaam bestaat al. Kies een andere naam." : error instanceof Error ? error.message : "De leeromgeving kon niet worden aangemaakt.", step: error instanceof SubjectSelectionError || isUniqueConstraintError(error) ? 1 : 3 };
    if (error instanceof SubjectSelectionError) redirect("/admin?create=1&createError=subject");
    if (error instanceof CollectionTerminologyError) redirect("/admin?create=1&createError=invalid");
    if (isUniqueConstraintError(error)) redirect("/admin?create=1&createError=duplicate");
    throw error;
  }
  revalidatePath("/admin");
  if (wizard) {
    const warnings: string[] = [];
    const profile = await getActiveSourceProfileForLearningSpace(space.id);
    const editProfile = Boolean(profile && !(input.creationProfileChoice && "config" in input.creationProfileChoice && input.creationProfileChoice.config) && (input.creationProfileChoice?.mode === "new" || (input.creationProfileChoice?.mode === "template" && stringValue(formData, "profileIntent") === "edit")));
    if (!profile) warnings.push(MISSING_PROFILE_MESSAGE);
    if (input.skipSourceOnCreation) warnings.push(MISSING_SOURCE_MESSAGE);
    let summary = "Leeromgeving aangemaakt.";
    if (editProfile) warnings.push("Pas je eigen bronprofiel aan voordat je de eerste synchronisatie start.");
    if (profile && !input.skipSourceOnCreation && !editProfile) {
      try {
        const result = await synchronizeSource(space.id);
        if (result.skipped) warnings.push("De eerste synchronisatie is nog niet uitgevoerd. Je kunt deze later starten.");
        else {
          const portfolios = await getAdminPortfolios(space.id);
          const sections = portfolios.reduce((sum, portfolio) => sum + portfolio.sections.length, 0);
          const exercises = portfolios.reduce((sum, portfolio) => sum + (portfolio.exercises?.length ?? 0) + portfolio.sections.reduce((count, section) => count + section.exercises.length, 0), 0);
          summary = `${portfolios.length} ${learningSpaceTerminologyLabel(space, "collection", portfolios.length === 1 ? "singular" : "plural", "inline")}, ${sections} ${learningSpaceTerminologyLabel(space, "section", sections === 1 ? "singular" : "plural", "inline")} en ${exercises} ${learningSpaceTerminologyLabel(space, "exercise", exercises === 1 ? "singular" : "plural", "inline")} herkend. ${result.warnings} waarschuwingen.`;
        }
      } catch (error) { warnings.push(userFacingSourceError(error) ?? "De eerste synchronisatie is niet gelukt. Controleer je bron via Instellingen."); }
    }
    return { error: null, spaceId: space.id, slug: space.slug, summary, warnings, ...(editProfile && profile ? { editProfileId: profile.id } : {}) };
  }
  redirect(returnToAdmin ? "/admin?created=1" : `/admin/${encodeURIComponent(space.slug)}/instellingen`);
}

export async function createThemeAction(formData: FormData) {
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceManagement(learningSpaceId);
  const name = stringValue(formData, "name");
  if (!name) return { validationError: "Geef het thema een naam." };
  if (!await getLearningSpace(learningSpaceId)) throw new Error("Leeromgeving niet gevonden.");
  try { await createTheme(learningSpaceId, name); } catch { return { error: "Het thema kon niet worden toegevoegd. Probeer opnieuw." }; }
  revalidatePath("/admin");
}

export async function saveThemeAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceManagement(learningSpaceId);
  const name = stringValue(formData, "name");
  if (!name) return { validationError: "Geef het thema een naam." };
  if (!id || !await getLearningSpace(learningSpaceId)) throw new Error("Thema niet gevonden.");
  try { await updateTheme(id, learningSpaceId, name); } catch { return { error: "Het thema kon niet worden opgeslagen. Probeer opnieuw." }; }
  revalidatePath("/admin");
}

export async function moveThemeAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceManagement(learningSpaceId);
  const direction = z.enum(["up", "down"]).safeParse(stringValue(formData, "direction"));
  if (!id || !direction.success || !await getLearningSpace(learningSpaceId)) throw new Error("Thema niet gevonden.");
  try { await moveTheme(id, learningSpaceId, direction.data); } catch { return { error: "Het thema kon niet worden verplaatst. Probeer opnieuw." }; }
  revalidatePath("/admin");
}

export async function deleteThemeAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceManagement(learningSpaceId);
  if (!id || !await getLearningSpace(learningSpaceId)) throw new Error("Thema niet gevonden.");
  try { await deleteTheme(id, learningSpaceId); } catch { return { error: "Het thema kon niet worden verwijderd. Probeer opnieuw." }; }
  revalidatePath("/admin");
}

export async function setPortfolioThemeAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceManagement(learningSpaceId);
  const themeId = stringValue(formData, "themeId") || null;
  if (!id || !await getLearningSpace(learningSpaceId)) throw new Error("Portfolio niet gevonden.");
  await setPortfolioTheme(id, learningSpaceId, themeId);
  revalidatePath("/admin");
}

export async function savePortfolioAction(formData: FormData): Promise<PortfolioSettingsResult> {
  const id = stringValue(formData, "id");
  const title = stringValue(formData, "title");
  const mode = portfolioModeSchema.safeParse(stringValue(formData, "mode"));
  const customMessage = portfolioCustomMessageSchema.safeParse({
    customText: String(formData.get("customText") ?? ""),
    customTextPosition: stringValue(formData, "customTextPosition"),
  });
  const themeId = stringValue(formData, "themeId") || null;
  const limited = stringValue(formData, "publicationMode") === "limited";
  const cardColorInput = stringValue(formData, "cardColor");
  if (!id || !mode.success || !customMessage.success || title.length > 180 || !isHexColor(cardColorInput)) return { themeId, validationError: "Controleer de titel, kleur en het bericht." };
  const existing = await getAdminPortfolioAny(id);
  if (!existing) throw new Error("Portfolio niet gevonden.");
  await requireSpaceManagement(existing.learningSpaceId);
  let window: { publishFrom: string | null; publishUntil: string | null };
  try { window = limited ? parsePublicationWindow(formData) : { publishFrom: existing.publishFrom, publishUntil: existing.publishUntil }; }
  catch (error) { return { validationError: error instanceof Error ? error.message : "Controleer de planning.", themeId: existing.themeId }; }
  try {
    await setPortfolioTheme(id, existing.learningSpaceId, themeId);
    await Promise.all([
      setPortfolioTitle(id, title),
      setPortfolioCardColor(id, normalizeHexColor(cardColorInput, DEFAULT_PORTFOLIO_COLOR)),
      setPortfolioPublication(id, mode.data, limited, window.publishFrom, window.publishUntil),
      setPortfolioCustomMessage(id, customMessage.data.customText, customMessage.data.customTextPosition),
    ]);
  } catch { return { themeId: existing.themeId, error: "De portfolio-instellingen konden niet worden opgeslagen. Probeer opnieuw." }; }
  refreshPublicationPaths(id);
  const saved = await getAdminPortfolioAny(id);
  if (!saved) throw new Error("Portfolio niet gevonden.");
  return { themeId: saved.themeId };
}

export async function savePortfolioExternalLinksAction(formData: FormData) {
  const portfolioId = stringValue(formData, "portfolioId");
  const portfolio = await requirePortfolioManagement(portfolioId);

  const resources = portfolio.globalResources.filter((resource) => resource.kind === "external_link");
  let links: Array<{ resourceId: string; url: string | null }>;
  try {
    links = resources.map((resource) => ({
      resourceId: resource.id,
      url: normalizeExternalResourceUrl(String(formData.get(`externalLink:${resource.id}`) ?? ""), resource.label),
    }));
  } catch (error) {
    return { validationError: error instanceof Error ? error.message : "Gebruik een geldige http(s)-URL." };
  }
  try { await setPortfolioExternalLinks(portfolio.id, links); } catch { return { error: "De externe links konden niet worden opgeslagen. Probeer opnieuw." }; }
  refreshPublicationPaths(portfolio.id);
}

export async function saveSectionPublicationAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const portfolioId = stringValue(formData, "portfolioId");
  const mode = childModeSchema.safeParse(stringValue(formData, "mode"));
  const limited = stringValue(formData, "publicationMode") === "scheduled";
  if (!id || !portfolioId || !mode.success) throw new Error("Ongeldige onderdeel-invoer.");
  const portfolio = await getAdminPortfolioAny(portfolioId);
  if (portfolio) await requireSpaceManagement(portfolio.learningSpaceId);
  const existing = portfolio?.sections.find((section) => section.id === id);
  if (!existing) throw new Error("Onderdeel niet gevonden.");
  let window: { publishFrom: string | null; publishUntil: string | null };
  try { window = limited ? parsePublicationWindow(formData) : { publishFrom: existing.publishFrom, publishUntil: existing.publishUntil }; }
  catch (error) { return { validationError: error instanceof Error ? error.message : "Controleer de planning." }; }
  try { await setSectionPublication(id, mode.data, limited, window.publishFrom, window.publishUntil); } catch { return { error: "De planning kon niet worden opgeslagen. Probeer opnieuw." }; }
  refreshPublicationPaths(portfolioId);
}

export async function bulkExercisePublicationAction(_previousState: { error: string | null }, formData: FormData): Promise<{ error: string | null }> {
  const portfolioId = stringValue(formData, "portfolioId");
  const mode = childModeSchema.safeParse(stringValue(formData, "mode"));
  const requestedIds = formData.getAll("exerciseIds").map(String).filter(Boolean);
  const emptySelection = bulkSelectionError(requestedIds.length);
  if (emptySelection) return { error: emptySelection };
  if (!portfolioId || !mode.success) return { error: "Kies een geldige publicatiestatus." };
  const portfolio = await getAdminPortfolioAny(portfolioId);
  if (!portfolio) return { error: "Portfolio niet gevonden." };
  await requireSpaceManagement(portfolio.learningSpaceId);
  const validIds = new Set([...(portfolio.exercises ?? []), ...portfolio.sections.flatMap((section) => section.exercises)].map((exercise) => exercise.id));
  const exerciseIds = [...new Set(requestedIds)].filter((id) => validIds.has(id));
  if (exerciseIds.length !== requestedIds.length) return { error: "Ongeldige oefeningselectie." };
  let window: { publishFrom: string | null; publishUntil: string | null };
  try {
    window = parsePublicationWindow(formData);
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Ongeldige planning." };
  }
  try { await setExercisePublication(exerciseIds, mode.data, window.publishFrom, window.publishUntil); } catch { return { error: "De bulkbewerking kon niet worden opgeslagen. Probeer opnieuw." }; }
  refreshPublicationPaths(portfolioId);
  return { error: null };
}

export async function saveExercisePublicationAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const portfolioId = stringValue(formData, "portfolioId");
  const mode = childModeSchema.safeParse(stringValue(formData, "mode"));
  if (!id || !portfolioId || !mode.success) throw new Error("Ongeldige oefening-invoer.");
  const portfolio = await getAdminPortfolioAny(portfolioId);
  if (portfolio) await requireSpaceManagement(portfolio.learningSpaceId);
  if (!portfolio || ![...(portfolio.exercises ?? []), ...portfolio.sections.flatMap((section) => section.exercises)].some((exercise) => exercise.id === id)) throw new Error("Oefening niet gevonden.");
  const window = parsePublicationWindow(formData);
  await setExercisePublication([id], mode.data, window.publishFrom, window.publishUntil);
  refreshPublicationPaths(portfolioId);
}

export async function toggleSectionVisibilityAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const portfolioId = stringValue(formData, "portfolioId");
  const visible = stringValue(formData, "visible") === "true";
  const portfolio = await getAdminPortfolioAny(portfolioId);
  if (portfolio) await requireSpaceManagement(portfolio.learningSpaceId);
  if (!id || !portfolio?.sections.some((section) => section.id === id)) throw new Error("Onderdeel niet gevonden.");
  await setSectionVisibility(id, visible);
  refreshPublicationPaths(portfolioId);
}

export async function toggleExerciseVisibilityAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const portfolioId = stringValue(formData, "portfolioId");
  const visible = stringValue(formData, "visible") === "true";
  const portfolio = await getAdminPortfolioAny(portfolioId);
  if (portfolio) await requireSpaceManagement(portfolio.learningSpaceId);
  if (!id || !portfolio || ![...(portfolio.exercises ?? []), ...portfolio.sections.flatMap((section) => section.exercises)].some((exercise) => exercise.id === id)) throw new Error("Oefening niet gevonden.");
  try { await setExerciseVisibility(id, visible); } catch { return { error: "De zichtbaarheid kon niet worden opgeslagen. Probeer opnieuw." }; }
  refreshPublicationPaths(portfolioId);
  revalidatePath("/admin/meldingen");
}

export async function toggleExerciseAlternativeVisibilityAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const portfolioId = stringValue(formData, "portfolioId");
  const visible = stringValue(formData, "visible") === "true";
  const portfolio = await getAdminPortfolioAny(portfolioId);
  if (portfolio) await requireSpaceManagement(portfolio.learningSpaceId);
  const exercise = portfolio ? [...(portfolio.exercises ?? []), ...portfolio.sections.flatMap((section) => section.exercises)].find((item) => item.id === id) : undefined;
  if (!exercise || !exercise.assets.some((asset) => asset.variant === "alternative" && asset.isIndexed)) throw new Error("Alternatieve uitwerking niet gevonden.");
  try { await setExerciseAlternativeVisibility(id, visible); } catch { return { error: "De alternatieve uitwerking kon niet worden ingesteld. Probeer opnieuw." }; }
  refreshPublicationPaths(portfolioId);
}

export async function saveExerciseNoteAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const note = exerciseNoteSchema.safeParse({
    noteLabel: String(formData.get("noteLabel") ?? ""),
    customNote: String(formData.get("customNote") ?? ""),
    notePosition: stringValue(formData, "notePosition"),
  });
  if (!id || !note.success) return { validationError: "Controleer de lengte en positie van de oefennotitie." };
  const { exercise, space } = await requireExerciseNoteManagement(id);
  try { await setExerciseNote(id, note.data.customNote, note.data.noteLabel, note.data.notePosition); } catch { return { error: "De oefennotitie kon niet worden opgeslagen. Probeer opnieuw." }; }
  refreshExerciseNotePaths(exercise, space.slug);
  const destination = new URL(adminExerciseNoteReturnHref(space.slug, exercise.portfolioId, exercise.id, stringValue(formData, "returnContext")), "http://local");
  destination.searchParams.set("noteFeedback", "saved");
  redirect(`${destination.pathname}${destination.search}${destination.hash}`);
}

export async function saveExerciseLevelAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceManagement(learningSpaceId);
  const exercise = id ? await getAdminExercise(id) : null;
  if (!exercise || exercise.learningSpaceId !== learningSpaceId) throw new Error("Oefening niet gevonden.");

  const choice = stringValue(formData, "levelChoice");
  let input: ExerciseLevelOverrideInput;
  if (choice === "inherit" || choice === "none") input = validateExerciseLevelOverrideInput({ mode: choice });
  else if (choice.startsWith("level:")) input = validateExerciseLevelOverrideInput({ mode: "level", level: choice.slice("level:".length) });
  else throw new Error("Ongeldige modus voor het oefeningniveau.");

  try { await setExerciseLevelOverride(exercise.id, input); } catch { return { error: "Het oefenniveau kon niet worden opgeslagen. Probeer opnieuw." }; }
  const space = await getLearningSpace(learningSpaceId);
  if (!space) throw new Error("Leeromgeving niet gevonden.");
  revalidatePath("/admin");
  revalidatePath(`/admin/${encodeURIComponent(space.slug)}/portfolio/${encodeURIComponent(exercise.portfolioId)}`);
  revalidatePath(`/admin/${encodeURIComponent(space.slug)}/oefening/${encodeURIComponent(exercise.id)}`);
  if (stringValue(formData, "returnContext") === "portfolio") {
    redirect(`/admin/${encodeURIComponent(space.slug)}/portfolio/${encodeURIComponent(exercise.portfolioId)}#exercise-${encodeURIComponent(exercise.id)}`);
  }
  redirect(`/admin/${encodeURIComponent(space.slug)}/oefening/${encodeURIComponent(exercise.id)}?levelSaved=1`);
}

export async function deleteExerciseNoteAction(formData: FormData) {
  const id = stringValue(formData, "id");
  if (!id) throw new Error("Oefening niet gevonden.");
  const { exercise, space } = await requireExerciseNoteManagement(id);
  try { await setExerciseNote(id, null, null, "above_solution"); } catch { return { error: "De oefennotitie kon niet worden verwijderd. Probeer opnieuw." }; }
  refreshExerciseNotePaths(exercise, space.slug);
  const destination = new URL(adminExerciseNoteReturnHref(space.slug, exercise.portfolioId, exercise.id, stringValue(formData, "returnContext")), "http://local");
  destination.searchParams.set("noteFeedback", "deleted");
  redirect(`${destination.pathname}${destination.search}${destination.hash}`);
}

export async function logoutAction() {
  await endAdminSession();
  redirect("/admin/login");
}

export async function errorReportThreadStatusAction(formData: FormData) {
  const threadId = stringValue(formData, "threadId");
  const learningSpaceId = await requireErrorReportThreadManagement(threadId);
  const status = stringValue(formData, "status");
  if (status !== "TODO" && status !== "DONE") throw new Error("Ongeldige meldingsstatus.");
  try { await setErrorReportThreadStatus(threadId, status); } catch { return { error: "De meldingsstatus kon niet worden opgeslagen. Probeer opnieuw." }; }
  await refreshErrorReportIssuePaths(learningSpaceId, true);
}

export async function errorReportThreadPinAction(formData: FormData) {
  const threadId = stringValue(formData, "threadId");
  const learningSpaceId = await requireErrorReportThreadManagement(threadId);
  try { await toggleErrorReportThreadPin(threadId); } catch { return { error: "De melding kon niet worden vastgezet of losgemaakt. Probeer opnieuw." }; }
  await refreshErrorReportIssuePaths(learningSpaceId);
}

export interface ThreadNoteActionState extends AdminActionState { successCount: number; }

export async function errorReportThreadNoteAction(previousState: ThreadNoteActionState, formData: FormData): Promise<ThreadNoteActionState> {
  const threadId = stringValue(formData, "threadId");
  const learningSpaceId = await requireErrorReportThreadManagement(threadId);
  const note = stringValue(formData, "note");
  try {
    await saveErrorReportThreadNote(threadId, note);
    await refreshErrorReportIssuePaths(learningSpaceId);
    return { error: null, successCount: previousState.successCount + 1 };
  } catch {
    return { technical: true, error: "De adminnotitie kon niet worden opgeslagen. Probeer opnieuw.", successCount: previousState.successCount };
  }
}

export interface ResponseActionState extends AdminActionState { successCount: number; }

export async function saveErrorReportTeacherResponseAction(previousState: ResponseActionState, formData: FormData): Promise<ResponseActionState> {
  const id = stringValue(formData, "id");
  const learningSpaceId = await requireErrorReportManagement(id);
  const response = errorReportTeacherResponseSchema.safeParse(String(formData.get("teacherResponse") ?? ""));
  if (!response.success) return { error: "Gebruik maximaal 500 tekens platte tekst.", successCount: previousState.successCount };
  try {
    if (stringValue(formData, "markHandled") === "true") await setErrorReportTeacherResponseAndHandled(id, response.data);
    else await setErrorReportTeacherResponse(id, response.data);
    await refreshErrorReportIssuePaths(learningSpaceId, true);
    return { error: null, successCount: previousState.successCount + 1 };
  } catch {
    return { technical: true, error: "Het bericht kon niet worden opgeslagen. Probeer opnieuw.", successCount: previousState.successCount };
  }
}

export async function errorReportStatusAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const learningSpaceId = await requireErrorReportManagement(id);
  const status = stringValue(formData, "status");
  if (status !== "OPEN" && status !== "DONE") throw new Error("Ongeldige meldingsstatus.");
  try { await setErrorReportHandled(id, status === "DONE"); } catch { return { error: "De meldingsstatus kon niet worden opgeslagen. Probeer opnieuw." }; }
  await refreshErrorReportIssuePaths(learningSpaceId, true);
}

export async function deleteErrorReportTeacherResponseAction(previousState: ResponseActionState, formData: FormData): Promise<ResponseActionState> {
  const id = stringValue(formData, "id");
  const learningSpaceId = await requireErrorReportManagement(id);
  try {
    await setErrorReportTeacherResponse(id, null);
    await refreshErrorReportIssuePaths(learningSpaceId, true);
    return { error: null, successCount: previousState.successCount + 1 };
  } catch {
    return { technical: true, error: "Het bericht kon niet worden verwijderd. Probeer opnieuw.", successCount: previousState.successCount };
  }
}

export async function deleteErrorReportAction(formData: FormData) {
  const id = stringValue(formData, "id");
  const learningSpaceId = await requireErrorReportManagement(id);
  if (!id) return;
  try { await deleteErrorReport(id); } catch { return { error: "De melding kon niet worden verwijderd. Probeer opnieuw." }; }
  await refreshErrorReportIssuePaths(learningSpaceId, true);
}

export async function deleteOldDoneErrorThreadsAction(formData: FormData) {
  const learningSpaceId = stringValue(formData, "learningSpaceId");
  await requireSpaceManagement(learningSpaceId);
  try { await deleteOldDoneErrorThreads(undefined, learningSpaceId); } catch { return { error: "De oude meldingen konden niet worden verwijderd. Probeer opnieuw." }; }
  await refreshErrorReportIssuePaths(learningSpaceId);
}

export async function hideReportedExerciseAction(formData: FormData) {
  const id = stringValue(formData, "exerciseId");
  const portfolioId = stringValue(formData, "portfolioId");
  await requirePortfolioManagement(portfolioId);
  if (!id || !portfolioId) return;
  await setExerciseVisibility(id, false);
  refreshPublicationPaths(portfolioId);
  revalidatePath("/admin/meldingen");
}

export async function toggleReportedExerciseVisibilityAction(formData: FormData) {
  const id = stringValue(formData, "exerciseId");
  const portfolioId = stringValue(formData, "portfolioId");
  await requirePortfolioManagement(portfolioId);
  const visible = stringValue(formData, "visible") === "true";
  if (!id || !portfolioId) return;
  const portfolio = await getAdminPortfolioAny(portfolioId);
  if (!portfolio || ![...(portfolio.exercises ?? []), ...portfolio.sections.flatMap((section) => section.exercises)].some((exercise) => exercise.id === id)) throw new Error("Oefening niet gevonden.");
  try { await setExerciseVisibility(id, visible); } catch { return { error: "De zichtbaarheid kon niet worden opgeslagen. Probeer opnieuw." }; }
  refreshPublicationPaths(portfolioId);
  revalidatePath("/admin/meldingen");
}

function parsePublicationWindow(formData: FormData) {
  const fromInput = stringValue(formData, "publishFrom");
  const untilInput = stringValue(formData, "publishUntil");
  const publishFrom = fromInput ? parseBrusselsDateTime(fromInput) : null;
  const publishUntil = untilInput ? parseBrusselsDateTime(untilInput) : null;
  if ((fromInput && !publishFrom) || (untilInput && !publishUntil)) throw new Error("Gebruik een geldige datum en tijd in Europe/Brussels.");
  if (publishFrom && publishUntil && Date.parse(publishFrom) > Date.parse(publishUntil)) throw new Error("De einddatum moet na de begindatum liggen.");
  return { publishFrom, publishUntil };
}

async function requireSpaceManagement(learningSpaceId: string) {
  const user = await requireAdminUser();
  if (!learningSpaceId) throw new Error("Leeromgeving niet gevonden.");
  await requireLearningSpaceManagement(user, learningSpaceId);
  return user;
}

async function requireSpaceConfiguration(learningSpaceId: string) {
  const user = await requireAdminUser();
  if (!learningSpaceId) throw new Error("Leeromgeving niet gevonden.");
  await requireLearningSpaceConfiguration(user, learningSpaceId);
  return user;
}

async function requirePortfolioManagement(portfolioId: string) {
  const portfolio = portfolioId ? await getAdminPortfolioAny(portfolioId) : null;
  if (!portfolio) throw new Error("Portfolio niet gevonden.");
  await requireSpaceManagement(portfolio.learningSpaceId);
  return portfolio;
}

async function requireExerciseNoteManagement(id: string) {
  const exercise = await getAdminExercise(id);
  if (!exercise) throw new Error("Oefening niet gevonden.");
  await requireSpaceManagement(exercise.learningSpaceId);
  const space = await getLearningSpace(exercise.learningSpaceId);
  if (!space) throw new Error("Leeromgeving niet gevonden.");
  return { exercise, space };
}

async function requireErrorReportManagement(id: string) {
  const learningSpaceId = id ? await getErrorReportLearningSpaceId(id) : null;
  if (!learningSpaceId) throw new Error("Foutmelding niet gevonden.");
  await requireSpaceManagement(learningSpaceId);
  return learningSpaceId;
}

async function requireErrorReportThreadManagement(threadId: string) {
  const learningSpaceId = threadId ? await getErrorReportThreadLearningSpaceId(threadId) : null;
  if (!learningSpaceId) throw new Error("Foutmelding niet gevonden.");
  await requireSpaceManagement(learningSpaceId);
  return learningSpaceId;
}

async function refreshErrorReportIssuePaths(learningSpaceId: string, studentViews = false) {
  revalidatePath("/admin/meldingen");
  revalidatePath("/admin");
  if (studentViews) revalidatePath("/mijn-meldingen");
  const learningSpace = await getLearningSpace(learningSpaceId);
  if (learningSpace) {
    revalidatePath(`/admin/${encodeURIComponent(learningSpace.slug)}/foutmeldingen`);
    if (studentViews) revalidatePath(`/${encodeURIComponent(learningSpace.slug)}`);
  }
}

function normalizeExternalResourceUrl(value: string, label: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048) throw new Error(`De URL voor ${label} is te lang.`);
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error();
    return url.toString();
  } catch {
    throw new Error(`Gebruik een geldige http(s)-URL voor ${label}.`);
  }
}

function stringValue(formData: FormData, key: string) {
  return String(formData.get(key) ?? "").trim();
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /unique|constraint/i.test(error.message);
}

function learningSpaceInput(formData: FormData, initialCreation = false): LearningSpaceInput {
  const subjectId = stringValue(formData, "subjectId");
  const themeLabelSingular = formData.has("themeLabelSingular") ? String(formData.get("themeLabelSingular") ?? "") : undefined;
  const themeLabelPlural = formData.has("themeLabelPlural") ? String(formData.get("themeLabelPlural") ?? "") : undefined;
  const sectionLabelSingular = formData.has("sectionLabelSingular") ? String(formData.get("sectionLabelSingular") ?? "") : undefined;
  const sectionLabelPlural = formData.has("sectionLabelPlural") ? String(formData.get("sectionLabelPlural") ?? "") : undefined;
  const collectionLabelSingular = formData.has("collectionLabelSingular") ? String(formData.get("collectionLabelSingular") ?? "") : undefined;
  const collectionLabelPlural = formData.has("collectionLabelPlural") ? String(formData.get("collectionLabelPlural") ?? "") : undefined;
  const exerciseLabelSingular = formData.has("exerciseLabelSingular") ? String(formData.get("exerciseLabelSingular") ?? "") : undefined;
  const exerciseLabelPlural = formData.has("exerciseLabelPlural") ? String(formData.get("exerciseLabelPlural") ?? "") : undefined;
  const exerciseLabelShort = formData.has("exerciseLabelShort") ? String(formData.get("exerciseLabelShort") ?? "") : undefined;
  const name = stringValue(formData, "name");
  const slug = stringValue(formData, "slug").toLowerCase();
  const shortLabel = stringValue(formData, "shortLabel");
  const description = stringValue(formData, "description") || (initialCreation ? initialLearningSpaceDescription(collectionLabelPlural, exerciseLabelPlural) : DEFAULT_LEARNING_SPACE_DESCRIPTION);
  const cardColorInput = stringValue(formData, "cardColor");
  const hasRoleSources = Boolean(formData.get("primaryProviderType"));
  const requestedSourceType = stringValue(formData, hasRoleSources ? "primaryProviderType" : "sourceType");
  const sourceType: LearningSpaceInput["sourceType"] = parseProviderType(requestedSourceType);
  const localSourcePath = stringValue(formData, "localSourcePath");
  const oneDriveDriveId = stringValue(formData, "oneDriveDriveId");
  const oneDriveFolderId = stringValue(formData, "oneDriveFolderId");
  const oneDriveFolderPath = stringValue(formData, "oneDriveFolderPath");
  const googleDriveFolderId = stringValue(formData, "googleDriveFolderId");
  const googleDriveFolderLabel = stringValue(formData, "googleDriveFolderLabel");
  const sortOrderValue = stringValue(formData, "sortOrder");
  const sortOrder = sortOrderValue ? Number(sortOrderValue) : undefined;
  const levelPresentation = formData.has("levelSymbol_opwarmer")
    ? validateExerciseLevelPresentation(Object.fromEntries(EXERCISE_LEVELS.map((level: ExerciseLevel) => [level, {
      displayName: stringValue(formData, `levelName_${level}`),
      symbolId: stringValue(formData, `levelSymbol_${level}`),
      count: stringValue(formData, `levelCount_${level}`),
      color: stringValue(formData, `levelColor_${level}`),
      showPublicBackground: formData.has(`levelShowPublicBackground_${level}`),
    }])))
    : undefined;
  if (!subjectId) throw new SubjectSelectionError("Kies een vak.");
  if (!name || !shortLabel || description.length > 240 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new Error("Gebruik geldige algemene instellingen.");
  if (cardColorInput && !isHexColor(cardColorInput)) throw new Error("Kies een geldige kaartkleur.");
  if (sortOrder !== undefined && (!Number.isFinite(sortOrder) || sortOrder < 0)) throw new Error("De interne volgorde is ongeldig.");
  const common = { subjectId, themeLabelSingular, themeLabelPlural, sectionLabelSingular, sectionLabelPlural, collectionLabelSingular, collectionLabelPlural, exerciseLabelSingular, exerciseLabelPlural, exerciseLabelShort, name, slug, shortLabel, description, cardColor: normalizeHexColor(cardColorInput, DEFAULT_LEARNING_SPACE_COLOR), sortOrder, sourceType, levelPresentation };
  if (!hasRoleSources) {
    if (sourceType === "local") return { ...common, localSourcePath: localSourcePath ? path.resolve(localSourcePath) : null };
    if (sourceType === "onedrive") {
      if (!oneDriveDriveId || !oneDriveFolderId) throw new Error("Vul OneDrive drive- en map-ID in.");
      return { ...common, oneDriveDriveId, oneDriveFolderId, oneDriveFolderPath: oneDriveFolderPath || null };
    }
    if (!googleDriveFolderId || !/^[A-Za-z0-9_-]+$/.test(googleDriveFolderId)) throw new Error("Vul een geldige Google Drive folder-ID in.");
    if (googleDriveFolderLabel.length > 240) throw new Error("Het Google Drive-label is te lang.");
    return { ...common, googleDriveFolderId, googleDriveFolderLabel: googleDriveFolderLabel || null };
  }
  const primarySource = roleSourceInput(formData, "primary", true)!;
  const mirrorSource = formData.get("mirrorEnabled") === "true" ? roleSourceInput(formData, "mirror", true) : null;
  return { ...common, primarySource, mirrorSource };
}

function roleSourceInput(formData: FormData, prefix: "primary" | "mirror", required: boolean): LearningSpaceSourceInput | null {
  const providerValue = stringValue(formData, `${prefix}ProviderType`);
  if (!providerValue && !required) return null;
  const providerType = parseProviderType(providerValue);
  if (providerType === "local") {
    const sourcePath = stringValue(formData, `${prefix}LocalSourcePath`);
    return { providerType, localSourcePath: sourcePath ? path.resolve(sourcePath) : null };
  }
  if (providerType === "onedrive") {
    const driveId = stringValue(formData, `${prefix}OneDriveDriveId`);
    const folderId = stringValue(formData, `${prefix}OneDriveFolderId`);
    if (!driveId || !folderId) throw new Error(`Vul voor de ${prefix === "primary" ? "primaire bron" : "mirror"} de OneDrive drive- en map-ID in.`);
    return { providerType, oneDriveDriveId: driveId, oneDriveFolderId: folderId, oneDriveFolderPath: stringValue(formData, `${prefix}OneDriveFolderPath`) || null };
  }
  const folderId = stringValue(formData, `${prefix}GoogleDriveFolderId`);
  const label = stringValue(formData, `${prefix}GoogleDriveFolderLabel`);
  if (!folderId || !/^[A-Za-z0-9_-]+$/.test(folderId)) throw new Error(`Vul voor de ${prefix === "primary" ? "primaire bron" : "mirror"} een geldige Google Drive folder-ID in.`);
  if (label.length > 240) throw new Error("Het Google Drive-label is te lang.");
  return { providerType, googleDriveFolderId: folderId, googleDriveFolderLabel: label || null };
}

function parseProviderType(value: string): LearningSpaceInput["sourceType"] {
  if (value === "onedrive" || value === "google_drive") return value;
  return "local";
}

async function assignOwnedStorageConnections(
  input: LearningSpaceInput,
  userId: string,
  existing?: Awaited<ReturnType<typeof getLearningSpace>> | null,
): Promise<LearningSpaceInput> {
  type CurrentSource = NonNullable<typeof existing>["primarySource"] | undefined | null;
  // A stored connection carries its owner's OneDrive access. Another user's
  // connection may only keep serving the exact drive/folder it already serves;
  // choosing another location always uses the acting user's own connection.
  const connectionFor = async (
    location: { oneDriveDriveId?: string | null; oneDriveFolderId?: string | null },
    current: CurrentSource,
  ): Promise<string> => {
    if (current?.providerType === "onedrive" && current.storageConnectionId) {
      const sameLocation = current.oneDriveDriveId === (location.oneDriveDriveId ?? null)
        && current.oneDriveFolderId === (location.oneDriveFolderId ?? null);
      if (sameLocation) return current.storageConnectionId;
      const currentConnection = await getStorageConnection(current.storageConnectionId);
      if (currentConnection?.ownerUserId === userId) return current.storageConnectionId;
    }
    return (await ensureStorageConnection(userId, "onedrive")).id;
  };
  const withConnection = async (source: LearningSpaceSourceInput, current: CurrentSource): Promise<LearningSpaceSourceInput> => {
    if (source.providerType !== "onedrive" || source.storageConnectionId) return source;
    return { ...source, storageConnectionId: await connectionFor(source, current) };
  };

  if (!input.primarySource) {
    if (input.sourceType !== "onedrive" || input.storageConnectionId) return input;
    return { ...input, storageConnectionId: await connectionFor(input, existing?.primarySource) };
  }

  return {
    ...input,
    primarySource: await withConnection(input.primarySource, existing?.primarySource),
    mirrorSource: input.mirrorSource
      ? await withConnection(input.mirrorSource, existing?.mirrorSource)
      : input.mirrorSource,
  };
}

function refreshPublicationPaths(portfolioId: string) {
  revalidatePath("/");
  revalidatePath(`/portfolio/${portfolioId}`);
  revalidatePath("/admin");
  revalidatePath(`/admin/portfolio/${portfolioId}`);
}

function refreshExerciseNotePaths(exercise: { id: string; portfolioId: string }, spaceSlug: string) {
  refreshPublicationPaths(exercise.portfolioId);
  revalidatePath(`/admin/${encodeURIComponent(spaceSlug)}/portfolio/${encodeURIComponent(exercise.portfolioId)}`);
  revalidatePath(`/admin/${encodeURIComponent(spaceSlug)}/oefening/${encodeURIComponent(exercise.id)}`);
  revalidatePath(`/admin/${encodeURIComponent(spaceSlug)}/foutmeldingen`);
  revalidatePath(`/${encodeURIComponent(spaceSlug)}/oefening/${encodeURIComponent(exercise.id)}`);
}

export type { ChildVisibilityMode, PortfolioVisibilityMode };

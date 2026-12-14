"use client";

import { MutationFeedbackForm } from "./mutation-feedback-form";

import { Check, Pin, PinOff, RotateCcw, Search, Trash2, TriangleAlert } from "lucide-react";
import Link from "@/app/components/app-link";
import { useMemo, useReducer } from "react";

import { deleteErrorReportAction, deleteOldDoneErrorThreadsAction, errorReportStatusAction, errorReportThreadPinAction, errorReportThreadStatusAction, toggleReportedExerciseVisibilityAction } from "@/app/admin/actions";
import { ConfirmActionButton } from "@/app/components/confirm-action-button";
import { ExerciseNoteButton } from "@/app/components/exercise-note-button";
import { ErrorReportNoteForm } from "@/app/components/error-report-note-form";
import { ErrorReportResponseButton } from "@/app/components/error-report-response-button";
import { ErrorReportSortControls } from "@/app/components/error-report-sort-controls";
import { PublicationStatus } from "@/app/components/publication-status";
import { DEFAULT_COLLECTION_LABEL_SINGULAR, DEFAULT_EXERCISE_LABEL_SINGULAR, formatTerminologyLabel } from "@/lib/collection-terminology";
import {
  errorReportViewReducer,
  filterGroupedErrorReportThreads,
  groupedErrorReportThreadPortfolioFilterOptions,
  initialErrorReportViewState,
  openGroupedErrorReportThreadGroups,
  sortGroupedErrorReportThreads,
} from "@/lib/error-report-sort";
import type { ErrorReportDocumentKind, ErrorReportIssueDetail, ErrorReportThreadIssueDetail, GroupedErrorReportThread } from "@/lib/repositories";

export function GroupedErrorReportThreadInbox({ threads, issuesByThread, learningSpaceId, oldDoneCount, spaceSlug, collectionLabelSingular = DEFAULT_COLLECTION_LABEL_SINGULAR, exerciseLabelSingular = DEFAULT_EXERCISE_LABEL_SINGULAR }: {
  threads: GroupedErrorReportThread[];
  issuesByThread: Record<string, ErrorReportThreadIssueDetail[]>;
  learningSpaceId: string;
  oldDoneCount: number;
  spaceSlug: string;
  collectionLabelSingular?: string;
  exerciseLabelSingular?: string;
}) {
  const [state, dispatch] = useReducer(errorReportViewReducer, initialErrorReportViewState);
  const portfolios = useMemo(() => groupedErrorReportThreadPortfolioFilterOptions(threads), [threads]);
  const openGroups = useMemo(
    () => openGroupedErrorReportThreadGroups(threads, state.sortMode, state.selectedPortfolio),
    [threads, state.sortMode, state.selectedPortfolio],
  );
  const done = useMemo(
    () => sortGroupedErrorReportThreads(
      filterGroupedErrorReportThreads(threads, state.selectedPortfolio).filter((thread) => thread.status === "DONE"),
      state.sortMode,
    ),
    [threads, state.sortMode, state.selectedPortfolio],
  );

  return <>
    <ErrorReportSortControls
      sort={state.sortMode}
      selectedPortfolio={state.selectedPortfolio}
      portfolios={portfolios}
      collectionLabelSingular={collectionLabelSingular}
      onSort={(sortMode) => dispatch({ type: "sort", sortMode })}
      onPortfolioChange={(portfolioId) => dispatch({ type: "filter", portfolioId })}
      onReset={() => dispatch({ type: "reset-filter" })}
    />
    <GroupedErrorReportThreadGroup title="PINNED" threads={openGroups.pinned} issuesByThread={issuesByThread} spaceSlug={spaceSlug} collectionLabelSingular={collectionLabelSingular} exerciseLabelSingular={exerciseLabelSingular} />
    <GroupedErrorReportThreadGroup title="TO DO" threads={openGroups.todo} issuesByThread={issuesByThread} spaceSlug={spaceSlug} collectionLabelSingular={collectionLabelSingular} exerciseLabelSingular={exerciseLabelSingular} />
    <details className="report-group done-group">
      <summary><h2>DONE <span>{done.length}</span></h2></summary>
      {oldDoneCount > 0 ? <div className="done-group-actions"><ConfirmActionButton
        action={deleteOldDoneErrorThreadsAction} successMessage="Oude afgewerkte meldingen verwijderd." errorMessage="De actie kon niet worden uitgevoerd. Probeer opnieuw."
        fields={{ learningSpaceId }}
        className="danger-button"
        label={<><Trash2 size={16} aria-hidden />Verwijder DONE ouder dan 2 weken</>}
        confirmTitle="Afgewerkte meldingen verwijderen"
        confirmText={`${oldDoneCount} ${oldDoneCount === 1 ? "afgewerkte thread wordt" : "afgewerkte threads worden"} permanent verwijderd, inclusief alle onderliggende meldingen.`}
      /></div> : null}
      <GroupedErrorReportThreadCards threads={done} issuesByThread={issuesByThread} spaceSlug={spaceSlug} collectionLabelSingular={collectionLabelSingular} exerciseLabelSingular={exerciseLabelSingular} />
    </details>
  </>;
}

function GroupedErrorReportThreadGroup({ title, threads, issuesByThread, spaceSlug, collectionLabelSingular, exerciseLabelSingular }: {
  title: string;
  threads: GroupedErrorReportThread[];
  issuesByThread: Record<string, ErrorReportThreadIssueDetail[]>;
  spaceSlug: string;
  collectionLabelSingular: string;
  exerciseLabelSingular: string;
}) {
  return <section className="report-group"><h2>{title} <span>{threads.length}</span></h2><GroupedErrorReportThreadCards threads={threads} issuesByThread={issuesByThread} spaceSlug={spaceSlug} collectionLabelSingular={collectionLabelSingular} exerciseLabelSingular={exerciseLabelSingular} /></section>;
}

export function GroupedErrorReportThreadCards({ threads, issuesByThread, spaceSlug, collectionLabelSingular = DEFAULT_COLLECTION_LABEL_SINGULAR, exerciseLabelSingular = DEFAULT_EXERCISE_LABEL_SINGULAR }: {
  threads: GroupedErrorReportThread[];
  issuesByThread: Record<string, ErrorReportThreadIssueDetail[]>;
  spaceSlug: string;
  collectionLabelSingular?: string;
  exerciseLabelSingular?: string;
}) {
  return threads.length === 0
    ? <p className="empty-state">Geen meldingen.</p>
    : <div className="report-card-list">{threads.map((thread) => <GroupedErrorReportThreadCard key={thread.id} thread={thread} issues={issuesByThread[thread.id] ?? []} spaceSlug={spaceSlug} collectionLabelSingular={collectionLabelSingular} exerciseLabelSingular={exerciseLabelSingular} />)}</div>;
}

export function errorReportDocumentLabel(kind: ErrorReportDocumentKind): string {
  if (kind === "assignment") return "Opgaven";
  if (kind === "final_solutions") return "Eindoplossingen";
  if (kind === "exercise_solution") return "Uitwerking";
  return "Hints";
}

export function errorReportLocationLabel(issue: Pick<ErrorReportThreadIssueDetail, "documentKind" | "variant">): string {
  if (issue.variant !== "alternative") return errorReportDocumentLabel(issue.documentKind);
  if (issue.documentKind === "exercise_solution") return "Alternatieve uitwerking";
  return `${errorReportDocumentLabel(issue.documentKind)} - Alternatieve uitwerking`;
}

function GroupedErrorReportThreadCard({ thread, issues, spaceSlug, collectionLabelSingular, exerciseLabelSingular }: {
  thread: GroupedErrorReportThread;
  issues: ErrorReportThreadIssueDetail[];
  spaceSlug: string;
  collectionLabelSingular: string;
  exerciseLabelSingular: string;
}) {
  const todo = thread.status === "TODO";
  const previewHref = thread.exerciseId
    ? `/admin/${encodeURIComponent(spaceSlug)}/oefening/${encodeURIComponent(thread.exerciseId)}`
    : null;
  const reportLabel = `${thread.reportCount} ${thread.reportCount === 1 ? "melding" : "meldingen"}`;
  const canToggleVisibility = thread.exerciseId !== null && thread.solutionStatus !== null && thread.solutionConfiguredVisible !== null;
  const collectionLabel = formatTerminologyLabel(collectionLabelSingular, "standalone");
  const exerciseLabel = formatTerminologyLabel(exerciseLabelSingular, "standalone");
  const exerciseLabelInline = formatTerminologyLabel(exerciseLabelSingular, "inline");

  return <article className="report-card">
    <div className="report-card-heading">
      <div>
        <strong>{collectionLabel} {thread.portfolioCode}: {thread.portfolioTitle}</strong>
        <span className="report-exercise-context">
          {thread.isMatchedExercise && thread.sectionTitle ? `${thread.sectionTitle} - ` : ""}{exerciseLabel} {thread.exerciseCode}
          {!thread.isMatchedExercise ? <span className="report-unmatched-warning" title="Niet automatisch gekoppeld" aria-label="Niet automatisch gekoppeld" role="img"><TriangleAlert size={17} aria-hidden /></span> : null}
        </span>
      </div>
      <div className="report-actions">
        {previewHref ? <Link href={previewHref} className="icon-button" title={`${exerciseLabel} als admin bekijken`} aria-label={`${exerciseLabel} als admin bekijken`}><Search size={16} aria-hidden /></Link> : null}
        {canToggleVisibility ? <MutationFeedbackForm action={toggleReportedExerciseVisibilityAction} errorMessage="De wijziging kon niet worden opgeslagen. Probeer opnieuw.">
          <input type="hidden" name="exerciseId" value={thread.exerciseId!} />
          <input type="hidden" name="portfolioId" value={thread.portfolioId} />
          <input type="hidden" name="visible" value={String(!thread.solutionConfiguredVisible)} />
          <button className="status-action" title="Zichtbaarheid wisselen" aria-label="Zichtbaarheid wisselen"><PublicationStatus status={thread.solutionStatus!} /></button>
        </MutationFeedbackForm> : null}
        {thread.exerciseId ? <ExerciseNoteButton
          exerciseId={thread.exerciseId}
          exerciseCode={thread.exerciseCode}
          exerciseLabelSingular={exerciseLabelSingular}
          noteLabel={thread.noteLabel}
          customNote={thread.customNote}
          notePosition={thread.notePosition ?? "above_solution"}
          returnContext="error-inbox"
        /> : null}
        <MutationFeedbackForm action={errorReportThreadPinAction} errorMessage="De wijziging kon niet worden opgeslagen. Probeer opnieuw.">
          <input type="hidden" name="threadId" value={thread.id} />
          <button className="icon-button" title={thread.pinned ? "Melding losmaken" : "Melding pinnen"} aria-label={thread.pinned ? "Melding losmaken" : "Melding pinnen"}>{thread.pinned ? <PinOff size={16} aria-hidden /> : <Pin size={16} aria-hidden />}</button>
        </MutationFeedbackForm>
        <MutationFeedbackForm action={errorReportThreadStatusAction} errorMessage="De wijziging kon niet worden opgeslagen. Probeer opnieuw.">
          <input type="hidden" name="threadId" value={thread.id} />
          <input type="hidden" name="status" value={todo ? "DONE" : "TODO"} />
          <button className="icon-button" title={todo ? "Markeren als afgewerkt" : "Terugzetten naar TO DO"} aria-label={todo ? "Markeren als afgewerkt" : "Terugzetten naar TO DO"}>{todo ? <Check size={16} aria-hidden /> : <RotateCcw size={16} aria-hidden />}</button>
        </MutationFeedbackForm>
      </div>
    </div>
    <div className="report-location-summary" aria-label="Foutlocaties">
      {issues.map((issue) => <span key={issue.issueId} className="report-location-chip">
        {errorReportLocationLabel(issue)}{issues.length > 1 || issue.reportCount > 1 ? ` · ${issue.reportCount}` : ""}
      </span>)}
    </div>
    <div className="report-content">
      <ThreadReportDetails thread={thread} issues={issues} reportLabel={reportLabel} exerciseLabelSingular={exerciseLabelInline} />
      <ErrorReportNoteForm threadId={thread.id} note={thread.adminNote} />
    </div>
  </article>;
}

function ThreadReportDetails({ thread, issues, reportLabel, exerciseLabelSingular }: {
  thread: GroupedErrorReportThread;
  issues: ErrorReportThreadIssueDetail[];
  reportLabel: string;
  exerciseLabelSingular: string;
}) {
  const activityDate = thread.latestReportAt ?? thread.updatedAt;
  return <details className="issue-report-details">
    <summary>{reportLabel} • laatste: {formatReportDate(activityDate)}{thread.status === "DONE" && thread.completedAt ? ` • afgewerkt: ${formatReportCompletionDate(thread.completedAt)}` : ""}</summary>
    <div className="issue-report-list">{issues.map((issue) => <section key={issue.issueId} className="issue-report-location">
      <h3>{errorReportLocationLabel(issue)}</h3>
      <div className="issue-report-stack">{issue.reports.map((report) => {
        const treated = isErrorReportTreated(report);
        const reporterLabel = report.reporterDisplayName ?? report.reporterName ?? "Onbekende melder";
        return <article key={report.id} className={`issue-report-item ${treated ? "is-treated" : "is-unhandled"}`} aria-label={treated ? "Eerder afgehandelde melding" : "Onbehandelde melding"}>
          <div className="issue-report-item-heading">
            <p className="report-message">{report.message}</p>
            <div className="issue-report-actions">
              <ErrorReportResponseButton reportId={report.id} exerciseCode={thread.exerciseCode} exerciseLabelSingular={exerciseLabelSingular} locationLabel={errorReportLocationLabel(issue)} reporterLabel={reporterLabel} teacherResponse={report.teacherResponse} />
              <MutationFeedbackForm action={errorReportStatusAction} errorMessage="De wijziging kon niet worden opgeslagen. Probeer opnieuw.">
                <input type="hidden" name="id" value={report.id} />
                <input type="hidden" name="status" value={treated ? "OPEN" : "DONE"} />
                <button className="icon-button report-item-action report-status-button" title={treated ? "Heropen melding" : "Markeer als afgewerkt"} aria-label={treated ? "Heropen melding" : "Markeer als afgewerkt"}>{treated ? <RotateCcw size={15} aria-hidden /> : <Check size={15} aria-hidden />}</button>
              </MutationFeedbackForm>
              <ConfirmActionButton
                action={deleteErrorReportAction} successMessage="Melding verwijderd." errorMessage="De actie kon niet worden uitgevoerd. Probeer opnieuw."
                fields={{ id: report.id }}
                className="icon-button report-item-action report-delete-button"
                label={<Trash2 size={15} aria-hidden />}
                confirmTitle="Melding verwijderen"
                confirmText={errorReportDeleteConfirmText(thread)}
              />
            </div>
          </div>
          <p className="report-reporter">{reporterLabel} · {formatReportDate(report.createdAt)}</p>
        </article>;
      })}</div>
    </section>)}</div>
  </details>;
}

export function isErrorReportTreated(
  report: Pick<ErrorReportIssueDetail, "handledAt">,
): boolean {
  return report.handledAt !== null;
}

export function errorReportDeleteConfirmText(thread: Pick<GroupedErrorReportThread, "reportCount" | "adminNote">): string {
  if (thread.reportCount !== 1) return "Deze individuele melding wordt permanent verwijderd.";
  if (thread.adminNote.trim()) return "Deze individuele melding wordt permanent verwijderd. Dit is de laatste melding in de thread; ook de volledige thread en de bijbehorende adminnotitie verdwijnen permanent.";
  return "Deze individuele melding wordt permanent verwijderd. Omdat dit de laatste melding is, verdwijnt ook de lege thread.";
}

function formatReportDate(value: string) {
  return new Intl.DateTimeFormat("nl-BE", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Brussels" }).format(new Date(value));
}

function formatReportCompletionDate(value: string) {
  return new Intl.DateTimeFormat("nl-BE", { dateStyle: "medium", timeZone: "Europe/Brussels" }).format(new Date(value));
}

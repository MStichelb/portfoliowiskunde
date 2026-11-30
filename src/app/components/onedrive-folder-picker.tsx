"use client";

import { ArrowUp, Check, ChevronRight, Folder, FolderOpen, RefreshCw, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { OneDriveFolderBrowseResult, OneDriveFolderLocation } from "@/lib/onedrive-folder-browser";

export interface OneDriveFolderFieldNames {
  driveId: string;
  folderId: string;
  folderPath: string;
}

export interface OneDriveFolderValues {
  driveId: string;
  folderId: string;
  folderPath: string;
}

interface OneDriveFolderPickerProps {
  fieldNames: OneDriveFolderFieldNames;
  initial?: Partial<OneDriveFolderValues>;
}

type BrowserState = { status: "loading" } | OneDriveFolderBrowseResult;

export function OneDriveFolderPicker({ fieldNames, initial }: OneDriveFolderPickerProps) {
  const [values, setValues] = useState<OneDriveFolderValues>({
    driveId: initial?.driveId ?? "",
    folderId: initial?.folderId ?? "",
    folderPath: initial?.folderPath ?? "",
  });
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);
  const choose = (folder: OneDriveFolderLocation) => {
    setValues({ driveId: folder.driveId, folderId: folder.id, folderPath: folder.path || folder.name });
    close();
  };

  return <div className="onedrive-folder-picker field-full">
    <div className="onedrive-folder-picker-summary">
      <p className="onedrive-selected-folder" aria-live="polite">{selectedFolderLabel(values)}</p>
      <button ref={triggerRef} className="secondary-button onedrive-folder-picker-trigger" type="button" onClick={() => setOpen(true)}>
        <FolderOpen size={17} aria-hidden />
        <span>{values.folderId ? "Andere map kiezen" : "Map kiezen in OneDrive"}</span>
      </button>
    </div>
    {/* The chosen folder is submitted through the existing source fields; only the picker is visible. */}
    <input type="hidden" name={fieldNames.driveId} value={values.driveId} />
    <input type="hidden" name={fieldNames.folderId} value={values.folderId} />
    <input type="hidden" name={fieldNames.folderPath} value={values.folderPath} />
    {open ? <OneDriveFolderDialog onClose={close} onChoose={choose} /> : null}
  </div>;
}

function OneDriveFolderDialog({ onClose, onChoose }: { onClose: () => void; onChoose: (folder: OneDriveFolderLocation) => void }) {
  const [folderId, setFolderId] = useState<string | null>(null);
  const [state, setState] = useState<BrowserState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const navigate = (nextFolderId: string) => { setState({ status: "loading" }); setFolderId(nextFolderId); };
  const retry = () => { setState({ status: "loading" }); setAttempt((value) => value + 1); };

  useEffect(() => {
    const controller = new AbortController();
    const query = folderId ? `?folderId=${encodeURIComponent(folderId)}` : "";
    fetch(`/api/onedrive/folders${query}`, { credentials: "same-origin", cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json().catch(() => null) as OneDriveFolderBrowseResult | null;
        if (controller.signal.aborted) return;
        setState(payload && "status" in payload ? payload : { status: "error", message: "De mappen in OneDrive konden niet worden geladen. Probeer opnieuw." });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: "error", message: "De mappen in OneDrive konden niet worden geladen. Probeer opnieuw." });
      });
    return () => controller.abort();
  }, [folderId, attempt]);

  useEffect(() => {
    closeRef.current?.focus();
    // Capture phase: close only this picker, not a surrounding dialog such as the creation wizard.
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", closeOnEscape, true);
    return () => window.removeEventListener("keydown", closeOnEscape, true);
  }, [onClose]);

  const current = state.status === "ok" ? state : null;
  const dialog = <div className="confirm-backdrop onedrive-folder-picker-backdrop" role="presentation">
    <div className="student-access-dialog onedrive-folder-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="student-access-dialog-heading">
        <h2 id={titleId}>Map kiezen in OneDrive</h2>
        <button ref={closeRef} className="icon-button" type="button" onClick={onClose} aria-label="Sluiten" title="Sluiten"><X size={18} aria-hidden /></button>
      </div>
      <div className="onedrive-folder-location">
        <button className="icon-button" type="button" disabled={!current?.folder.parentId} onClick={() => current?.folder.parentId && navigate(current.folder.parentId)} aria-label="Naar bovenliggende map" title="Naar bovenliggende map"><ArrowUp size={17} aria-hidden /></button>
        <span className="onedrive-folder-breadcrumb">{current ? breadcrumb(current.folder) : "Mijn bestanden"}</span>
      </div>
      <div className="onedrive-folder-list" aria-busy={state.status === "loading"}>
        {state.status === "loading" ? <p className="empty-state compact-empty">Mappen laden…</p> : null}
        {state.status === "not-connected" ? <p className="empty-state compact-empty">{state.message} <Link href="/admin/verbindingen" target="_blank">Naar Verbindingen</Link></p> : null}
        {state.status === "error" ? <div className="onedrive-folder-error">
          <p className="empty-state compact-empty" role="alert">{state.message}</p>
          <button className="secondary-button" type="button" onClick={retry}><RefreshCw size={16} aria-hidden /> Opnieuw proberen</button>
        </div> : null}
        {current ? current.children.length ? <ul>
          {current.children.map((child) => <li key={child.id}>
            <button className="onedrive-folder-row" type="button" onClick={() => navigate(child.id)}>
              <Folder size={17} aria-hidden /><span>{child.name}</span><ChevronRight size={16} aria-hidden />
            </button>
          </li>)}
        </ul> : <p className="empty-state compact-empty">Deze map bevat geen submappen.</p> : null}
      </div>
      <div className="onedrive-folder-actions">
        <button className="secondary-button" type="button" onClick={onClose}>Annuleren</button>
        <button className="primary-button" type="button" disabled={!current} onClick={() => current && onChoose(current.folder)}>
          <Check size={17} aria-hidden /> Deze map gebruiken
        </button>
      </div>
    </div>
  </div>;
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}

export function selectedFolderLabel(values: Pick<OneDriveFolderValues, "folderId" | "folderPath">): string {
  if (!values.folderId) return "Nog geen OneDrive-map gekozen.";
  const path = values.folderPath.trim();
  return path ? `Gekozen map: ${path.split("/").filter(Boolean).join(" › ")}` : "Gekozen map: ingesteld via map-ID";
}

function breadcrumb(folder: OneDriveFolderLocation): string {
  return ["Mijn bestanden", ...folder.path.split("/").filter(Boolean)].join(" › ");
}

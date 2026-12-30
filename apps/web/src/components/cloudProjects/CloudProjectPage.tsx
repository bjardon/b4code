import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  CloudProjectDetail,
  CloudProjectMemberRole,
  CloudProjectPointer,
} from "@t3tools/contracts/cloudProjects";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  CloudIcon,
  CopyIcon,
  ExternalLinkIcon,
  Link2Icon,
  MessageSquarePlusIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SaveIcon,
  Settings2Icon,
  Trash2Icon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { readNewThreadProjectRef } from "~/lib/newThreadProject";
import { ensureLocalApi } from "~/localApi";
import {
  cloudProjectsEnvironment,
  refreshCloudProjectDetail,
  refreshCloudProjectsStatus,
  useCloudProjectDetail,
  useCloudProjectsAnchorEnvironmentId,
  useCloudProjectsStatus,
} from "~/state/cloudProjects";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { AtlasConnectDialog } from "./AtlasConnectDialog";
import { CloudProjectSkillsSection } from "./CloudProjectSkillsSection";

const HTTP_URL_PATTERN = /^https?:\/\//i;

interface FieldDraft {
  readonly baseline: string;
  readonly value: string;
}

function PointerRow(props: {
  readonly pointer: CloudProjectPointer;
  readonly onEdit: (pointer: CloudProjectPointer) => void;
  readonly onRemove: (pointer: CloudProjectPointer) => void;
  readonly removing: boolean;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const isHttp = HTTP_URL_PATTERN.test(props.pointer.ref.trim());
  return (
    <div className="group flex min-w-0 items-start gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{props.pointer.tool}</Badge>
          {isHttp ? (
            <button
              type="button"
              className="inline-flex min-w-0 items-center gap-1 text-left text-sm font-medium text-foreground underline-offset-4 hover:underline"
              onClick={() => void ensureLocalApi().shell.openExternal(props.pointer.ref)}
            >
              <span className="truncate">{props.pointer.label}</span>
              <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
            </button>
          ) : (
            <span className="truncate text-sm font-medium text-foreground">
              {props.pointer.label}
            </span>
          )}
        </div>
        <p className="truncate font-mono text-xs text-muted-foreground" dir="ltr">
          {props.pointer.ref}
        </p>
        {props.pointer.hint.trim().length > 0 ? (
          <p className="text-xs text-muted-foreground">{props.pointer.hint}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Copy pointer reference`}
          onClick={() => copyToClipboard(props.pointer.ref)}
        >
          {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Edit pointer ${{ label: props.pointer.label }}`}
          onClick={() => props.onEdit(props.pointer)}
        >
          <PencilIcon aria-hidden />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={props.removing}
          aria-label={gt`Remove pointer ${{ label: props.pointer.label }}`}
          onClick={() => props.onRemove(props.pointer)}
        >
          <Trash2Icon aria-hidden />
        </Button>
      </div>
    </div>
  );
}

export function CloudProjectPage(props: { readonly cloudProjectId: string }) {
  const { cloudProjectId } = props;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { handleNewThread } = useHandleNewThread();

  const allProjects = useProjects();
  const allThreads = useVisibleThreadShells();
  const anchorEnvironmentId = useCloudProjectsAnchorEnvironmentId();

  const matchingProject =
    allProjects.find((project) => project.cloudProjectId === cloudProjectId) ?? null;
  const environmentId = matchingProject?.environmentId ?? anchorEnvironmentId;

  const statusResult = useCloudProjectsStatus(environmentId);
  const status = AsyncResult.getOrElse(statusResult, () => null);
  const detailResult = useCloudProjectDetail(environmentId, cloudProjectId);
  const detail: CloudProjectDetail | null = AsyncResult.getOrElse(detailResult, () => null);
  const loading = detailResult.waiting && detail === null;

  const updateCmd = useAtomCommand(cloudProjectsEnvironment.update, { reportFailure: false });
  const deleteCmd = useAtomCommand(cloudProjectsEnvironment.deleteProject, {
    reportFailure: false,
  });
  const upsertPointerCmd = useAtomCommand(cloudProjectsEnvironment.upsertPointer, {
    reportFailure: false,
  });
  const removePointerCmd = useAtomCommand(cloudProjectsEnvironment.removePointer, {
    reportFailure: false,
  });
  const shareCmd = useAtomCommand(cloudProjectsEnvironment.share, { reportFailure: false });
  const unshareCmd = useAtomCommand(cloudProjectsEnvironment.unshare, { reportFailure: false });
  const syncCmd = useAtomCommand(cloudProjectsEnvironment.sync, { reportFailure: false });

  const [nameEdit, setNameEdit] = useState<FieldDraft | null>(null);
  const [descriptionEdit, setDescriptionEdit] = useState<FieldDraft | null>(null);
  const [instructionsEdit, setInstructionsEdit] = useState<FieldDraft | null>(null);
  const [instructionsTab, setInstructionsTab] = useState<"edit" | "preview">("edit");
  const [savingMeta, setSavingMeta] = useState(false);
  const [savingInstructions, setSavingInstructions] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [pointerFormOpen, setPointerFormOpen] = useState(false);
  const [editingPointerId, setEditingPointerId] = useState<string | null>(null);
  const [pointerTool, setPointerTool] = useState("");
  const [pointerLabel, setPointerLabel] = useState("");
  const [pointerRef, setPointerRef] = useState("");
  const [pointerHint, setPointerHint] = useState("");
  const [savingPointer, setSavingPointer] = useState(false);
  const [removingPointerId, setRemovingPointerId] = useState<string | null>(null);

  const [shareEmail, setShareEmail] = useState("");
  const [shareRole, setShareRole] = useState<CloudProjectMemberRole>("member");
  const [sharing, setSharing] = useState(false);
  const [unsharingUserId, setUnsharingUserId] = useState<string | null>(null);

  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);

  const serverName = detail?.name ?? "";
  const serverDescription = detail?.description ?? "";
  const serverInstructions = detail?.instructions ?? "";
  const nameDraft =
    nameEdit !== null && nameEdit.baseline === serverName ? nameEdit.value : serverName;
  const descriptionDraft =
    descriptionEdit !== null && descriptionEdit.baseline === serverDescription
      ? descriptionEdit.value
      : serverDescription;
  const instructionsDraft =
    instructionsEdit !== null && instructionsEdit.baseline === serverInstructions
      ? instructionsEdit.value
      : serverInstructions;

  const localProjectId = detail?.localProjectId ?? matchingProject?.id ?? null;
  const projectThreads =
    localProjectId === null || environmentId === null
      ? []
      : allThreads
          .filter(
            (thread) =>
              thread.environmentId === environmentId &&
              thread.projectId === localProjectId &&
              thread.archivedAt === null,
          )
          .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const metaDirty =
    detail !== null &&
    (nameDraft.trim() !== detail.name || descriptionDraft.trim() !== detail.description);
  const instructionsDirty = detail !== null && instructionsDraft !== detail.instructions;
  const isOwner = detail?.role === "owner";

  const handleSaveMeta = async () => {
    if (environmentId === null || detail === null || nameDraft.trim().length === 0) return;
    setSavingMeta(true);
    const result = await updateCmd({
      environmentId,
      input: {
        cloudProjectId,
        name: nameDraft.trim(),
        description: descriptionDraft.trim(),
      },
    });
    setSavingMeta(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not update Cloud Project`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    setNameEdit(null);
    setDescriptionEdit(null);
    refreshCloudProjectDetail(environmentId, cloudProjectId);
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({ type: "success", title: gt`Saved project details` });
  };

  const handleSaveInstructions = async () => {
    if (environmentId === null || detail === null) return;
    setSavingInstructions(true);
    const result = await updateCmd({
      environmentId,
      input: {
        cloudProjectId,
        instructions: instructionsDraft,
      },
    });
    setSavingInstructions(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not save instructions`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    setInstructionsEdit(null);
    refreshCloudProjectDetail(environmentId, cloudProjectId);
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({ type: "success", title: gt`Saved instructions to Atlas` });
  };

  const handleSync = async () => {
    if (environmentId === null) return;
    setSyncing(true);
    const result = await syncCmd({ environmentId, input: {} });
    setSyncing(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not sync with Atlas`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshCloudProjectsStatus(environmentId);
    refreshCloudProjectDetail(environmentId, cloudProjectId);
  };

  const handleStartNewThread = () => {
    if (environmentId === null || localProjectId === null) return;
    void handleNewThread(readNewThreadProjectRef(scopeProjectRef(environmentId, localProjectId)));
  };

  const openAddPointer = () => {
    setEditingPointerId(null);
    setPointerTool("");
    setPointerLabel("");
    setPointerRef("");
    setPointerHint("");
    setPointerFormOpen(true);
  };

  const openEditPointer = (pointer: CloudProjectPointer) => {
    setEditingPointerId(pointer.id);
    setPointerTool(pointer.tool);
    setPointerLabel(pointer.label);
    setPointerRef(pointer.ref);
    setPointerHint(pointer.hint);
    setPointerFormOpen(true);
  };

  const handleSavePointer = async (event: React.FormEvent) => {
    event.preventDefault();
    if (
      environmentId === null ||
      pointerTool.trim().length === 0 ||
      pointerLabel.trim().length === 0 ||
      pointerRef.trim().length === 0
    ) {
      return;
    }
    setSavingPointer(true);
    const result = await upsertPointerCmd({
      environmentId,
      input: {
        cloudProjectId,
        ...(editingPointerId !== null ? { pointerId: editingPointerId } : {}),
        tool: pointerTool.trim().toLowerCase(),
        label: pointerLabel.trim(),
        ref: pointerRef.trim(),
        hint: pointerHint.trim(),
      },
    });
    setSavingPointer(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not save pointer`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    setPointerFormOpen(false);
    refreshCloudProjectDetail(environmentId, cloudProjectId);
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({ type: "success", title: gt`Saved pointer` });
  };

  const handleRemovePointer = async (pointer: CloudProjectPointer) => {
    if (environmentId === null) return;
    setRemovingPointerId(pointer.id);
    const result = await removePointerCmd({
      environmentId,
      input: { cloudProjectId, pointerId: pointer.id },
    });
    setRemovingPointerId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not remove pointer`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshCloudProjectDetail(environmentId, cloudProjectId);
    refreshCloudProjectsStatus(environmentId);
  };

  const handleShare = async (event: React.FormEvent) => {
    event.preventDefault();
    if (environmentId === null || shareEmail.trim().length === 0) return;
    setSharing(true);
    const result = await shareCmd({
      environmentId,
      input: {
        cloudProjectId,
        email: shareEmail.trim(),
        role: shareRole,
      },
    });
    setSharing(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not share project`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    setShareEmail("");
    refreshCloudProjectDetail(environmentId, cloudProjectId);
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({ type: "success", title: gt`Updated project sharing` });
  };

  const handleUnshare = async (userId: string) => {
    if (environmentId === null) return;
    setUnsharingUserId(userId);
    const result = await unshareCmd({
      environmentId,
      input: { cloudProjectId, userId },
    });
    setUnsharingUserId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not remove member`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    refreshCloudProjectDetail(environmentId, cloudProjectId);
    refreshCloudProjectsStatus(environmentId);
  };

  const handleDeleteProject = async () => {
    if (environmentId === null) return;
    setDeleting(true);
    const result = await deleteCmd({
      environmentId,
      input: { cloudProjectId },
    });
    setDeleting(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not delete Cloud Project`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    setDeleteConfirmOpen(false);
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({ type: "success", title: gt`Deleted Cloud Project` });
    void navigate({ to: "/" });
  };

  return (
    <SidebarInset className="flex h-dvh min-w-0 flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/70 px-6 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-info/12 text-info">
            <CloudIcon className="size-5" aria-hidden />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-lg font-semibold text-foreground">
                {detail?.name ?? matchingProject?.title ?? cloudProjectId}
              </h1>
              <Badge variant="outline">
                <T>Cloud</T>
              </Badge>
              {detail ? (
                <Badge variant="secondary">
                  {detail.role === "owner" ? <T>Owner</T> : <T>Member</T>}
                </Badge>
              ) : null}
            </div>
            {detail?.description ? (
              <p className="truncate text-xs text-muted-foreground">{detail.description}</p>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={syncing || environmentId === null}
            onClick={() => void handleSync()}
          >
            <RefreshCwIcon aria-hidden />
            <T>Sync</T>
          </Button>
          <Button size="sm" variant="outline" onClick={() => setConnectOpen(true)}>
            <Settings2Icon aria-hidden />
            <T>Atlas</T>
          </Button>
          <Button
            size="sm"
            disabled={localProjectId === null || environmentId === null}
            onClick={handleStartNewThread}
          >
            <MessageSquarePlusIcon aria-hidden />
            <T>New thread</T>
          </Button>
          {isOwner ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={gt`Delete Cloud Project`}
              onClick={() => setDeleteConfirmOpen(true)}
            >
              <Trash2Icon className="text-destructive" aria-hidden />
            </Button>
          ) : null}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 scrollbar-gutter-both">
        {status !== null && status.authState !== "signed_in" && detail === null ? (
          <div className="mx-auto max-w-xl rounded-xl border border-border/70 bg-card p-6 text-center">
            <CloudIcon className="mx-auto mb-3 size-8 text-info" aria-hidden />
            <h2 className="text-base font-medium text-foreground">
              <T>Connect Atlas to load this Cloud Project</T>
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              <T>
                Sign in once on Control Plane to sync instructions, pointers, skills, and sharing.
              </T>
            </p>
            <div className="mt-4">
              <Button onClick={() => setConnectOpen(true)}>
                <T>Connect Atlas</T>
              </Button>
            </div>
          </div>
        ) : loading ? (
          <p className="text-sm text-muted-foreground">
            <T>Loading Cloud Project from Atlas…</T>
          </p>
        ) : detail === null ? (
          <div className="mx-auto max-w-xl rounded-xl border border-border/70 bg-card p-6">
            <p className="text-sm text-muted-foreground">
              <T>This Cloud Project could not be loaded from Atlas.</T>
            </p>
            <div className="mt-3 flex gap-2">
              <Button size="sm" variant="outline" onClick={() => void handleSync()}>
                <T>Retry sync</T>
              </Button>
              <Button size="sm" variant="outline" onClick={() => setConnectOpen(true)}>
                <T>Atlas settings</T>
              </Button>
            </div>
          </div>
        ) : (
          <div className="mx-auto grid max-w-6xl gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
            <div className="grid min-w-0 content-start gap-6">
              <section className="min-w-0 rounded-xl border border-border/70 bg-card p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-foreground">
                    <T>Project details</T>
                  </h2>
                  {metaDirty ? (
                    <Button
                      size="xs"
                      disabled={savingMeta || nameDraft.trim().length === 0}
                      onClick={() => void handleSaveMeta()}
                    >
                      <SaveIcon aria-hidden />
                      {savingMeta ? <T>Saving…</T> : <T>Save details</T>}
                    </Button>
                  ) : null}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                    <T>Name</T>
                    <Input
                      value={nameDraft}
                      onChange={(event) =>
                        setNameEdit({ baseline: serverName, value: event.target.value })
                      }
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                    <T>Description</T>
                    <Input
                      value={descriptionDraft}
                      onChange={(event) =>
                        setDescriptionEdit({
                          baseline: serverDescription,
                          value: event.target.value,
                        })
                      }
                      placeholder={gt`What this project is about`}
                    />
                  </label>
                </div>
              </section>

              <section className="min-w-0 rounded-xl border border-border/70 bg-card p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-foreground">
                      <T>Instructions</T>
                    </h2>
                    {instructionsDirty ? (
                      <Badge variant="outline">
                        <T>Unsaved</T>
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant={instructionsTab === "edit" ? "secondary" : "ghost"}
                      onClick={() => setInstructionsTab("edit")}
                    >
                      <T>Edit</T>
                    </Button>
                    <Button
                      size="xs"
                      variant={instructionsTab === "preview" ? "secondary" : "ghost"}
                      onClick={() => setInstructionsTab("preview")}
                    >
                      <T>Preview</T>
                    </Button>
                    <Button
                      size="xs"
                      disabled={!instructionsDirty || savingInstructions}
                      onClick={() => void handleSaveInstructions()}
                    >
                      <SaveIcon aria-hidden />
                      {savingInstructions ? <T>Saving…</T> : <T>Save</T>}
                    </Button>
                  </div>
                </div>
                {instructionsTab === "edit" ? (
                  <Textarea
                    value={instructionsDraft}
                    onChange={(event) =>
                      setInstructionsEdit({
                        baseline: serverInstructions,
                        value: event.target.value,
                      })
                    }
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                        event.preventDefault();
                        if (instructionsDirty && !savingInstructions) {
                          void handleSaveInstructions();
                        }
                      }
                    }}
                    rows={12}
                    placeholder={gt`Write persistent Markdown instructions injected into every thread in this Cloud Project…`}
                  />
                ) : instructionsDraft.trim().length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border/60 px-4 py-8 text-center text-sm text-muted-foreground">
                    <T>No instructions yet.</T>
                  </p>
                ) : (
                  <div className="rounded-lg border border-border/60 bg-background/60 p-4 text-sm">
                    <ChatMarkdown text={instructionsDraft} cwd={undefined} />
                  </div>
                )}
              </section>

              <section className="rounded-xl border border-border/70 bg-card p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-foreground">
                      <T>Threads</T>
                    </h2>
                    <Badge variant="secondary">{projectThreads.length}</Badge>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={localProjectId === null || environmentId === null}
                    onClick={handleStartNewThread}
                  >
                    <PlusIcon aria-hidden />
                    <T>New thread</T>
                  </Button>
                </div>
                {projectThreads.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border/60 px-4 py-6 text-center text-sm text-muted-foreground">
                    <T>No threads in this Cloud Project yet.</T>
                  </p>
                ) : (
                  <ul className="grid gap-1.5">
                    {projectThreads.map((thread) => (
                      <li key={`${thread.environmentId}:${thread.id}`}>
                        <button
                          type="button"
                          className="flex w-full items-center justify-between gap-3 rounded-lg border border-border/50 bg-background/50 px-3 py-2 text-left text-sm transition-colors hover:bg-accent/50"
                          onClick={() =>
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: {
                                environmentId: thread.environmentId,
                                threadId: thread.id,
                              },
                            })
                          }
                        >
                          <span className="min-w-0 truncate font-medium text-foreground">
                            {thread.title}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {new Date(thread.updatedAt).toLocaleDateString()}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>

            <div className="grid min-w-0 content-start gap-6">
              <section className="min-w-0 rounded-xl border border-border/70 bg-card p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Link2Icon className="size-4 text-muted-foreground" aria-hidden />
                    <h2 className="text-sm font-semibold text-foreground">
                      <T>Pointers</T>
                    </h2>
                    <Badge variant="secondary">{detail.pointers.length}</Badge>
                  </div>
                  <Button size="xs" variant="outline" onClick={openAddPointer}>
                    <PlusIcon aria-hidden />
                    <T>Add pointer</T>
                  </Button>
                </div>

                {pointerFormOpen ? (
                  <form
                    className="mb-3 grid gap-2.5 rounded-lg border border-border/70 bg-muted/25 p-3"
                    onSubmit={(event) => void handleSavePointer(event)}
                  >
                    <div className="grid grid-cols-2 gap-2">
                      <Input
                        value={pointerTool}
                        onChange={(event) => setPointerTool(event.target.value)}
                        placeholder={gt`Tool (e.g. notion, url)`}
                        required
                      />
                      <Input
                        value={pointerLabel}
                        onChange={(event) => setPointerLabel(event.target.value)}
                        placeholder={gt`Label`}
                        required
                      />
                    </div>
                    <Input
                      value={pointerRef}
                      onChange={(event) => setPointerRef(event.target.value)}
                      placeholder={gt`URL or external ID`}
                      dir="ltr"
                      required
                    />
                    <Input
                      value={pointerHint}
                      onChange={(event) => setPointerHint(event.target.value)}
                      placeholder={gt`Hint for agents (optional)`}
                    />
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => setPointerFormOpen(false)}
                      >
                        <T>Cancel</T>
                      </Button>
                      <Button type="submit" size="xs" disabled={savingPointer}>
                        {savingPointer ? (
                          <T>Saving…</T>
                        ) : editingPointerId !== null ? (
                          <T>Update pointer</T>
                        ) : (
                          <T>Add pointer</T>
                        )}
                      </Button>
                    </div>
                  </form>
                ) : null}

                {detail.pointers.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border/60 px-4 py-6 text-center text-sm text-muted-foreground">
                    <T>No external pointers yet. Add links to Notion, Linear, docs, or URLs.</T>
                  </p>
                ) : (
                  <div className="grid min-w-0 gap-2">
                    {detail.pointers.map((pointer) => (
                      <PointerRow
                        key={pointer.id}
                        pointer={pointer}
                        onEdit={openEditPointer}
                        onRemove={(item) => void handleRemovePointer(item)}
                        removing={removingPointerId === pointer.id}
                      />
                    ))}
                  </div>
                )}
              </section>

              <CloudProjectSkillsSection
                environmentId={environmentId}
                cloudProjectId={cloudProjectId}
                skills={detail.skills}
                signedIn={status === null || status.authState === "signed_in"}
              />

              <section className="min-w-0 rounded-xl border border-border/70 bg-card p-4">
                <div className="mb-3 flex items-center gap-2">
                  <UsersIcon className="size-4 text-muted-foreground" aria-hidden />
                  <h2 className="text-sm font-semibold text-foreground">
                    <T>Sharing</T>
                  </h2>
                  <Badge variant="secondary">{detail.members.length}</Badge>
                </div>

                {isOwner ? (
                  <form className="mb-3 grid gap-2" onSubmit={(event) => void handleShare(event)}>
                    <Input
                      type="email"
                      value={shareEmail}
                      onChange={(event) => setShareEmail(event.target.value)}
                      placeholder={gt`Invite by email…`}
                      required
                    />
                    <div className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <Select
                          value={shareRole}
                          onValueChange={(value) => {
                            if (value === "owner" || value === "member") setShareRole(value);
                          }}
                        >
                          <SelectTrigger size="sm" aria-label={gt`Member role`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="member">
                              <T>Member</T>
                            </SelectItem>
                            <SelectItem value="owner">
                              <T>Owner</T>
                            </SelectItem>
                          </SelectPopup>
                        </Select>
                      </div>
                      <Button
                        type="submit"
                        size="sm"
                        disabled={sharing || shareEmail.trim().length === 0}
                      >
                        <UserPlusIcon aria-hidden />
                        <T>Share</T>
                      </Button>
                    </div>
                  </form>
                ) : null}

                <ul className="grid gap-2">
                  {detail.members.map((member) => (
                    <li
                      key={member.userId}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border/50 bg-background/50 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">
                          {member.name ?? member.email ?? member.userId}
                        </p>
                        {member.email && member.name ? (
                          <p className="truncate text-xs text-muted-foreground">{member.email}</p>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Badge variant="outline">
                          {member.role === "owner" ? <T>Owner</T> : <T>Member</T>}
                        </Badge>
                        {isOwner &&
                        (member.role !== "owner" ||
                          detail.members.filter((entry) => entry.role === "owner").length > 1) ? (
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            disabled={unsharingUserId === member.userId}
                            aria-label={gt`Remove ${{ member: member.email ?? member.userId }}`}
                            onClick={() => void handleUnshare(member.userId)}
                          >
                            <Trash2Icon aria-hidden />
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          </div>
        )}
      </div>

      <Dialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Delete Cloud Project?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                This permanently deletes <Var>{detail?.name ?? cloudProjectId}</Var>, its
                instructions, pointers, skills, and memberships in Atlas, along with its local
                threads on this environment.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter variant="bare">
            <Button variant="outline" onClick={() => setDeleteConfirmOpen(false)}>
              <T>Cancel</T>
            </Button>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleDeleteProject()}
            >
              {deleting ? <T>Deleting…</T> : <T>Delete project</T>}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <AtlasConnectDialog
        open={connectOpen}
        onOpenChange={setConnectOpen}
        environmentId={environmentId}
      />
    </SidebarInset>
  );
}

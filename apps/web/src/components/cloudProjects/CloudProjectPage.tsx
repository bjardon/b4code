import { useAtomValue } from "@effect/atom-react";
import { requestConfirmDialog } from "~/confirmDialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { isElectron } from "~/env";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { SettingsSection } from "../settings/settingsLayout";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { ProjectMarkdown, MarkdownMode } from "./ProjectMarkdown";
import { ProjectFormDialog, AtlasDraftConflict } from "./ProjectFormDialog";
import { CloudProjectBadge } from "./CloudProjectBadge";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  CloudProjectDetail,
  CloudProjectMemberRole,
  CloudProjectPointer,
} from "@t3tools/contracts/cloudProjects";
import { Link, useNavigate } from "@tanstack/react-router";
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
  EllipsisIcon,
  FileTextIcon,
  MessagesSquareIcon,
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
  readLatestCloudProject,
  refreshCloudProjectDetail,
  refreshCloudProjectsStatus,
  useCloudProjectDetail,
  useCloudProjectsAnchorEnvironmentId,
  useCloudProjectsStatus,
} from "~/state/cloudProjects";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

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
  readonly canEdit: boolean;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const isHttp = HTTP_URL_PATTERN.test(props.pointer.ref.trim());
  return (
    <div className="flex min-w-0 items-start gap-2 px-4 py-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="max-w-full truncate text-xs text-muted-foreground">
            {props.pointer.tool}
          </span>
          {isHttp ? (
            <button
              type="button"
              className="inline-flex min-w-0 items-center gap-1 text-left text-sm font-medium text-foreground underline-offset-4 hover:underline"
              onClick={() => void ensureLocalApi().shell.openExternal(props.pointer.ref.trim())}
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
          <p className="wrap-anywhere text-xs text-muted-foreground">{props.pointer.hint}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="icon-sm"
          variant="ghost-muted"
          aria-label={gt`Copy pointer reference`}
          onClick={() => copyToClipboard(props.pointer.ref)}
        >
          {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
        </Button>
        {props.canEdit ? (
          <>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Edit pointer ${{ label: props.pointer.label }}`}
              onClick={() => props.onEdit(props.pointer)}
            >
              <PencilIcon aria-hidden />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost-muted"
              disabled={props.removing}
              aria-label={gt`Remove pointer ${{ label: props.pointer.label }}`}
              onClick={() => props.onRemove(props.pointer)}
            >
              <Trash2Icon aria-hidden />
            </Button>
          </>
        ) : null}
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

  const [shareOpen, setShareOpen] = useState(false);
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
  const nameDraft = nameEdit?.value ?? serverName;
  const descriptionDraft = descriptionEdit?.value ?? serverDescription;
  const instructionsDraft = instructionsEdit?.value ?? serverInstructions;
  const instructionsConflict =
    detail !== null &&
    instructionsEdit !== null &&
    instructionsEdit.baseline !== serverInstructions;
  const metaConflict =
    detail !== null &&
    ((nameEdit !== null && nameEdit.baseline !== serverName) ||
      (descriptionEdit !== null && descriptionEdit.baseline !== serverDescription));
  const editDetails = () => {
    setNameEdit({ baseline: serverName, value: serverName });
    setDescriptionEdit({ baseline: serverDescription, value: serverDescription });
  };
  const editInstructions = () => {
    setInstructionsEdit({ baseline: serverInstructions, value: serverInstructions });
    setInstructionsTab("edit");
  };
  const title = detail?.name ?? matchingProject?.title ?? gt`Cloud Project`;
  const signedIn = status?.authState === "signed_in";
  const canOperate = useAtomValue(cloudProjectsEnvironment.update.permissionAtom(environmentId));
  const canEdit = signedIn && canOperate && detail !== null;
  const ownerCount = detail?.members.filter((member) => member.role === "owner").length ?? 0;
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
  const canSaveInstructions =
    canEdit && instructionsDirty && !instructionsConflict && !savingInstructions;
  const isOwner = detail?.role === "owner";

  const checkDraft = async (field: "details" | "instructions") => {
    if (environmentId === null || detail === null) return false;
    const latest = await readLatestCloudProject(environmentId, cloudProjectId);
    if (latest._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not sync with Atlas`,
        description: formatEnvironmentQueryError(latest.cause, m),
      });
      return false;
    }
    const current = latest.value;
    const unchanged =
      field === "instructions"
        ? current.instructions === detail.instructions
        : current.name === detail.name && current.description === detail.description;
    if (!unchanged) refreshCloudProjectDetail(environmentId, cloudProjectId);
    return unchanged;
  };

  const handleSaveMeta = async () => {
    if (environmentId === null || detail === null || nameDraft.trim().length === 0) return;
    setSavingMeta(true);
    if (!(await checkDraft("details"))) {
      setSavingMeta(false);
      return;
    }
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
    if (!(await checkDraft("instructions"))) {
      setSavingInstructions(false);
      return;
    }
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
    toastManager.add({ type: "success", title: gt`Synced Cloud Projects` });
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

  const handleSavePointer = async () => {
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
    if (
      !(await requestConfirmDialog(gt`Remove pointer ${{ label: pointer.label }}?`, {
        variant: "destructive",
        initialFocus: "cancel",
      }))
    )
      return;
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

  const handleShare = async () => {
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
    setShareOpen(false);
    setShareEmail("");
    refreshCloudProjectDetail(environmentId, cloudProjectId);
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({ type: "success", title: gt`Updated project sharing` });
  };

  const handleUnshare = async ({ userId, email, name }: CloudProjectDetail["members"][number]) => {
    if (
      !(await requestConfirmDialog(gt`Remove ${{ member: email ?? name ?? userId }}?`, {
        variant: "destructive",
        initialFocus: "cancel",
      }))
    )
      return;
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
      <WorkspacePageHeader electron={isElectron}>
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <CloudIcon className="size-4 shrink-0 text-info-foreground" aria-hidden />
          <SharedTooltipTrigger
            label={title}
            render={<h1 className="truncate text-sm font-medium" />}
          >
            {title}
          </SharedTooltipTrigger>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant={signedIn ? "default" : "outline"}
            aria-label={gt`New thread`}
            disabled={localProjectId === null || environmentId === null || !canOperate}
            onClick={handleStartNewThread}
          >
            <MessageSquarePlusIcon aria-hidden />
            <span className="max-sm:sr-only">
              <T>New thread</T>
            </span>
          </Button>
          <Menu>
            <MenuTrigger
              render={<Button size="icon-sm" variant="ghost" aria-label={gt`Project actions`} />}
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              {canEdit ? (
                <MenuItem onClick={editDetails}>
                  <PencilIcon />
                  <T>Project details</T>
                </MenuItem>
              ) : null}
              <MenuItem
                disabled={syncing || !canOperate || !signedIn}
                onClick={() => void handleSync()}
              >
                <RefreshCwIcon />
                <T>Sync</T>
              </MenuItem>
              <MenuItem onClick={() => setConnectOpen(true)}>
                <Settings2Icon />
                <T>Atlas settings</T>
              </MenuItem>
              {isOwner && canEdit ? (
                <>
                  <MenuSeparator />
                  <MenuItem variant="destructive" onClick={() => setDeleteConfirmOpen(true)}>
                    <Trash2Icon />
                    <T>Delete Cloud Project</T>
                  </MenuItem>
                </>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      </WorkspacePageHeader>
      <div className="@container/project min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer width="expanded" className="min-w-0">
          {status && !signedIn ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
              <div className="min-w-0 space-y-1">
                <h2 className="text-sm font-medium">
                  <T>Connect Atlas to load this Cloud Project</T>
                </h2>
                <p className="wrap-anywhere text-xs text-muted-foreground">
                  {status.lastError ??
                    gt`Sign in once on Control Plane to sync instructions, pointers, skills, and sharing.`}
                </p>
              </div>
              <Button size="sm" onClick={() => setConnectOpen(true)}>
                <T>Connect Atlas</T>
              </Button>
            </div>
          ) : loading ? (
            <p className="text-sm text-muted-foreground">
              <T>Loading Cloud Project from Atlas…</T>
            </p>
          ) : detail === null || status?.lastError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-warning/10 p-4 text-sm"
            >
              <span className="min-w-0 flex-1 basis-52 wrap-anywhere">
                {status?.lastError ?? gt`This Cloud Project could not be loaded from Atlas.`}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={!canOperate || syncing}
                onClick={() => void handleSync()}
              >
                <T>Retry sync</T>
              </Button>
            </div>
          ) : null}
          {detail ? (
            <>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 sm:px-4">
                <span className="inline-flex items-center gap-2">
                  <CloudProjectBadge />
                  <span className="text-xs text-muted-foreground">
                    {isOwner ? <T>Owner</T> : <T>Member</T>}
                  </span>
                </span>
                {detail.description ? (
                  <p className="min-w-0 wrap-anywhere text-sm text-muted-foreground">
                    {detail.description}
                  </p>
                ) : null}
              </div>
              <div className="grid grid-cols-1 items-start gap-6 @min-[54rem]/project:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
                <div className="grid min-w-0 grid-cols-1 gap-6">
                  <SettingsSection
                    title={gt`Instructions`}
                    icon={<FileTextIcon className="size-4 text-muted-foreground" aria-hidden />}
                    headerAction={
                      instructionsEdit !== null ? (
                        <MarkdownMode value={instructionsTab} onChange={setInstructionsTab} />
                      ) : canEdit ? (
                        <Button size="xs" variant="outline" onClick={editInstructions}>
                          <PencilIcon />
                          <T>Edit</T>
                        </Button>
                      ) : null
                    }
                  >
                    <div className="grid min-w-0 grid-cols-1 gap-3 p-4">
                      {instructionsConflict ? (
                        <AtlasDraftConflict
                          onReload={editInstructions}
                          onKeep={() =>
                            setInstructionsEdit({
                              baseline: serverInstructions,
                              value: instructionsDraft,
                            })
                          }
                        />
                      ) : null}
                      {instructionsEdit !== null && instructionsTab === "edit" ? (
                        <Textarea
                          aria-label={gt`Instructions`}
                          value={instructionsDraft}
                          disabled={savingInstructions}
                          onChange={(event) =>
                            setInstructionsEdit({ ...instructionsEdit, value: event.target.value })
                          }
                          onKeyDown={(event) => {
                            if (
                              (event.metaKey || event.ctrlKey) &&
                              event.key.toLowerCase() === "s"
                            ) {
                              event.preventDefault();
                              if (canSaveInstructions) void handleSaveInstructions();
                            }
                          }}
                          rows={12}
                          placeholder={gt`Goals, style guidance, background context…`}
                        />
                      ) : instructionsDraft.trim().length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                          <T>No instructions yet.</T>
                        </p>
                      ) : (
                        <ProjectMarkdown text={instructionsDraft} />
                      )}
                      {instructionsEdit !== null ? (
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          {instructionsDirty ? (
                            <span className="me-auto text-xs text-muted-foreground">
                              <T>Unsaved</T>
                            </span>
                          ) : null}
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={savingInstructions}
                            onClick={() => setInstructionsEdit(null)}
                          >
                            <T>Cancel</T>
                          </Button>
                          <Button
                            size="sm"
                            disabled={!canSaveInstructions}
                            onClick={() => void handleSaveInstructions()}
                          >
                            {savingInstructions ? <T>Saving…</T> : <T>Save</T>}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </SettingsSection>
                  <SettingsSection
                    title={gt`Threads`}
                    icon={
                      <MessagesSquareIcon className="size-4 text-muted-foreground" aria-hidden />
                    }
                    titleAction={
                      <Badge size="sm" variant="secondary">
                        {projectThreads.length}
                      </Badge>
                    }
                  >
                    {projectThreads.length === 0 ? (
                      <p className="px-4 py-3 text-sm text-muted-foreground">
                        <T>No threads in this Cloud Project yet.</T>
                      </p>
                    ) : (
                      projectThreads.map((thread) => (
                        <Link
                          key={thread.id}
                          to="/$environmentId/$threadId"
                          params={{ environmentId: thread.environmentId, threadId: thread.id }}
                          className="flex min-w-0 items-center justify-between gap-3 px-4 py-3 text-sm hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <span className="truncate">{thread.title}</span>
                          <time
                            dateTime={thread.updatedAt}
                            className="shrink-0 text-xs tabular-nums text-muted-foreground"
                          >
                            {new Date(thread.updatedAt).toLocaleDateString()}
                          </time>
                        </Link>
                      ))
                    )}
                  </SettingsSection>
                </div>
                <div className="grid min-w-0 grid-cols-1 gap-6">
                  <SettingsSection
                    title={gt`Pointers`}
                    icon={<Link2Icon className="size-4 text-muted-foreground" aria-hidden />}
                    headerAction={
                      canEdit ? (
                        <Button size="xs" variant="outline" onClick={openAddPointer}>
                          <PlusIcon />
                          <T>Add pointer</T>
                        </Button>
                      ) : null
                    }
                  >
                    {detail.pointers.length === 0 ? (
                      <p className="px-4 py-3 text-sm text-muted-foreground">
                        <T>No external pointers yet. Add links to Notion, Linear, docs, or URLs.</T>
                      </p>
                    ) : (
                      detail.pointers.map((pointer) => (
                        <PointerRow
                          key={pointer.id}
                          pointer={pointer}
                          canEdit={canEdit}
                          onEdit={openEditPointer}
                          onRemove={(item) => void handleRemovePointer(item)}
                          removing={removingPointerId === pointer.id}
                        />
                      ))
                    )}
                  </SettingsSection>
                  <CloudProjectSkillsSection
                    environmentId={environmentId}
                    cloudProjectId={cloudProjectId}
                    skills={detail.skills}
                    signedIn={signedIn}
                  />
                  <SettingsSection
                    title={gt`Sharing`}
                    icon={<UsersIcon className="size-4 text-muted-foreground" aria-hidden />}
                    headerAction={
                      isOwner && canEdit ? (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            setShareRole("member");
                            setShareEmail("");
                            setShareOpen(true);
                          }}
                        >
                          <UserPlusIcon />
                          <T>Share</T>
                        </Button>
                      ) : null
                    }
                  >
                    {detail.members.map((member) => (
                      <div
                        key={member.userId}
                        className="flex min-w-0 items-center gap-2 px-4 py-3"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="wrap-anywhere text-sm font-medium">
                            {member.name ?? member.email ?? member.userId}
                          </p>
                          {member.name && member.email ? (
                            <p className="wrap-anywhere text-xs text-muted-foreground">
                              {member.email}
                            </p>
                          ) : null}
                        </div>
                        <span className="text-xs text-muted-foreground">
                          {member.role === "owner" ? <T>Owner</T> : <T>Member</T>}
                        </span>
                        {isOwner && canEdit && (member.role !== "owner" || ownerCount > 1) ? (
                          <Button
                            size="icon-sm"
                            variant="ghost-muted"
                            disabled={unsharingUserId === member.userId}
                            aria-label={gt`Remove ${{ member: member.email ?? member.userId }}`}
                            onClick={() => void handleUnshare(member)}
                          >
                            <Trash2Icon />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </SettingsSection>
                </div>
              </div>
            </>
          ) : null}
        </WorkspacePageContainer>
      </div>

      <ProjectFormDialog
        open={nameEdit !== null}
        title={gt`Project details`}
        submitLabel={gt`Save details`}
        busy={savingMeta}
        disabled={!canEdit || metaConflict || !metaDirty || nameDraft.trim().length === 0}
        onClose={() => {
          setNameEdit(null);
          setDescriptionEdit(null);
        }}
        onSubmit={() => void handleSaveMeta()}
      >
        {metaConflict ? (
          <AtlasDraftConflict
            onReload={editDetails}
            onKeep={() => {
              setNameEdit({ baseline: serverName, value: nameDraft });
              setDescriptionEdit({ baseline: serverDescription, value: descriptionDraft });
            }}
          />
        ) : null}
        <label>
          <T>Name</T>
          <Input
            required
            value={nameDraft}
            onChange={(event) =>
              setNameEdit({ baseline: nameEdit?.baseline ?? serverName, value: event.target.value })
            }
          />
        </label>
        <label>
          <T>Description</T>
          <Textarea
            rows={3}
            value={descriptionDraft}
            onChange={(event) =>
              setDescriptionEdit({
                baseline: descriptionEdit?.baseline ?? serverDescription,
                value: event.target.value,
              })
            }
            placeholder={gt`What this project is about`}
          />
        </label>
      </ProjectFormDialog>

      <ProjectFormDialog
        open={pointerFormOpen}
        title={editingPointerId === null ? gt`Add pointer` : gt`Edit pointer`}
        submitLabel={editingPointerId === null ? gt`Add pointer` : gt`Update pointer`}
        busy={savingPointer}
        disabled={!canEdit || !pointerTool.trim() || !pointerLabel.trim() || !pointerRef.trim()}
        onClose={() => setPointerFormOpen(false)}
        onSubmit={() => void handleSavePointer()}
      >
        <label>
          <T>Label</T>
          <Input
            value={pointerLabel}
            onChange={(event) => setPointerLabel(event.target.value)}
            required
          />
        </label>
        <label>
          <T>Tool</T>
          <Input
            value={pointerTool}
            onChange={(event) => setPointerTool(event.target.value)}
            placeholder={gt`e.g. notion, url`}
            required
          />
        </label>
        <label>
          <T>URL or external ID</T>
          <Input
            dir="ltr"
            value={pointerRef}
            onChange={(event) => setPointerRef(event.target.value)}
            required
          />
        </label>
        <label>
          <T>Hint for agents (optional)</T>
          <Input value={pointerHint} onChange={(event) => setPointerHint(event.target.value)} />
        </label>
      </ProjectFormDialog>
      <ProjectFormDialog
        open={shareOpen}
        title={gt`Share ${{ project: title }}`}
        submitLabel={gt`Share`}
        busy={sharing}
        disabled={!canEdit || !isOwner || !shareEmail.trim()}
        onClose={() => setShareOpen(false)}
        onSubmit={() => void handleShare()}
      >
        <label>
          <T>Email</T>
          <Input
            type="email"
            autoComplete="email"
            value={shareEmail}
            onChange={(event) => setShareEmail(event.target.value)}
            required
          />
        </label>
        <div className="grid gap-1.5">
          <span>
            <T>Member role</T>
          </span>
          <Select
            value={shareRole}
            onValueChange={(value) => {
              if (value === "member" || value === "owner") setShareRole(value);
            }}
          >
            <SelectTrigger aria-label={gt`Member role`}>
              <SelectValue>{shareRole === "owner" ? gt`Owner` : gt`Member`}</SelectValue>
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
      </ProjectFormDialog>
      <Dialog
        open={deleteConfirmOpen}
        onOpenChange={(open) => {
          if (!deleting) setDeleteConfirmOpen(open);
        }}
      >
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
            <Button
              variant="outline"
              disabled={deleting}
              onClick={() => setDeleteConfirmOpen(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              variant="destructive"
              disabled={!canEdit || !isOwner || deleting}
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

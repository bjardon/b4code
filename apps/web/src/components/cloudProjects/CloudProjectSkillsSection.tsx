import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  CloudProjectGetSkillInput,
  CloudProjectRemoveSkillInput,
  CloudProjectSkillDetail,
  CloudProjectSkillSummary,
  CloudProjectUpsertSkillInput,
} from "@t3tools/contracts/cloudProjects";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  BookOpenIcon,
  ExternalLinkIcon,
  EyeIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useRef, useState } from "react";

import { ensureLocalApi } from "~/localApi";
import {
  cloudProjectsEnvironment,
  refreshCloudProjectDetail,
  refreshCloudProjectsStatus,
} from "~/state/cloudProjects";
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
import { toastManager } from "../ui/toast";
import { CloudProjectSkillDialog, type SkillSaveResult } from "./CloudProjectSkillDialog";

const HTTP_URL_PATTERN = /^https?:\/\//i;
const MAX_VISIBLE_FILE_BADGES = 6;

export type SkillLoadResult =
  | { readonly ok: true; readonly skill: CloudProjectSkillDetail }
  | { readonly ok: false; readonly message: string };

export type SkillRemoveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

function SkillRow(props: {
  readonly skill: CloudProjectSkillSummary;
  readonly disabled: boolean;
  readonly canEdit: boolean;
  readonly canRemove: boolean;
  readonly onOpen: (skill: CloudProjectSkillSummary) => void;
  readonly onRequestRemove: (skill: CloudProjectSkillSummary) => void;
  readonly removing: boolean;
}) {
  const gt = useGT();
  const trimmedSource = props.skill.source.trim();
  const isHttpSource = HTTP_URL_PATTERN.test(trimmedSource);
  const visibleFiles = props.skill.filePaths.slice(0, MAX_VISIBLE_FILE_BADGES);
  const hiddenFileCount = props.skill.filePaths.length - visibleFiles.length;

  return (
    <div className="group flex min-w-0 items-start gap-2.5 rounded-lg border border-border/60 bg-card/60 px-3 py-2.5">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="min-w-0">
          <button
            type="button"
            disabled={props.disabled}
            className="max-w-full truncate text-left font-mono text-sm font-medium text-foreground underline-offset-4 hover:underline disabled:cursor-not-allowed disabled:opacity-60 disabled:no-underline"
            dir="ltr"
            onClick={() => props.onOpen(props.skill)}
          >
            {props.skill.name}
          </button>
        </div>
        {props.skill.description.trim().length > 0 ? (
          <p className="text-xs text-muted-foreground">{props.skill.description}</p>
        ) : null}
        <div className="flex flex-wrap gap-1">
          {visibleFiles.map((filePath) => (
            <Badge key={filePath} variant="outline">
              <span className="max-w-44 truncate font-mono" dir="ltr">
                {filePath}
              </span>
            </Badge>
          ))}
          {hiddenFileCount > 0 ? (
            <Badge variant="secondary">
              <T>
                +<Var>{hiddenFileCount}</Var> more
              </T>
            </Badge>
          ) : null}
        </div>
        {trimmedSource.length > 0 ? (
          isHttpSource ? (
            <button
              type="button"
              className="inline-flex max-w-full items-center gap-1 text-left font-mono text-2xs text-muted-foreground underline-offset-4 hover:underline"
              dir="ltr"
              onClick={() => void ensureLocalApi().shell.openExternal(trimmedSource)}
            >
              <span className="truncate">{trimmedSource}</span>
              <ExternalLinkIcon className="size-3 shrink-0" aria-hidden />
            </button>
          ) : (
            <p className="truncate font-mono text-2xs text-muted-foreground" dir="ltr">
              {trimmedSource}
            </p>
          )
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={props.disabled}
          aria-label={
            props.canEdit
              ? gt`View or edit skill ${{ name: props.skill.name }}`
              : gt`View skill ${{ name: props.skill.name }}`
          }
          onClick={() => props.onOpen(props.skill)}
        >
          {props.canEdit ? <PencilIcon aria-hidden /> : <EyeIcon aria-hidden />}
        </Button>
        {props.canRemove ? (
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={props.disabled || props.removing}
            aria-label={gt`Remove skill ${{ name: props.skill.name }}`}
            onClick={() => props.onRequestRemove(props.skill)}
          >
            <Trash2Icon aria-hidden />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function CloudProjectSkillsSectionView(props: {
  readonly disabled: boolean;
  readonly canWrite?: boolean;
  readonly canRemove?: boolean;
  readonly cloudProjectId: string;
  readonly skills: ReadonlyArray<CloudProjectSkillSummary>;
  readonly onGetSkill: (input: CloudProjectGetSkillInput) => Promise<SkillLoadResult>;
  readonly onSaveSkill: (input: CloudProjectUpsertSkillInput) => Promise<SkillSaveResult>;
  readonly onRemoveSkill: (input: CloudProjectRemoveSkillInput) => Promise<SkillRemoveResult>;
}) {
  const gt = useGT();
  const canWrite = props.canWrite !== false;
  const canRemove = props.canRemove !== false;

  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<"create" | "edit">("create");
  const [selectedSummary, setSelectedSummary] = useState<CloudProjectSkillSummary | null>(null);
  const [loadedDetail, setLoadedDetail] = useState<CloudProjectSkillDetail | null>(null);
  const [loadingSkill, setLoadingSkill] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [skillPendingDelete, setSkillPendingDelete] = useState<CloudProjectSkillSummary | null>(
    null,
  );
  const [removingSkillId, setRemovingSkillId] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const existingSkillNames = new Set(props.skills.map((skill) => skill.name.trim().toLowerCase()));

  const openCreateSkill = () => {
    if (props.disabled || !canWrite) return;
    loadSeqRef.current += 1;
    setDialogMode("create");
    setSelectedSummary(null);
    setLoadedDetail(null);
    setLoadingSkill(false);
    setLoadError(null);
    setDialogOpen(true);
  };

  const loadSkillDetail = async (skill: CloudProjectSkillSummary) => {
    if (props.disabled) return;
    const seq = ++loadSeqRef.current;
    setDialogMode("edit");
    setSelectedSummary(skill);
    setLoadedDetail(null);
    setLoadingSkill(true);
    setLoadError(null);
    setDialogOpen(true);

    const result = await props.onGetSkill({
      cloudProjectId: props.cloudProjectId,
      skillId: skill.id,
    });
    if (loadSeqRef.current !== seq) return;
    setLoadingSkill(false);
    if (!result.ok) {
      setLoadError(result.message);
      return;
    }
    setLoadedDetail(result.skill);
  };

  const handleConfirmRemove = async () => {
    if (props.disabled || !canRemove || skillPendingDelete === null) return;
    const target = skillPendingDelete;
    setRemovingSkillId(target.id);
    const result = await props.onRemoveSkill({
      cloudProjectId: props.cloudProjectId,
      skillId: target.id,
    });
    setRemovingSkillId(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not remove skill`,
        description: result.message,
      });
      return;
    }
    setSkillPendingDelete(null);
    toastManager.add({
      type: "success",
      title: gt`Removed skill ${{ name: target.name }}`,
    });
  };

  return (
    <>
      <section id="skills" className="min-w-0 rounded-xl border border-border/70 bg-card p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BookOpenIcon className="size-4 text-muted-foreground" aria-hidden />
            <h2 className="text-sm font-semibold text-foreground">
              <T>Skills</T>
            </h2>
            <Badge variant="secondary">{props.skills.length}</Badge>
          </div>
          {canWrite ? (
            <Button size="xs" variant="outline" disabled={props.disabled} onClick={openCreateSkill}>
              <PlusIcon aria-hidden />
              <T>Add skill</T>
            </Button>
          ) : null}
        </div>

        {props.skills.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border/60 px-4 py-6 text-center text-sm text-muted-foreground">
            <T>
              No project skills yet. Add Agent Skills here to load them automatically in this Cloud
              Project.
            </T>
          </p>
        ) : (
          <div className="grid min-w-0 gap-2">
            {props.skills.map((skill) => (
              <SkillRow
                key={skill.id}
                skill={skill}
                disabled={props.disabled}
                canEdit={canWrite}
                canRemove={canRemove}
                onOpen={(item) => void loadSkillDetail(item)}
                onRequestRemove={(item) => setSkillPendingDelete(item)}
                removing={removingSkillId === skill.id}
              />
            ))}
          </div>
        )}
      </section>

      <CloudProjectSkillDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (!next) loadSeqRef.current += 1;
          setDialogOpen(next);
        }}
        disabled={props.disabled}
        readOnly={!canWrite}
        cloudProjectId={props.cloudProjectId}
        existingSkillNames={existingSkillNames}
        mode={dialogMode}
        skillSummary={selectedSummary}
        skillDetail={loadedDetail}
        loading={loadingSkill}
        loadError={loadError}
        onRetryLoad={() => {
          if (selectedSummary !== null) void loadSkillDetail(selectedSummary);
        }}
        onSaveSkill={props.onSaveSkill}
      />

      <Dialog
        open={skillPendingDelete !== null}
        onOpenChange={(next) => {
          if (!next && removingSkillId === null) setSkillPendingDelete(null);
        }}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Remove skill?</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                This removes <Var>{skillPendingDelete?.name ?? ""}</Var> from Atlas and deletes its
                materialized files from this Cloud Project.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter variant="bare">
            <Button
              variant="outline"
              disabled={removingSkillId !== null}
              onClick={() => setSkillPendingDelete(null)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              variant="destructive"
              disabled={removingSkillId !== null}
              onClick={() => void handleConfirmRemove()}
            >
              {removingSkillId !== null ? <T>Removing…</T> : <T>Remove skill</T>}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function CloudProjectSkillsSection(props: {
  readonly environmentId: EnvironmentId | null;
  readonly cloudProjectId: string;
  readonly skills: ReadonlyArray<CloudProjectSkillSummary>;
  readonly signedIn?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const canUpsertPermission = useAtomValue(
    cloudProjectsEnvironment.upsertSkill.permissionAtom(props.environmentId),
  );
  const canRemovePermission = useAtomValue(
    cloudProjectsEnvironment.removeSkill.permissionAtom(props.environmentId),
  );
  const getSkillCmd = useAtomCommand(cloudProjectsEnvironment.getSkill, { reportFailure: false });
  const upsertSkillCmd = useAtomCommand(cloudProjectsEnvironment.upsertSkill, {
    reportFailure: false,
  });
  const removeSkillCmd = useAtomCommand(cloudProjectsEnvironment.removeSkill, {
    reportFailure: false,
  });
  const signedIn = props.signedIn !== false;

  const handleGetSkill = async (input: CloudProjectGetSkillInput): Promise<SkillLoadResult> => {
    if (props.environmentId === null) {
      return { ok: false, message: gt`No environment connected.` };
    }
    const result = await getSkillCmd({ environmentId: props.environmentId, input });
    if (result._tag === "Failure") {
      return { ok: false, message: formatEnvironmentQueryError(result.cause, m) };
    }
    return { ok: true, skill: result.value };
  };

  const handleSaveSkill = async (input: CloudProjectUpsertSkillInput): Promise<SkillSaveResult> => {
    if (props.environmentId === null) {
      return { ok: false, message: gt`No environment connected.` };
    }
    const result = await upsertSkillCmd({ environmentId: props.environmentId, input });
    if (result._tag === "Failure") {
      return { ok: false, message: formatEnvironmentQueryError(result.cause, m) };
    }
    refreshCloudProjectDetail(props.environmentId, props.cloudProjectId);
    refreshCloudProjectsStatus(props.environmentId);
    return { ok: true, skill: result.value.skill };
  };

  const handleRemoveSkill = async (
    input: CloudProjectRemoveSkillInput,
  ): Promise<SkillRemoveResult> => {
    if (props.environmentId === null) {
      return { ok: false, message: gt`No environment connected.` };
    }
    const result = await removeSkillCmd({ environmentId: props.environmentId, input });
    if (result._tag === "Failure") {
      return { ok: false, message: formatEnvironmentQueryError(result.cause, m) };
    }
    refreshCloudProjectDetail(props.environmentId, props.cloudProjectId);
    refreshCloudProjectsStatus(props.environmentId);
    return { ok: true };
  };

  return (
    <CloudProjectSkillsSectionView
      disabled={props.environmentId === null}
      canWrite={signedIn && canUpsertPermission}
      canRemove={signedIn && canRemovePermission}
      cloudProjectId={props.cloudProjectId}
      skills={props.skills}
      onGetSkill={handleGetSkill}
      onSaveSkill={handleSaveSkill}
      onRemoveSkill={handleRemoveSkill}
    />
  );
}

import {
  CLOUD_PROJECT_SKILL_LIMITS,
  canonicalizeSkillPath,
  isValidCloudProjectSkillName,
  measureCloudProjectSkillBytes,
  validateCloudProjectSkillFiles,
  validateCloudProjectSkillPath,
  type CloudProjectSkillDetail,
  type CloudProjectSkillFile,
  type CloudProjectSkillSummary,
  type CloudProjectUpsertSkillInput,
} from "@t3tools/contracts/cloudProjects";
import { T, useGT, Var } from "gt-react";
import { BookOpenIcon, FileTextIcon, PlusIcon, SaveIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import ChatMarkdown from "../ChatMarkdown";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";

const DEFAULT_SKILL_MD_TEMPLATE = "---\nname: \ndescription: \n---\n\n";
const FRONTMATTER_DESCRIPTION_PATTERN = /^---\r?\n[\s\S]*?\bdescription\s*:\s*\S[\s\S]*?\r?\n---/;

export type SkillSaveResult =
  | { readonly ok: true; readonly skill: CloudProjectSkillDetail }
  | { readonly ok: false; readonly message: string };

interface EditableSkillFile {
  readonly path: string;
  readonly content: string;
}

function sortSkillFiles(files: ReadonlyArray<EditableSkillFile>): Array<EditableSkillFile> {
  return [...files].toSorted((left, right) => {
    if (left.path === "SKILL.md") return -1;
    if (right.path === "SKILL.md") return 1;
    return left.path.localeCompare(right.path);
  });
}

function SkillEditorForm(props: {
  readonly disabled: boolean;
  readonly readOnly: boolean;
  readonly cloudProjectId: string;
  readonly existingSkillNames: ReadonlySet<string>;
  readonly initialDetail: CloudProjectSkillDetail | null;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onSaveSkill: (input: CloudProjectUpsertSkillInput) => Promise<SkillSaveResult>;
  readonly onCancel: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();

  const isEditing = props.initialDetail !== null;
  const [name, setName] = useState(props.initialDetail?.name ?? "");
  const [description, setDescription] = useState(props.initialDetail?.description ?? "");
  const [descriptionTouched, setDescriptionTouched] = useState(false);
  const [source, setSource] = useState(props.initialDetail?.source ?? "");
  const [files, setFiles] = useState<Array<EditableSkillFile>>(() => {
    if (props.initialDetail !== null && props.initialDetail.files.length > 0) {
      return sortSkillFiles(props.initialDetail.files);
    }
    return [{ path: "SKILL.md", content: DEFAULT_SKILL_MD_TEMPLATE }];
  });
  const [selectedPath, setSelectedPath] = useState("SKILL.md");
  const [markdownTab, setMarkdownTab] = useState<"edit" | "preview">("edit");
  const [newFilePath, setNewFilePath] = useState("");
  const [newFileError, setNewFileError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const locked = props.readOnly || saving;
  const activeFile = files.find((file) => file.path === selectedPath) ?? files[0]!;
  const isMarkdownFile = activeFile.path.toLowerCase().endsWith(".md");
  const normalizedName = name.trim().toLowerCase();
  const skillMdFile = files.find((file) => file.path === "SKILL.md");
  const nameValid = isValidCloudProjectSkillName(normalizedName);
  const duplicateCreateName =
    !isEditing && nameValid && props.existingSkillNames.has(normalizedName);
  const descriptionTooLong =
    description.trim().length > CLOUD_PROJECT_SKILL_LIMITS.maxDescriptionChars;
  const sourceTooLong = source.trim().length > CLOUD_PROJECT_SKILL_LIMITS.maxSourceChars;
  const totalBytes = measureCloudProjectSkillBytes(files);
  const bundleTooLarge = totalBytes > CLOUD_PROJECT_SKILL_LIMITS.maxTotalBytesPerSkill;
  const skillMdContent = skillMdFile?.content ?? "";
  const skillMdUntouchedTemplate = !isEditing && skillMdContent === DEFAULT_SKILL_MD_TEMPLATE;
  const filesValidationIssue = nameValid
    ? validateCloudProjectSkillFiles(normalizedName, files)
    : null;
  const missingDescriptionHint =
    description.trim().length === 0 &&
    !FRONTMATTER_DESCRIPTION_PATTERN.test(skillMdContent) &&
    skillMdContent.trim().length > 0 &&
    !skillMdUntouchedTemplate;
  const canSave =
    !props.disabled &&
    !props.readOnly &&
    nameValid &&
    !duplicateCreateName &&
    !descriptionTooLong &&
    !sourceTooLong &&
    !bundleTooLarge &&
    !skillMdUntouchedTemplate &&
    filesValidationIssue === null &&
    !saving;

  const updateActiveFileContent = (content: string) => {
    setFiles((prev) =>
      prev.map((file) => (file.path === activeFile.path ? { ...file, content } : file)),
    );
  };

  const handleAddCompanionFile = () => {
    if (files.length >= CLOUD_PROJECT_SKILL_LIMITS.maxFilesPerSkill) {
      setNewFileError(gt`A skill can contain at most 50 files.`);
      return;
    }
    const pathIssue = validateCloudProjectSkillPath(newFilePath);
    if (pathIssue !== null) {
      const messages = {
        empty: gt`Enter a relative file path such as references/guide.md.`,
        outer_whitespace: gt`Remove leading or trailing spaces from the file path.`,
        too_long: gt`File paths must be 256 characters or fewer.`,
        invalid_format: gt`Use a relative POSIX path without leading slashes, backslashes, or colons.`,
        invalid_segment: gt`File paths cannot contain ".", "..", ".git", or trailing dots.`,
        segment_too_long: gt`Each path segment must be 255 UTF-8 bytes or fewer.`,
      };
      setNewFileError(messages[pathIssue]);
      return;
    }
    const canonical = canonicalizeSkillPath(newFilePath);
    for (const file of files) {
      const existingCanonical = canonicalizeSkillPath(file.path);
      if (existingCanonical === canonical) {
        setNewFileError(gt`A file with this path already exists in this skill.`);
        return;
      }
      if (
        existingCanonical.startsWith(`${canonical}/`) ||
        canonical.startsWith(`${existingCanonical}/`)
      ) {
        setNewFileError(gt`This path conflicts with an existing file or folder in this skill.`);
        return;
      }
    }
    const next = sortSkillFiles([...files, { path: newFilePath, content: "" }]);
    setFiles(next);
    setSelectedPath(newFilePath);
    setMarkdownTab("edit");
    setNewFilePath("");
    setNewFileError(null);
  };

  const handleRemoveCompanionFile = (filePath: string) => {
    if (filePath === "SKILL.md") return;
    const next = files.filter((file) => file.path !== filePath);
    setFiles(next);
    if (selectedPath === filePath) {
      setSelectedPath("SKILL.md");
      setMarkdownTab("edit");
    }
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    props.onSavingChange(true);
    setErrorMessage(null);
    const trimmedDescription = description.trim();
    const trimmedSource = source.trim();
    const payloadFiles: Array<CloudProjectSkillFile> = files.map((file) => ({
      path: file.path,
      content: file.content,
    }));
    // When editing: send description only if modified (including explicit "" to clear it); omitting
    // lets Atlas re-extract updated frontmatter description from SKILL.md.
    const includeDescription = isEditing ? descriptionTouched : trimmedDescription.length > 0;
    const result = await props.onSaveSkill({
      cloudProjectId: props.cloudProjectId,
      ...(props.initialDetail !== null
        ? { skillId: props.initialDetail.id }
        : { createOnly: true }),
      name: normalizedName,
      ...(includeDescription ? { description: trimmedDescription } : {}),
      ...(isEditing || trimmedSource.length > 0 ? { source: trimmedSource } : {}),
      files: payloadFiles,
    });
    setSaving(false);
    props.onSavingChange(false);
    if (!result.ok) {
      setErrorMessage(result.message);
      return;
    }
    toastManager.add({
      type: "success",
      title: isEditing
        ? gt`Saved skill ${{ name: result.skill.name }}`
        : gt`Added skill ${{ name: result.skill.name }}`,
    });
    props.onSaved();
  };

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSave();
      }}
    >
      <DialogPanel>
        <div className="grid gap-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid content-start gap-1">
              <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                <T>Skill name</T>
                <Input
                  value={name}
                  readOnly={locked}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={gt`e.g. wayfinder`}
                  dir="ltr"
                  autoFocus={!isEditing && !props.readOnly}
                  required
                />
              </label>
              {name.trim().length > 0 && !nameValid ? (
                <span className="text-2xs text-destructive-foreground">
                  <T>Use lowercase letters, numbers, hyphens, or underscores.</T>
                </span>
              ) : duplicateCreateName ? (
                <span role="alert" className="text-2xs text-destructive-foreground">
                  <T>
                    A skill named <Var>{normalizedName}</Var> already exists. Edit the existing
                    skill instead.
                  </T>
                </span>
              ) : null}
            </div>
            <div className="grid content-start gap-1">
              <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                <T>Source (optional)</T>
                <Input
                  value={source}
                  readOnly={locked}
                  onChange={(event) => setSource(event.target.value)}
                  placeholder={gt`https://github.com/...`}
                  dir="ltr"
                />
              </label>
              {sourceTooLong ? (
                <span className="text-2xs text-destructive-foreground">
                  <T>Source must be 1,024 characters or fewer.</T>
                </span>
              ) : null}
            </div>
          </div>

          <div className="grid gap-1">
            <label className="grid gap-1 text-xs font-medium text-muted-foreground">
              <T>Description (optional)</T>
              <Input
                value={description}
                readOnly={locked}
                onChange={(event) => {
                  setDescription(event.target.value);
                  setDescriptionTouched(true);
                }}
                placeholder={gt`Leave blank to extract from SKILL.md frontmatter`}
              />
            </label>
            {descriptionTooLong ? (
              <span className="text-2xs text-destructive-foreground">
                <T>Description must be 1,024 characters or fewer.</T>
              </span>
            ) : missingDescriptionHint ? (
              <span className="text-2xs text-muted-foreground">
                <T>
                  Tip: include a short description here or in SKILL.md frontmatter so agents know
                  when to invoke this skill.
                </T>
              </span>
            ) : null}
          </div>

          <div className="grid gap-2.5 rounded-lg border border-border/70 bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <FileTextIcon className="size-3.5 text-muted-foreground" aria-hidden />
                <span className="text-xs font-medium text-foreground">
                  <T>Files</T>
                </span>
                <Badge variant="secondary">{files.length}</Badge>
              </div>
              {!props.readOnly ? (
                <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 sm:max-w-sm">
                  <Input
                    size="sm"
                    value={newFilePath}
                    disabled={saving}
                    aria-label={gt`Companion file path`}
                    onChange={(event) => {
                      setNewFilePath(event.target.value);
                      if (newFileError !== null) setNewFileError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleAddCompanionFile();
                      }
                    }}
                    placeholder={gt`references/guide.md`}
                    dir="ltr"
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={saving || newFilePath.length === 0}
                    onClick={handleAddCompanionFile}
                  >
                    <PlusIcon aria-hidden />
                    <T>Add</T>
                  </Button>
                </div>
              ) : null}
            </div>

            {newFileError !== null ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {newFileError}
              </p>
            ) : null}

            <div className="flex flex-wrap gap-1.5">
              {files.map((file) => {
                const isActive = file.path === activeFile.path;
                return (
                  <div
                    key={file.path}
                    className={`inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-1 text-xs ${
                      isActive
                        ? "border-primary/50 bg-accent text-accent-foreground"
                        : "border-border/60 bg-background/70 text-muted-foreground"
                    }`}
                  >
                    <button
                      type="button"
                      className="max-w-52 truncate font-mono"
                      dir="ltr"
                      aria-pressed={isActive}
                      onClick={() => {
                        setSelectedPath(file.path);
                        setMarkdownTab("edit");
                      }}
                    >
                      {file.path}
                    </button>
                    {!locked && file.path !== "SKILL.md" ? (
                      <button
                        type="button"
                        className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-destructive"
                        aria-label={gt`Remove file ${{ path: file.path }}`}
                        onClick={() => handleRemoveCompanionFile(file.path)}
                      >
                        <Trash2Icon className="size-3" aria-hidden />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-mono text-xs text-muted-foreground" dir="ltr">
                  {activeFile.path}
                </span>
                {isMarkdownFile ? (
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant={markdownTab === "edit" ? "secondary" : "ghost"}
                      aria-pressed={markdownTab === "edit"}
                      onClick={() => setMarkdownTab("edit")}
                    >
                      <T>Edit</T>
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant={markdownTab === "preview" ? "secondary" : "ghost"}
                      aria-pressed={markdownTab === "preview"}
                      onClick={() => setMarkdownTab("preview")}
                    >
                      <T>Preview</T>
                    </Button>
                  </div>
                ) : null}
              </div>

              {isMarkdownFile && markdownTab === "preview" ? (
                activeFile.content.trim().length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border/60 px-4 py-8 text-center text-sm text-muted-foreground">
                    <T>This file is empty.</T>
                  </p>
                ) : (
                  <div className="max-h-80 overflow-y-auto rounded-lg border border-border/60 bg-background/70 p-4 text-sm">
                    <ChatMarkdown text={activeFile.content} cwd={undefined} />
                  </div>
                )
              ) : (
                <Textarea
                  value={activeFile.content}
                  readOnly={locked}
                  aria-label={gt`Contents of ${{ path: activeFile.path }}`}
                  onChange={(event) => updateActiveFileContent(event.target.value)}
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                      event.preventDefault();
                      if (canSave) void handleSave();
                    }
                  }}
                  dir="ltr"
                  rows={8}
                  placeholder={
                    activeFile.path === "SKILL.md"
                      ? gt`Write SKILL.md instructions in Markdown…`
                      : gt`Write file contents…`
                  }
                />
              )}
              {bundleTooLarge ? (
                <p role="alert" className="text-xs text-destructive-foreground">
                  <T>Total skill size cannot exceed 512 KiB.</T>
                </p>
              ) : null}
            </div>
          </div>

          {errorMessage !== null ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {errorMessage}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button type="button" variant="outline" disabled={saving} onClick={props.onCancel}>
          {props.readOnly ? <T>Close</T> : <T>Cancel</T>}
        </Button>
        {!props.readOnly ? (
          <Button type="submit" disabled={!canSave}>
            <SaveIcon aria-hidden />
            {saving ? <T>Saving…</T> : isEditing ? <T>Save skill</T> : <T>Add skill</T>}
          </Button>
        ) : null}
      </DialogFooter>
    </form>
  );
}

export interface CloudProjectSkillDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly disabled: boolean;
  readonly readOnly: boolean;
  readonly cloudProjectId: string;
  readonly existingSkillNames: ReadonlySet<string>;
  readonly mode: "create" | "edit";
  readonly skillSummary: CloudProjectSkillSummary | null;
  readonly skillDetail: CloudProjectSkillDetail | null;
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly onRetryLoad: () => void;
  readonly onSaveSkill: (input: CloudProjectUpsertSkillInput) => Promise<SkillSaveResult>;
}

export function CloudProjectSkillDialog(props: CloudProjectSkillDialogProps) {
  const [saving, setSaving] = useState(false);
  const editorKey =
    props.mode === "create"
      ? "create"
      : `${props.skillDetail?.id ?? props.skillSummary?.id ?? "edit"}:${props.skillDetail?.updatedAt ?? 0}`;

  return (
    <Dialog
      open={props.open}
      onOpenChange={(next) => {
        if (!next && saving) return;
        props.onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <BookOpenIcon className="size-4 text-info" aria-hidden />
              {props.mode === "create" ? (
                <T>Add skill</T>
              ) : (
                <T>
                  Skill: <Var>{props.skillDetail?.name ?? props.skillSummary?.name ?? ""}</Var>
                </T>
              )}
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Project-scoped Agent Skills are synced from Atlas and automatically available to
              Claude Code, Codex, and Antigravity in this Cloud Project.
            </T>
          </DialogDescription>
        </DialogHeader>

        {props.mode === "edit" && props.loading ? (
          <>
            <DialogPanel>
              <p className="py-6 text-center text-sm text-muted-foreground">
                <T>Loading skill files from Atlas…</T>
              </p>
            </DialogPanel>
            <DialogFooter variant="bare">
              <Button variant="outline" onClick={() => props.onOpenChange(false)}>
                <T>Cancel</T>
              </Button>
            </DialogFooter>
          </>
        ) : props.mode === "edit" && props.loadError !== null ? (
          <>
            <DialogPanel>
              <div className="grid gap-3 py-2">
                <p role="alert" className="text-sm text-destructive-foreground">
                  {props.loadError}
                </p>
                <div>
                  <Button size="sm" variant="outline" onClick={props.onRetryLoad}>
                    <T>Retry</T>
                  </Button>
                </div>
              </div>
            </DialogPanel>
            <DialogFooter variant="bare">
              <Button variant="outline" onClick={() => props.onOpenChange(false)}>
                <T>Close</T>
              </Button>
            </DialogFooter>
          </>
        ) : (
          <SkillEditorForm
            key={editorKey}
            disabled={props.disabled}
            readOnly={props.readOnly}
            cloudProjectId={props.cloudProjectId}
            existingSkillNames={props.existingSkillNames}
            initialDetail={props.mode === "edit" ? props.skillDetail : null}
            onSavingChange={setSaving}
            onSaveSkill={props.onSaveSkill}
            onCancel={() => props.onOpenChange(false)}
            onSaved={() => props.onOpenChange(false)}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

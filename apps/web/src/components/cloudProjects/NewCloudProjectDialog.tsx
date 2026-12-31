import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import { CloudIcon, KeyRoundIcon } from "lucide-react";
import { useState } from "react";

import {
  cloudProjectsEnvironment,
  refreshCloudProjectsStatus,
  useCloudProjectsAnchorEnvironmentId,
  useCloudProjectsStatus,
} from "~/state/cloudProjects";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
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
import { AtlasConnectDialog } from "./AtlasConnectDialog";

export interface NewCloudProjectDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function NewCloudProjectDialog({ open, onOpenChange }: NewCloudProjectDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const environmentId = useCloudProjectsAnchorEnvironmentId();
  const statusResult = useCloudProjectsStatus(open ? environmentId : null);
  const status = AsyncResult.getOrElse(statusResult, () => null);
  const canCreate = useAtomValue(cloudProjectsEnvironment.create.permissionAtom(environmentId));
  const createCmd = useAtomCommand(cloudProjectsEnvironment.create, { reportFailure: false });

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [creating, setCreating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);

  const isSignedIn = status?.authState === "signed_in";

  const reset = () => {
    setName("");
    setDescription("");
    setInstructions("");
    setErrorMessage(null);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canCreate || creating || environmentId === null || name.trim().length === 0) return;
    setCreating(true);
    setErrorMessage(null);
    const result = await createCmd({
      environmentId,
      input: {
        name: name.trim(),
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
        ...(instructions.trim().length > 0 ? { instructions } : {}),
      },
    });
    setCreating(false);
    if (result._tag === "Failure") {
      setErrorMessage(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({
      type: "success",
      title: gt`Created Cloud Project ${{ name: result.value.name }}`,
    });
    reset();
    onOpenChange(false);
    void navigate({
      to: "/cloud-projects/$cloudProjectId",
      params: { cloudProjectId: result.value.id },
    });
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (creating) return;
          if (!next) reset();
          onOpenChange(next);
        }}
      >
        <DialogPopup className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              <span className="inline-flex items-center gap-2">
                <CloudIcon className="size-4 text-info" aria-hidden />
                <T>New Cloud Project</T>
              </span>
            </DialogTitle>
            <DialogDescription>
              <T>Atlas shares these instructions with every thread in this project.</T>
            </DialogDescription>
          </DialogHeader>

          {!isSignedIn ? (
            <>
              <DialogPanel>
                <div className="grid gap-3">
                  <p className="text-sm text-muted-foreground">
                    <T>Sign in to Atlas first to create and sync Cloud Projects.</T>
                  </p>
                  <div>
                    <Button onClick={() => setConnectOpen(true)}>
                      <KeyRoundIcon aria-hidden />
                      <T>Connect Atlas</T>
                    </Button>
                  </div>
                </div>
              </DialogPanel>
              <DialogFooter variant="bare">
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  <T>Cancel</T>
                </Button>
              </DialogFooter>
            </>
          ) : (
            <form
              className="flex min-h-0 flex-1 flex-col"
              onSubmit={(event) => void handleSubmit(event)}
            >
              <DialogPanel>
                <fieldset className="grid min-w-0 gap-3" disabled={creating}>
                  <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                    <T>Name</T>
                    <Input
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      placeholder={gt`e.g. Home Renovation`}
                      autoFocus
                      required
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                    <T>Description</T>
                    <Input
                      value={description}
                      onChange={(event) => setDescription(event.target.value)}
                      placeholder={gt`Short summary (optional)`}
                    />
                  </label>
                  <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                    <T>Instructions (Markdown)</T>
                    <Textarea
                      value={instructions}
                      onChange={(event) => setInstructions(event.target.value)}
                      placeholder={gt`Goals, style guidance, background context…`}
                      rows={5}
                    />
                  </label>
                  {errorMessage !== null ? (
                    <p role="alert" className="text-sm text-destructive-foreground">
                      {errorMessage}
                    </p>
                  ) : null}
                </fieldset>
              </DialogPanel>
              <DialogFooter variant="bare">
                <Button
                  type="button"
                  disabled={creating}
                  variant="outline"
                  onClick={() => {
                    reset();
                    onOpenChange(false);
                  }}
                >
                  <T>Cancel</T>
                </Button>
                <Button type="submit" disabled={!canCreate || creating || name.trim().length === 0}>
                  {creating ? <T>Creating…</T> : <T>Create project</T>}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogPopup>
      </Dialog>

      <AtlasConnectDialog
        open={connectOpen}
        onOpenChange={setConnectOpen}
        environmentId={environmentId}
      />
    </>
  );
}

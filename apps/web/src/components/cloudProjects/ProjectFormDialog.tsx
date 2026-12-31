import { T } from "gt-react";
import type { FormEvent, ReactNode } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

export function ProjectFormDialog(props: {
  open: boolean;
  title: string;
  submitLabel: string;
  busy: boolean;
  disabled: boolean;
  onClose: () => void;
  onSubmit: (event: FormEvent) => void;
  children: ReactNode;
}) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <span className="wrap-anywhere">{props.title}</span>
          </DialogTitle>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (!props.busy && !props.disabled) props.onSubmit(event);
          }}
        >
          <DialogPanel>
            <fieldset
              className="grid min-w-0 grid-cols-1 gap-3 text-xs font-medium text-muted-foreground [&>label]:grid [&>label]:gap-1"
              disabled={props.busy}
            >
              {props.children}
            </fieldset>
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button type="button" variant="outline" disabled={props.busy} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={props.busy || props.disabled}>
              {props.busy ? <T>Saving…</T> : props.submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

export function AtlasDraftConflict({
  onReload,
  onKeep,
}: {
  onReload: () => void;
  onKeep: () => void;
}) {
  return (
    <div
      role="alert"
      className="grid gap-2 rounded-lg bg-warning/10 p-3 text-sm text-warning-foreground"
    >
      <T>This changed in Atlas while you were editing.</T>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="xs" variant="outline" onClick={onReload}>
          <T>Use latest</T>
        </Button>
        <Button type="button" size="xs" variant="outline" onClick={onKeep}>
          <T>Keep mine</T>
        </Button>
      </div>
    </div>
  );
}

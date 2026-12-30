import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import { CloudIcon, ExternalLinkIcon, FileTextIcon, Link2Icon } from "lucide-react";

import { ensureLocalApi } from "~/localApi";
import { useCloudProjectDetail } from "~/state/cloudProjects";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

const HTTP_URL_PATTERN = /^https?:\/\//i;

export function ThreadDetailsCloudProject(props: {
  readonly environmentId: EnvironmentId;
  readonly cloudProjectId: string;
  readonly projectName: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const detailResult = useCloudProjectDetail(props.environmentId, props.cloudProjectId);
  const detail = AsyncResult.getOrElse(detailResult, () => null);

  return (
    <div className="grid gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <CloudIcon className="size-3.5 shrink-0 text-info" aria-hidden />
          <span className="truncate text-xs font-medium text-foreground">
            {detail?.name ?? props.projectName}
          </span>
        </div>
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/cloud-projects/$cloudProjectId",
              params: { cloudProjectId: props.cloudProjectId },
            })
          }
        >
          <FileTextIcon aria-hidden />
          <T>Instructions</T>
        </Button>
      </div>
      {detail?.description ? (
        <p className="text-xs text-muted-foreground">{detail.description}</p>
      ) : null}
      {detail && detail.pointers.length > 0 ? (
        <div className="grid gap-1">
          <div className="flex items-center gap-1 text-2xs font-medium text-muted-foreground">
            <Link2Icon className="size-3" aria-hidden />
            <T>Pointers</T>
          </div>
          {detail.pointers.slice(0, 6).map((pointer) => {
            const isHttp = HTTP_URL_PATTERN.test(pointer.ref.trim());
            return (
              <div
                key={pointer.id}
                className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border/50 bg-muted/30 px-2 py-1"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <Badge variant="outline">{pointer.tool}</Badge>
                  {isHttp ? (
                    <button
                      type="button"
                      className="inline-flex min-w-0 items-center gap-1 text-left text-xs text-foreground hover:underline"
                      aria-label={gt`Open pointer ${{ label: pointer.label }}`}
                      onClick={() => void ensureLocalApi().shell.openExternal(pointer.ref)}
                    >
                      <span className="truncate">{pointer.label}</span>
                      <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                    </button>
                  ) : (
                    <span className="truncate text-xs text-foreground">{pointer.label}</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

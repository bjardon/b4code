import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ATLAS_LOOPBACK_CALLBACK_URI,
  ATLAS_OAUTH_CALLBACK_PATH,
  DEFAULT_ATLAS_MCP_URL,
  type CloudProjectsStatus,
} from "@t3tools/contracts/cloudProjects";

import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react";
import {
  CheckCircle2Icon,
  ChevronRightIcon,
  CloudIcon,
  CopyIcon,
  ExternalLinkIcon,
  LogOutIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { ensureLocalApi } from "~/localApi";
import {
  cloudProjectsEnvironment,
  refreshCloudProjectsStatus,
  useCloudProjectsAnchorEnvironmentId,
  useCloudProjectsStatus,
} from "~/state/cloudProjects";

import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../ui/collapsible";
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
import { toastManager } from "../ui/toast";

export interface AtlasConnectDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId?: EnvironmentId | null;
  readonly onSignedIn?: () => void;
}

export function AtlasConnectDialog({
  open,
  onOpenChange,
  environmentId: explicitEnvironmentId,
  onSignedIn,
}: AtlasConnectDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const anchorEnvironmentId = useCloudProjectsAnchorEnvironmentId();
  const environmentId = explicitEnvironmentId ?? anchorEnvironmentId;
  const canConfigure = useAtomValue(
    cloudProjectsEnvironment.configure.permissionAtom(environmentId),
  );
  const canAuthenticate = useAtomValue(
    cloudProjectsEnvironment.authStart.permissionAtom(environmentId),
  );
  const canSync = useAtomValue(cloudProjectsEnvironment.sync.permissionAtom(environmentId));

  const statusResult = useCloudProjectsStatus(open ? environmentId : null);
  const status: CloudProjectsStatus | null = AsyncResult.getOrElse(statusResult, () => null);

  const configureCmd = useAtomCommand(cloudProjectsEnvironment.configure, { reportFailure: false });
  const authStartCmd = useAtomCommand(cloudProjectsEnvironment.authStart, { reportFailure: false });
  const authCompleteCmd = useAtomCommand(cloudProjectsEnvironment.authComplete, {
    reportFailure: false,
  });
  const signOutCmd = useAtomCommand(cloudProjectsEnvironment.authSignOut, { reportFailure: false });
  const syncCmd = useAtomCommand(cloudProjectsEnvironment.sync, { reportFailure: false });

  const [mcpUrlOverride, setMcpUrlOverride] = useState<string | null>(null);
  const [clientIdOverride, setClientIdOverride] = useState<string | null>(null);
  const [redirectUriOverride, setRedirectUriOverride] = useState<string | null>(null);

  const mcpUrl = mcpUrlOverride ?? status?.config.mcpUrl ?? DEFAULT_ATLAS_MCP_URL;
  const clientId = clientIdOverride ?? status?.config.clientId ?? "";
  const redirectUri = redirectUriOverride ?? status?.config.redirectUri ?? "";

  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [activeRedirectUri, setActiveRedirectUri] = useState<string | null>(null);
  const [usesServerCallback, setUsesServerCallback] = useState(false);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [busy, setBusy] = useState<"save" | "start" | "complete" | "sync" | "signout" | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const resetForm = () => {
    setMcpUrlOverride(null);
    setClientIdOverride(null);
    setRedirectUriOverride(null);
    setAuthUrl(null);
    setActiveRedirectUri(null);
    setCallbackUrl("");
    setErrorMessage(null);
  };

  const isSignedIn = status?.authState === "signed_in";
  const waitingForOAuth = authUrl !== null && !isSignedIn;
  const announcedAuthUrlRef = useRef<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe to external OAuth browser callback completion
  useEffect(() => {
    if (!open || environmentId === null) return;
    const refresh = () => refreshCloudProjectsStatus(environmentId);
    const onMessage = (event: MessageEvent) => {
      if (
        event.origin === window.location.origin &&
        typeof event.data === "object" &&
        event.data !== null &&
        "type" in event.data &&
        event.data.type === "b4-atlas-auth-complete"
      ) {
        refresh();
      }
    };
    window.addEventListener("message", onMessage);
    if (!waitingForOAuth) {
      return () => window.removeEventListener("message", onMessage);
    }
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    const pollTimer = window.setInterval(refresh, 1500);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(pollTimer);
    };
  }, [open, environmentId, waitingForOAuth]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fire toast and callback once when OAuth status transitions to signed_in
  useEffect(() => {
    if (!open || !isSignedIn || authUrl === null || announcedAuthUrlRef.current === authUrl) return;
    announcedAuthUrlRef.current = authUrl;
    toastManager.add({ type: "success", title: gt`Signed in to Atlas` });
    onSignedIn?.();
  }, [open, isSignedIn, authUrl, gt, onSignedIn]);

  const defaultOriginCallback =
    typeof window !== "undefined" && window.location.origin.startsWith("http")
      ? `${window.location.origin}${ATLAS_OAUTH_CALLBACK_PATH}`
      : ATLAS_LOOPBACK_CALLBACK_URI;

  const handleSaveConfig = async () => {
    if (environmentId === null) return;
    setBusy("save");
    setErrorMessage(null);
    const result = await configureCmd({
      environmentId,
      input: {
        mcpUrl: mcpUrl.trim() || DEFAULT_ATLAS_MCP_URL,
        clientId: clientId.trim() || null,
        redirectUri: redirectUri.trim() || null,
      },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      setErrorMessage(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setMcpUrlOverride(null);
    setClientIdOverride(null);
    setRedirectUriOverride(null);
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({ type: "success", title: gt`Saved Atlas configuration` });
  };

  const handleStartSignIn = async () => {
    if (environmentId === null || !canAuthenticate || status === null) return;
    setBusy("start");
    setErrorMessage(null);
    const trimmedClientId = clientId.trim();
    if (
      canConfigure &&
      (status.config.mcpUrl !== (mcpUrl.trim() || DEFAULT_ATLAS_MCP_URL) ||
        (status.config.clientId ?? "") !== trimmedClientId ||
        (status.config.redirectUri ?? "") !== redirectUri.trim())
    ) {
      const saved = await configureCmd({
        environmentId,
        input: {
          mcpUrl: mcpUrl.trim() || DEFAULT_ATLAS_MCP_URL,
          clientId: trimmedClientId || null,
          redirectUri: redirectUri.trim() || null,
        },
      });
      if (saved._tag === "Failure") {
        setBusy(null);
        setErrorMessage(formatEnvironmentQueryError(saved.cause, m));
        return;
      }
    }
    const preferredRedirect = redirectUri.trim() || defaultOriginCallback;
    const result = await authStartCmd({
      environmentId,
      input: { redirectUri: preferredRedirect },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      setErrorMessage(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setAuthUrl(result.value.authorizationUrl);
    setActiveRedirectUri(result.value.redirectUri);
    setUsesServerCallback(result.value.usesServerCallback);
    void ensureLocalApi().shell.openExternal(result.value.authorizationUrl);
  };

  const handleCompleteSignIn = async () => {
    if (environmentId === null || callbackUrl.trim().length === 0) return;
    setBusy("complete");
    setErrorMessage(null);
    const result = await authCompleteCmd({
      environmentId,
      input: { callbackUrl: callbackUrl.trim() },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      setErrorMessage(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    refreshCloudProjectsStatus(environmentId);
    setAuthUrl(null);
    setCallbackUrl("");
    toastManager.add({ type: "success", title: gt`Signed in to Atlas` });
    onSignedIn?.();
  };

  const handleSync = async () => {
    if (environmentId === null) return;
    setBusy("sync");
    setErrorMessage(null);
    const result = await syncCmd({ environmentId, input: {} });
    setBusy(null);
    if (result._tag === "Failure") {
      setErrorMessage(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({ type: "success", title: gt`Synced Cloud Projects` });
  };

  const handleSignOut = async () => {
    if (environmentId === null) return;
    setBusy("signout");
    setErrorMessage(null);
    const result = await signOutCmd({ environmentId, input: {} });
    setBusy(null);
    if (result._tag === "Failure") {
      setErrorMessage(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    setAuthUrl(null);
    setActiveRedirectUri(null);
    setCallbackUrl("");
    refreshCloudProjectsStatus(environmentId);
    toastManager.add({ type: "success", title: gt`Signed out of Atlas` });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy !== null) return;
        if (!next) resetForm();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <CloudIcon className="size-4 text-info" aria-hidden />
              <T>Atlas Cloud Projects</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>Sync instructions, pointers and skills across your projects.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid grid-cols-1 gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                {isSignedIn ? (
                  <>
                    <CheckCircle2Icon className="size-4 text-success" aria-hidden />
                    <span>
                      <T>Connected to Atlas</T>
                    </span>
                    <Badge variant="secondary">
                      {(status?.projects.length ?? 0) === 1
                        ? gt`1 project`
                        : gt`${{ count: status?.projects.length ?? 0 }} projects`}
                    </Badge>
                  </>
                ) : (
                  <>
                    <CloudIcon className="size-4 text-muted-foreground" aria-hidden />
                    <span className="text-muted-foreground">
                      {status?.authState === "unconfigured" ? (
                        <T>Enter a Clerk public client ID or CIMD URL to sign in</T>
                      ) : (
                        <T>Not signed in</T>
                      )}
                    </span>
                  </>
                )}
              </div>
              {isSignedIn ? (
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!canSync || busy !== null}
                    onClick={() => void handleSync()}
                  >
                    <RefreshCwIcon aria-hidden />
                    <T>Sync</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={!canAuthenticate || busy !== null}
                    onClick={() => void handleSignOut()}
                  >
                    <LogOutIcon aria-hidden />
                    <T>Sign out</T>
                  </Button>
                </div>
              ) : null}
            </div>

            {canConfigure && !waitingForOAuth ? (
              <Collapsible
                key={status?.authState}
                defaultOpen={status?.authState === "unconfigured"}
              >
                <CollapsibleTrigger render={<Button size="sm" variant="ghost-muted" />}>
                  <ChevronRightIcon className="in-data-panel-open:rotate-90" aria-hidden />
                  <T>Advanced settings</T>
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="mt-3 grid gap-3">
                    <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                      <T>Atlas MCP endpoint</T>
                      <Input
                        value={mcpUrl}
                        onChange={(event) => setMcpUrlOverride(event.target.value)}
                        placeholder={DEFAULT_ATLAS_MCP_URL}
                        spellCheck={false}
                        dir="ltr"
                      />
                    </label>
                    <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                      <T>OAuth client ID</T>
                      <Input
                        value={clientId}
                        onChange={(event) => setClientIdOverride(event.target.value)}
                        placeholder={gt`Clerk client ID or https://…/b4-atlas-client.json`}
                        spellCheck={false}
                        dir="ltr"
                      />
                    </label>
                    <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                      <T>Redirect URI (optional)</T>
                      <Input
                        value={redirectUri}
                        onChange={(event) => setRedirectUriOverride(event.target.value)}
                        placeholder={defaultOriginCallback}
                        spellCheck={false}
                        dir="ltr"
                      />
                    </label>
                    <div className="flex justify-start">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null || environmentId === null}
                        onClick={() => void handleSaveConfig()}
                      >
                        <T>Save config</T>
                      </Button>
                    </div>
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            ) : null}

            {waitingForOAuth ? (
              <div className="grid gap-3 rounded-lg border border-info/30 bg-info/5 p-3">
                <p className="text-xs text-muted-foreground">
                  {usesServerCallback ? (
                    <T>
                      Complete sign-in in your browser. If the callback page cannot reach this
                      server, paste the final browser address below.
                    </T>
                  ) : (
                    <T>
                      Approve access in your browser, then paste the redirected callback address
                      below.
                    </T>
                  )}
                </p>
                {activeRedirectUri ? (
                  <p className="truncate font-mono text-2xs text-muted-foreground" dir="ltr">
                    {activeRedirectUri}
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void ensureLocalApi().shell.openExternal(authUrl)}
                  >
                    <ExternalLinkIcon aria-hidden />
                    <T>Open sign-in page</T>
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => copyToClipboard(authUrl)}>
                    <CopyIcon aria-hidden />
                    {isCopied ? <T>Copied</T> : <T>Copy link</T>}
                  </Button>
                </div>
                <div className="flex gap-2">
                  <Input
                    value={callbackUrl}
                    onChange={(event) => setCallbackUrl(event.target.value)}
                    aria-label={gt`Paste callback URL…`}
                    placeholder={gt`Paste callback URL…`}
                    inputMode="url"
                    spellCheck={false}
                    dir="ltr"
                  />
                  <Button
                    size="sm"
                    disabled={!canAuthenticate || busy !== null || callbackUrl.trim().length === 0}
                    onClick={() => void handleCompleteSignIn()}
                  >
                    <T>Finish</T>
                  </Button>
                </div>
              </div>
            ) : null}

            {errorMessage !== null ? (
              <p role="alert" className="wrap-anywhere text-sm text-error-foreground">
                {errorMessage}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            disabled={busy !== null}
            onClick={() => {
              resetForm();
              onOpenChange(false);
            }}
          >
            <T>Close</T>
          </Button>
          {!isSignedIn && !waitingForOAuth ? (
            <Button
              disabled={
                status === null ||
                !canAuthenticate ||
                busy !== null ||
                environmentId === null ||
                clientId.trim().length === 0
              }
              onClick={() => void handleStartSignIn()}
            >
              <T>Sign in with Clerk</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

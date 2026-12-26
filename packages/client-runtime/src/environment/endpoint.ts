import { HUB_ROUTE_PREFIX } from "@t3tools/contracts/hub";
import { parseUrl } from "@t3tools/shared/url";

export * from "@t3tools/shared/advertisedEndpoint";

const HUB_BASE_PATH = new RegExp(`^${HUB_ROUTE_PREFIX}/[^/]+/`);

/** Whether an environment is reached through a control plane, under a path of its origin. */
export const isHubBaseUrl = (httpBaseUrl: string | null): boolean =>
  httpBaseUrl !== null && HUB_BASE_PATH.test(parseUrl(httpBaseUrl)?.pathname ?? "");

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  // Any other path in a saved address is not part of where the server listens.
  const prefix = HUB_BASE_PATH.exec(url.pathname)?.[0].slice(0, -1) ?? "";
  url.pathname = `${prefix}${pathname}`;
  url.search = "";
  url.hash = "";
  return url.toString();
};

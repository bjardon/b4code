import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";

import { EnvironmentPage } from "../components/environments/EnvironmentPage";
import { ENVIRONMENT_TABS, type EnvironmentTab } from "../components/environments/environmentTabs";

export const Route = createFileRoute("/_chat/environments/$environmentId")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { tab?: EnvironmentTab; project?: string; checkout?: string } => {
    const tab = ENVIRONMENT_TABS.find((candidate) => candidate === raw.tab);
    const text = (value: unknown) =>
      typeof value === "string" && value.length > 0 ? value : undefined;
    const project = text(raw.project);
    const checkout = text(raw.checkout);
    return {
      ...(tab === undefined || tab === "overview" ? {} : { tab }),
      // Settings' scope opens one project; the machine stays this environment.
      ...(project === undefined ? {} : { project }),
      ...(checkout === undefined ? {} : { checkout }),
    };
  },
  component: EnvironmentRoute,
});

function EnvironmentRoute() {
  const { environmentId } = Route.useParams();
  const { tab, project, checkout } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <EnvironmentPage
      key={environmentId}
      environmentId={EnvironmentId.make(environmentId)}
      tab={tab ?? "overview"}
      scope={{ project, checkout }}
      onScopeChange={(next) =>
        void navigate({
          search: {
            ...(tab === undefined ? {} : { tab }),
            ...(next.project === undefined ? {} : { project: next.project }),
            ...(next.checkout === undefined ? {} : { checkout: next.checkout }),
          },
        })
      }
    />
  );
}

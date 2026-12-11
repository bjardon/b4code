import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { EnvironmentPage } from "../components/environments/EnvironmentPage";

export const Route = createFileRoute("/_chat/environments/$environmentId")({
  component: EnvironmentRoute,
});

function EnvironmentRoute() {
  const { environmentId } = Route.useParams();
  return <EnvironmentPage key={environmentId} environmentId={EnvironmentId.make(environmentId)} />;
}

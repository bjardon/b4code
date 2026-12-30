import { createFileRoute } from "@tanstack/react-router";

import { CloudProjectPage } from "../components/cloudProjects/CloudProjectPage";

export const Route = createFileRoute("/_chat/cloud-projects/$cloudProjectId")({
  component: CloudProjectRoute,
});

function CloudProjectRoute() {
  const { cloudProjectId } = Route.useParams();
  return <CloudProjectPage key={cloudProjectId} cloudProjectId={cloudProjectId} />;
}

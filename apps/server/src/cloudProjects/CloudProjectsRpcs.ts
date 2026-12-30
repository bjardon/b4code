import {
  CLOUD_PROJECTS_WS_METHODS,
  CloudProjectsError,
  CloudProjectsRpcs,
  type CloudProjectsStreamEvent,
} from "@t3tools/contracts/cloudProjects";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as RpcGroup from "effect/rpc/RpcGroup";

import * as CloudProjectService from "./CloudProjectService.ts";

const CloudProjectsRpcGroup = RpcGroup.make(...CloudProjectsRpcs);

export const services = Effect.gen(function* () {
  return Option.match(yield* Effect.serviceOption(CloudProjectService.CloudProjectService), {
    onNone: () => Context.empty(),
    onSome: (service) => Context.make(CloudProjectService.CloudProjectService, service),
  });
});

export const handlers = Effect.gen(function* () {
  const serviceOption = yield* Effect.serviceOption(CloudProjectService.CloudProjectService);
  const unavailable = Effect.fail(
    new CloudProjectsError({
      code: "INTERNAL_ERROR",
      message: "Cloud Projects are not available on this server.",
    }),
  );
  const withService = <A, E>(
    use: (service: CloudProjectService.CloudProjectService["Service"]) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | CloudProjectsError> =>
    Option.isSome(serviceOption) ? use(serviceOption.value) : unavailable;

  return CloudProjectsRpcGroup.of({
    [CLOUD_PROJECTS_WS_METHODS.subscribe]: () => {
      if (Option.isNone(serviceOption)) return Stream.fromEffect(unavailable);
      const service = serviceOption.value;
      return Stream.unwrap(
        Effect.gen(function* () {
          const initial: CloudProjectsStreamEvent = {
            type: "snapshot",
            status: yield* service.status,
          };
          return Stream.make(initial).pipe(Stream.concat(service.changes));
        }),
      );
    },
    [CLOUD_PROJECTS_WS_METHODS.status]: () => withService((service) => service.status),
    [CLOUD_PROJECTS_WS_METHODS.configure]: (input) =>
      withService((service) => service.configure(input)),
    [CLOUD_PROJECTS_WS_METHODS.authStart]: (input) =>
      withService((service) => service.authStart(input)),
    [CLOUD_PROJECTS_WS_METHODS.authComplete]: ({ callbackUrl }) =>
      withService((service) => service.authComplete(callbackUrl)),
    [CLOUD_PROJECTS_WS_METHODS.authSignOut]: () => withService((service) => service.authSignOut),
    [CLOUD_PROJECTS_WS_METHODS.sync]: () => withService((service) => service.sync),
    [CLOUD_PROJECTS_WS_METHODS.get]: (input) => withService((service) => service.get(input)),
    [CLOUD_PROJECTS_WS_METHODS.create]: (input) => withService((service) => service.create(input)),
    [CLOUD_PROJECTS_WS_METHODS.update]: (input) => withService((service) => service.update(input)),
    [CLOUD_PROJECTS_WS_METHODS.delete]: ({ cloudProjectId }) =>
      withService((service) => service.deleteProject(cloudProjectId)),
    [CLOUD_PROJECTS_WS_METHODS.upsertPointer]: (input) =>
      withService((service) => service.upsertPointer(input)),
    [CLOUD_PROJECTS_WS_METHODS.removePointer]: (input) =>
      withService((service) => service.removePointer(input)),
    [CLOUD_PROJECTS_WS_METHODS.getSkill]: (input) =>
      withService((service) => service.getSkill(input)),
    [CLOUD_PROJECTS_WS_METHODS.upsertSkill]: (input) =>
      withService((service) => service.upsertSkill(input)),
    [CLOUD_PROJECTS_WS_METHODS.removeSkill]: (input) =>
      withService((service) => service.removeSkill(input)),
    [CLOUD_PROJECTS_WS_METHODS.share]: (input) => withService((service) => service.share(input)),
    [CLOUD_PROJECTS_WS_METHODS.unshare]: (input) =>
      withService((service) => service.unshare(input)),
  });
});

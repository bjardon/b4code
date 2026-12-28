import { HUB_NODE_AWAY_DEFECT } from "@t3tools/contracts/hub";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/**
 * The RPC frames as they travel, so the hub can forward and replay them without decoding values
 * a newer machine may have added fields to.
 */
export interface RequestFrame {
  readonly _tag: "Request";
  readonly id: string | number;
  readonly tag: string;
  readonly payload: unknown;
}

export type ClientFrame =
  | RequestFrame
  | { readonly _tag: "Ack" | "Interrupt"; readonly requestId: string | number }
  | { readonly _tag: "Ping" | "Eof" };

export type EncodedExit =
  | { readonly _tag: "Success"; readonly value?: unknown }
  | { readonly _tag: "Failure"; readonly cause: ReadonlyArray<unknown> };

export type ServerFrame =
  | {
      readonly _tag: "Chunk";
      readonly requestId: string | number;
      readonly values: ReadonlyArray<unknown>;
    }
  | { readonly _tag: "Exit"; readonly requestId: string | number; readonly exit: EncodedExit }
  | { readonly _tag: "Pong" }
  | { readonly _tag: "Defect"; readonly defect: unknown };

const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const isId = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number";

/** Frames are single objects or arrays of them; anything unreadable is dropped. */
function parseFrames(data: string | Uint8Array): ReadonlyArray<Record<string, unknown>> {
  const parsed = parse(typeof data === "string" ? data : new TextDecoder().decode(data));
  if (parsed._tag === "None") return [];
  const frames: ReadonlyArray<unknown> = Array.isArray(parsed.value)
    ? parsed.value
    : [parsed.value];
  return frames.filter((frame): frame is Record<string, unknown> => Predicate.isObject(frame));
}

export function parseClientFrames(data: string | Uint8Array): ReadonlyArray<ClientFrame> {
  return parseFrames(data).flatMap((frame): ReadonlyArray<ClientFrame> => {
    switch (frame._tag) {
      case "Request":
        return isId(frame.id) && typeof frame.tag === "string"
          ? [{ _tag: "Request", id: frame.id, tag: frame.tag, payload: frame.payload ?? {} }]
          : [];
      case "Ack":
      case "Interrupt":
        return isId(frame.requestId) ? [{ _tag: frame._tag, requestId: frame.requestId }] : [];
      case "Ping":
      case "Eof":
        return [{ _tag: frame._tag }];
      default:
        return [];
    }
  });
}

function parseExit(exit: unknown): EncodedExit | undefined {
  if (!Predicate.isObject(exit) || !("_tag" in exit)) return undefined;
  if (exit._tag === "Success") {
    return { _tag: "Success", ...("value" in exit ? { value: exit.value } : {}) };
  }
  return exit._tag === "Failure" && "cause" in exit && Array.isArray(exit.cause)
    ? { _tag: "Failure", cause: exit.cause }
    : undefined;
}

export function parseServerFrames(data: string | Uint8Array): ReadonlyArray<ServerFrame> {
  return parseFrames(data).flatMap((frame): ReadonlyArray<ServerFrame> => {
    switch (frame._tag) {
      case "Chunk":
        return isId(frame.requestId) && Array.isArray(frame.values)
          ? [{ _tag: "Chunk", requestId: frame.requestId, values: frame.values }]
          : [];
      case "Exit": {
        const exit = parseExit(frame.exit);
        return isId(frame.requestId) && exit !== undefined
          ? [{ _tag: "Exit", requestId: frame.requestId, exit }]
          : [];
      }
      case "Pong":
        return [{ _tag: "Pong" }];
      case "Defect":
        return [{ _tag: "Defect", defect: frame.defect }];
      default:
        return [];
    }
  });
}

export const encodeFrame = (frame: ClientFrame | ServerFrame): string =>
  JSON.stringify(frame._tag === "Request" ? { ...frame, headers: [] } : frame);

const defectExit = (name: string, message: string): EncodedExit => ({
  _tag: "Failure",
  cause: [{ _tag: "Die", defect: { name, message } }],
});

/** Any RPC can fail with a defect, so a client reads this whatever the method declares. */
export const dieExit = (message: string) => defectExit("HubRequestFailed", message);

/** The machine is away and never saw the request. Clients treat it as not connected. */
export const awayExit = (message: string) => defectExit(HUB_NODE_AWAY_DEFECT, message);

export const failExit = (error: unknown): EncodedExit => ({
  _tag: "Failure",
  cause: [{ _tag: "Fail", error }],
});

/** The first readable message in a failed exit. */
export function exitMessage(exit: EncodedExit): string {
  if (exit._tag === "Success") return "";
  for (const reason of exit.cause) {
    if (!Predicate.isObject(reason)) continue;
    const detail =
      "error" in reason ? reason.error : "defect" in reason ? reason.defect : undefined;
    if (typeof detail === "string") return detail;
    if (Predicate.isObject(detail) && "message" in detail && typeof detail.message === "string") {
      return detail.message;
    }
  }
  return "The machine refused it without saying why.";
}

/** JSON with sorted keys, so the same request always has the same key. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (Predicate.isObject(value)) {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

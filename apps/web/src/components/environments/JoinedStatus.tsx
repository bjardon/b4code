import { Fragment, type ReactNode } from "react";

/** Status pieces joined with " · ", skipping null ones. Keys name each piece. */
export function JoinedStatus({ parts }: { parts: Readonly<Record<string, ReactNode>> }) {
  return Object.entries(parts)
    .filter(([, part]) => part !== null)
    .map(([key, part], index) => (
      <Fragment key={key}>
        {index > 0 ? " · " : null}
        {part}
      </Fragment>
    ));
}

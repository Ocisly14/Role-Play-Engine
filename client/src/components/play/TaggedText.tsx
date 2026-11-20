import type React from "react";
import type { LabelLookup } from "./playConstants";

/** The narrator writes each citation after the entity's name in the prose. */
const CITATION = /[ \t]*\[[^[\]\s]+\]/g;
/** `@[handle]` mention tokens in typed action text. */
const MENTION = /@\[([^[\]\s]+)\]/g;

function splitBy(
  text: string,
  pattern: RegExp,
  renderToken: (inner: string, key: string) => React.ReactNode
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = new RegExp(pattern.source, "g");
  let last = 0;
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    out.push(renderToken(match[1], `t${match.index}`));
    last = match.index + match[0].length;
    match = re.exec(text);
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function perceptionProse(text: string): string {
  return text.replace(CITATION, "");
}

/** Action text with `@[handle]` shown as `@label`. */
export function MentionPreview({
  text,
  labelOf,
}: {
  text: string;
  labelOf: LabelLookup;
}) {
  return (
    <>
      {splitBy(text, MENTION, (handle, key) => (
        <span key={key} className="text-blue-700 font-medium">
          @{labelOf(handle) ?? handle}
        </span>
      ))}
    </>
  );
}

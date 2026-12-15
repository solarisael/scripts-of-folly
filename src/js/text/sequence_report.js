// What the renderer last decided for a sequence span. The GPU runtime writes
// it; a host reads it or listens for the event. Neither side loads the other.
const reports = new WeakMap();

export const SEQUENCE_STATE_ATTRIBUTE = "data-folly-sequence";
export const SEQUENCE_EVENT = "folly:sequence";

/**
 * The renderer's last decision for `element`, or null when it has made none.
 * `state` is "ready" once the final image shows, and "native" when the
 * sequence cannot draw and the words keep their native ink. Then `code` names
 * the cause: "invalid", "nested", "limit", "unsupported" or "failed".
 */
export function sequence_report(element) {
  return reports.get(element) ?? null;
}

export function publish_sequence_report(element, report) {
  const previous = reports.get(element);
  const next = Object.freeze({ ...report });
  reports.set(element, next);

  if (element.getAttribute(SEQUENCE_STATE_ATTRIBUTE) !== next.state)
    element.setAttribute(SEQUENCE_STATE_ATTRIBUTE, next.state);

  // A new quality level or byte count is not news; a new decision is.
  if (
    previous?.state === next.state &&
    previous.code === next.code &&
    previous.message === next.message
  )
    return;

  const { CustomEvent } = element.ownerDocument.defaultView;
  element.dispatchEvent(
    new CustomEvent(SEQUENCE_EVENT, { bubbles: true, detail: next }),
  );
}

export function forget_sequence_report(element) {
  if (reports.delete(element)) element.removeAttribute(SEQUENCE_STATE_ATTRIBUTE);
}

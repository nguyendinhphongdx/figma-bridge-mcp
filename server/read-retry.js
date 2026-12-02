// A heavy frame can miss the deadline once while the plugin is still rendering it
// (a 1440x900 frame with many layers timed out once and succeeded on the next call).
// These reads change nothing, so one retry is safe; the retry asks for a lower
// scale, which is the usual reason a render is slow.
const RETRYABLE = new Set(["screenshot", "export_image", "export_svg"]);
const IS_TIMEOUT = /timed out/i;

export function isRetryableRead(operation) { return RETRYABLE.has(operation); }

/**
 * @returns {{ data: unknown, note?: string }}
 */
export async function sendReadWithRetry(bridge, operation, params, sessionId) {
  try {
    return { data: await bridge.sendOperation(operation, params, sessionId) };
  } catch (e) {
    if (!RETRYABLE.has(operation) || !IS_TIMEOUT.test(String(e && e.message))) throw e;

    const retry = Object.assign({}, params);
    let how = "again";
    if (operation !== "export_svg") {
      retry.scale = Math.max(0.5, (params && params.scale ? params.scale : 1) / 2);
      how = "at scale " + retry.scale;
    }
    try {
      const data = await bridge.sendOperation(operation, retry, sessionId);
      return { data, note: "The first attempt timed out; this result is from a retry " + how + "." };
    } catch (e2) {
      throw new Error(
        String(e2 && e2.message) + " (retried " + how + " after a first timeout). " +
        "The frame is probably too heavy to render in one go: try a child frame, a smaller scale, or export_svg."
      );
    }
  }
}

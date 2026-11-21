/**
 * Offscreen document messaging: single place that makes sure the engine
 * host exists and its listener is attached (ping/pong handshake — see the
 * known startup race of chrome.offscreen.createDocument) before sending.
 */

import type { SwToOffscreen } from "../shared/messages.ts";
import { delay } from "../shared/util.ts";

const OFFSCREEN_URL = "offscreen/offscreen.html";
const PING_ATTEMPTS = 20;
const PING_DELAY_MS = 250;

export async function sendToOffscreen(message: SwToOffscreen): Promise<void> {
  await ensureOffscreenReady();
  await chrome.runtime.sendMessage(message);
}

export async function ensureOffscreenReady(): Promise<void> {
  for (let attempt = 0; attempt < PING_ATTEMPTS; attempt++) {
    try {
      const reply = (await chrome.runtime.sendMessage({
        type: "engine:ping",
        payload: {},
      })) as { type?: string } | undefined;
      if (reply?.type === "engine:pong") return;
    } catch {
      /* no receiver yet */
    }
    await createOffscreen();
    await delay(PING_DELAY_MS);
  }
  throw new Error("offscreen engine host did not become ready");
}

/**
 * Passive liveness check: does the offscreen engine host exist? Unlike
 * ensureOffscreenReady this never creates it — startup uses it to tell
 * "the engine kept running while the worker was dead" (jobs survive) from
 * "the engine is gone" (jobs must be marked interrupted). Two attempts:
 * a transient message-port flake must not condemn live jobs.
 */
export async function isEngineAlive(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const reply = (await chrome.runtime.sendMessage({
        type: "engine:ping",
        payload: {},
      })) as { type?: string } | undefined;
      if (reply?.type === "engine:pong") return true;
    } catch {
      /* no receiver (yet) */
    }
    if (attempt === 0) await delay(PING_DELAY_MS);
  }
  return false;
}

async function createOffscreen(): Promise<void> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT" as chrome.runtime.ContextType],
  });
  if (contexts.length > 0) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["WORKERS" as chrome.offscreen.Reason],
      justification: "Runs the media download/remux worker",
    });
  } catch (err) {
    // Race with another creator is fine; anything else surfaces at ping.
    if (!String(err).includes("single offscreen")) {
      console.warn("[video-snatcher] offscreen create failed", err);
    }
  }
}

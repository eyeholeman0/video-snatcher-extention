/**
 * PreviewManager: turns UI hover requests into short engine-cut clips
 * (HLS/DASH only — progressive previews play directly in the popup) and
 * caches the resulting blob URLs until the media goes away or the UI
 * releases them.
 */

import type {
  OffscreenToSw,
  PreviewRequest,
  SwToUi,
} from "../shared/messages.ts";
import type { MediaRecord } from "../shared/types.ts";
import { hashString } from "../shared/util.ts";
import { installReplayRules, splitHeaders } from "./headers.ts";
import { sendToOffscreen } from "./offscreen.ts";
import { registry } from "./registry.ts";

type PreviewState = "pending" | "ready" | "failed";

export class PreviewManager {
  /** mediaId → cache entry. */
  #byMedia = new Map<
    string,
    { previewId: string; state: PreviewState; releaseRules: () => Promise<void> }
  >();

  constructor() {
    // Clips follow their media's lifetime: dismissed, cleared, TTL-evicted
    // or navigated-away media must not leave blob URLs, DNR replay rules
    // and OPFS clip dirs behind while the popup stays open.
    registry.onChange(() => {
      void this.#releaseVanished().catch((err) =>
        console.warn("[video-snatcher] preview release failed", err),
      );
    });
  }

  async #releaseVanished(): Promise<void> {
    for (const mediaId of [...this.#byMedia.keys()]) {
      if (!(await registry.findAnywhere(mediaId))) await this.release(mediaId);
    }
  }

  async request(media: MediaRecord): Promise<void> {
    const existing = this.#byMedia.get(media.id);
    if (existing) {
      if (existing.state === "failed") await this.#send(media.id, null);
      return; // pending/ready are in flight or already delivered
    }

    const previewId = `pv_${hashString(`${media.id}|${Date.now()}`)}`;

    const variant = [...media.variants].sort(
      (a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
    )[0];
    if (!variant) {
      await this.#send(media.id, null);
      return;
    }

    const { fetchHeaders, dnrHeaders } = splitHeaders(media.requestHeaders ?? {});
    // Replay captured headers (Referer/Cookie/…) like downloads do, so
    // hotlink-protected streams can be previewed too. Scoped to this media;
    // released with the preview.
    const { cleanup: releaseRules } = await installReplayRules(
      [media.masterUrl, variant.url],
      dnrHeaders,
    );
    this.#byMedia.set(media.id, { previewId, state: "pending", releaseRules });

    const request: PreviewRequest = {
      previewId,
      mediaId: media.id,
      mediaKind: media.kind === "dash" ? "dash" : "hls",
      masterUrl: media.masterUrl,
      variantUrl: variant.url,
      representationId: variant.representationId,
      headers: fetchHeaders,
    };
    try {
      await sendToOffscreen({ type: "engine:preview", payload: { request } });
    } catch (err) {
      // Engine host unavailable — fail the preview now instead of leaving
      // it "pending" forever (which would block every future retry).
      console.warn("[video-snatcher] preview request failed", err);
      this.#byMedia.delete(media.id);
      await releaseRules().catch(() => undefined);
      await this.#send(media.id, null);
    }
  }

  /** Release the cached clip for a media (popup closed / media gone). */
  async release(mediaId: string): Promise<void> {
    const entry = this.#byMedia.get(mediaId);
    if (!entry) return;
    this.#byMedia.delete(mediaId);
    await entry.releaseRules().catch(() => undefined);
    await sendToOffscreen({
      type: "engine:releasePreview",
      payload: { previewId: entry.previewId },
    }).catch(() => undefined);
    // The UI must drop the (now revoked) blob URL along with the request
    // marker so a later hover can request a fresh clip.
    await this.#send(mediaId, null);
  }

  async handleEngineMessage(message: OffscreenToSw): Promise<void> {
    if (message.type === "engine:previewResult") {
      const entry = this.#byMedia.get(message.payload.mediaId);
      if (entry && entry.previewId === message.payload.previewId) {
        entry.state = "ready";
        await this.#send(message.payload.mediaId, message.payload.blobUrl);
      } else {
        // Released while the engine was cutting — free the worker-side clip.
        await sendToOffscreen({
          type: "engine:releasePreview",
          payload: { previewId: message.payload.previewId },
        }).catch(() => undefined);
      }
    } else if (message.type === "engine:previewError") {
      const entry = this.#byMedia.get(message.payload.mediaId);
      if (entry && entry.previewId === message.payload.previewId) {
        entry.state = "failed";
        await this.#send(message.payload.mediaId, null);
      }
    }
  }

  async #send(mediaId: string, url: string | null): Promise<void> {
    try {
      await chrome.runtime.sendMessage({
        type: "sw:preview",
        payload: { mediaId, url },
      } satisfies SwToUi);
    } catch {
      /* popup closed */
    }
  }
}

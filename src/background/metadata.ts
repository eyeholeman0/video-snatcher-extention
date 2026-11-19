/**
 * Page metadata grabber: injects a small function into the tab to read the
 * <video>/<audio> element playing the detected URL (duration, intrinsic
 * size, poster) plus the page's og:image. Best-effort — MSE/blob players
 * won't match the network URL and simply yield nothing.
 */

export interface PageMediaMetadata {
  duration?: number;
  width?: number;
  height?: number;
  poster?: string;
  ogImage?: string;
}

export async function grabPageMetadata(
  tabId: number,
  mediaUrl: string,
): Promise<PageMediaMetadata | null> {
  // The sniff fires when the media response starts — the <video> element
  // may need a beat before duration/size are known. One retry.
  for (let attempt = 0; attempt < 2; attempt++) {
    const meta = await grabOnce(tabId, mediaUrl);
    if (meta && (meta.duration || meta.poster || meta.ogImage)) return meta;
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 750));
  }
  return null;
}

async function grabOnce(
  tabId: number,
  mediaUrl: string,
): Promise<PageMediaMetadata | null> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: findMediaMetadata,
      args: [mediaUrl],
    });
    for (const frame of results) {
      const meta = frame.result;
      if (meta) return meta;
    }
    return null;
  } catch {
    // Tab may be gone or on a restricted page — metadata is optional.
    return null;
  }
}

/** Runs in the page; must be fully self-contained. */
function findMediaMetadata(mediaUrl: string): {
  duration?: number;
  width?: number;
  height?: number;
  poster?: string;
  ogImage?: string;
} {
  const norm = (value: string | null | undefined): string => {
    if (!value) return "";
    try {
      return new URL(value, location.href).href;
    } catch {
      return value;
    }
  };
  const target = norm(mediaUrl);

  let poster: string | undefined;
  let duration: number | undefined;
  let width: number | undefined;
  let height: number | undefined;

  for (const node of Array.from(document.querySelectorAll("video, audio"))) {
    const el = node as HTMLMediaElement;
    const srcs = [norm(el.currentSrc), norm(el.getAttribute("src"))];
    if (!srcs.includes(target)) continue;
    if (Number.isFinite(el.duration) && el.duration > 0) duration = el.duration;
    const video = el as HTMLVideoElement;
    if (video.videoWidth) {
      width = video.videoWidth;
      height = video.videoHeight;
    }
    poster = norm(video.poster) || undefined;
    break;
  }

  const og = document.querySelector('meta[property="og:image"]')?.getAttribute("content");
  return {
    duration,
    width,
    height,
    poster,
    ogImage: norm(og) || undefined,
  };
}

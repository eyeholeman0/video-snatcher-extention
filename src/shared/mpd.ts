/**
 * Pure MPEG-DASH MPD parser (XML).
 *
 * No external XML library: XML is read with the small tolerant reader in
 * ./xml-lite.ts. No DOM, no chrome.*, no network.
 *
 * Scope notes (v1):
 * - Only the FIRST Period is parsed (later periods are ignored).
 * - Attribute inheritance: MPD → Period → AdaptationSet → Representation for
 *   mimeType, codecs, width, height, lang/language and bandwidth.
 * - SegmentTemplate / SegmentList / SegmentBase may sit on the AdaptationSet
 *   or the Representation; Representation wins (for SegmentTemplate the
 *   attributes are merged, with Representation attributes overriding).
 * - BaseURL elements at MPD/Period/AdaptationSet/Representation levels are
 *   resolved sequentially with `new URL`; when one level has several BaseURL
 *   siblings (CDN alternatives) the first one is used.
 * - ContentProtection with any scheme other than a declared "clear" scheme
 *   sets `hasDrm`; no decryption is attempted.
 */

import { childrenOf, getAttr, localName, parseXml, type XmlElement } from "./xml-lite.ts";

/** One concrete media segment reference. */
export interface DashSegmentRef {
  /** Absolute segment URL. */
  url: string;
  /** Inclusive byte range within the resource, converted to offset + length. */
  byteRange?: { length: number; offset: number };
}

/** How a representation's media is laid out on the origin. */
export type DashSegmentSource =
  /** One self-contained media file (SegmentBase / plain BaseURL). */
  | { kind: "single"; url: string; byteRange?: { length: number; offset: number } }
  /** Explicit segment list (SegmentList). */
  | { kind: "list"; init?: DashSegmentRef; segments: DashSegmentRef[] }
  /** Numbered/timed segment template (SegmentTemplate), VOD-expandable. */
  | {
      kind: "template";
      /**
       * Absolute media template containing $Number$ and/or $Time$ plus
       * optional $Bandwidth$ / $RepresentationID$ ($$ = literal `$`).
       */
      mediaTemplate: string;
      initTemplate?: string;
      timescale: number;
      startNumber: number;
      /**
       * Present when SegmentTimeline drives $Time$/$Number$; `repeat` counts
       * ADDITIONAL segments (-1 = unresolved repeat, expanded up to the
       * caller's maxSegments cap).
       */
      timeline?: { starts: number[]; durations: number[]; repeat: number[] };
      /** Per-segment duration in timescale units, when no timeline. */
      segmentDuration?: number;
      presentationTimeOffset?: number;
      /**
       * Period duration in seconds (from mediaPresentationDuration /
       * Period@duration), used to derive the segment count when there is no
       * timeline. Optional; expandSegments throws when it is missing and the
       * count cannot otherwise be determined.
       */
      periodDuration?: number;
    };

/** One selectable media representation (video, audio, or muxed). */
export interface DashRepresentation {
  id: string;
  kind: "video" | "audio" | "muxed";
  bandwidth?: number;
  width?: number;
  height?: number;
  codecs?: string;
  mimeType?: string;
  language?: string;
  source: DashSegmentSource;
  /** True when the representation (or its AdaptationSet) signals DRM. */
  hasDrm?: boolean;
}

/** A standalone (BaseURL-backed) subtitle/caption track. */
export interface DashSubtitleTrack {
  id: string;
  label: string;
  language?: string;
  /** Absolute URL of the subtitle resource. */
  url: string;
  format: "vtt" | "srt" | "ttml" | "unknown";
}

/** Parsed MPD document (first Period only). */
export interface DashMpd {
  /** True when MPD@type is "dynamic" (live). */
  isLive: boolean;
  /** Presentation duration in seconds (Period@duration / mediaPresentationDuration). */
  duration?: number;
  representations: DashRepresentation[];
  subtitles: DashSubtitleTrack[];
  /** True when any ContentProtection scheme (other than "clear") is present. */
  hasDrm?: boolean;
}

/**
 * Parse an MPD document into representations, subtitle tracks and metadata.
 *
 * Only the first Period is considered. Throws Error when the document is not
 * an MPD (root element is not `MPD`, or the XML has no root element).
 */
export function parseMpd(xml: string, baseUrl: string): DashMpd {
  const root = parseXml(xml);
  if (localName(root.name) !== "mpd") {
    throw new Error(`not an MPD document: root element is <${root.name}>`);
  }

  const isLive = (getAttr(root, "type") ?? "").toLowerCase() === "dynamic";
  const period = firstPeriod(root);
  const duration =
    parseIsoDuration(getAttr(period, "duration")) ??
    parseIsoDuration(getAttr(root, "mediaPresentationDuration"));

  // BaseURL chain: MPD level, then Period level.
  let base = applyBaseUrls(baseUrl, root);
  base = applyBaseUrls(base, period);

  const representations: DashRepresentation[] = [];
  const subtitles: DashSubtitleTrack[] = [];
  let hasDrm = false;

  for (const as of childrenOf(period, "adaptationset")) {
    const asBase = applyBaseUrls(base, as);
    const asMime = inheritedAttr(as, as, period, root, "mimeType");
    if (isSubtitleAdaptationSet(as, asMime)) {
      collectSubtitles(as, period, root, asBase, subtitles);
      continue;
    }
    for (const rep of childrenOf(as, "representation")) {
      const repBase = applyBaseUrls(asBase, rep);
      const mime = getAttr(rep, "mimeType") ?? asMime;
      const codecs = inheritedAttr(rep, as, period, root, "codecs");
      const drm = hasProtection(as) || hasProtection(rep);
      if (drm) hasDrm = true;
      representations.push({
        id: getAttr(rep, "id") ?? `rep_${representations.length}`,
        kind: classifyKind(mime, codecs),
        bandwidth: inheritedNum(rep, as, period, root, "bandwidth"),
        width: inheritedNum(rep, as, period, root, "width"),
        height: inheritedNum(rep, as, period, root, "height"),
        codecs,
        mimeType: mime,
        language: inheritedLang(rep, as, period, root),
        source: buildSegmentSource(rep, as, repBase, duration),
        hasDrm: drm,
      });
    }
  }

  return { isLive, duration, representations, subtitles, hasDrm };
}

/**
 * Expand a template/list source into concrete segment refs (VOD).
 *
 * - "single"   → one segment (no init).
 * - "list"     → returned as-is.
 * - "template" → substitutes $RepresentationID$, $Bandwidth$, $Number$,
 *   $Time$ and `$$` (literal `$`), honoring `startNumber` and an optional
 *   SegmentTimeline; without a timeline the segment count is
 *   ceil(periodDuration / (segmentDuration/timescale)).
 *
 * Throws Error("cannot expand live/undefined DASH segments") when the count
 * cannot be determined (no timeline and no duration information). Unresolved
 * timeline repeats (r=-1 without a bound) are expanded up to `maxSegments`
 * (default 20000).
 */
export function expandSegments(
  source: DashSegmentSource,
  rep: Pick<DashRepresentation, "id" | "bandwidth">,
  opts?: { maxSegments?: number },
): { init?: DashSegmentRef; segments: DashSegmentRef[] } {
  const max = Math.max(0, opts?.maxSegments ?? 20_000);
  if (source.kind === "single") {
    return { init: undefined, segments: [{ url: source.url, byteRange: source.byteRange }] };
  }
  if (source.kind === "list") {
    return { init: source.init, segments: source.segments };
  }
  return expandTemplate(source, rep, max);
}

// ── segment sources ────────────────────────────────────────────────────────

function buildSegmentSource(
  rep: XmlElement,
  as: XmlElement,
  repBase: string,
  periodDuration: number | undefined,
): DashSegmentSource {
  const template = templateSpecOf(rep, as);
  if (template) {
    const timeline = template.sEntries.length
      ? buildTimeline(template.sEntries, template.timescale, periodDuration)
      : undefined;
    return {
      kind: "template",
      mediaTemplate: resolveUrl(template.media, repBase),
      initTemplate:
        template.initialization !== undefined
          ? resolveUrl(template.initialization, repBase)
          : undefined,
      timescale: template.timescale,
      startNumber: template.startNumber,
      timeline,
      segmentDuration: template.segmentDuration,
      presentationTimeOffset: template.presentationTimeOffset,
      periodDuration,
    };
  }

  const list = childrenOf(rep, "segmentlist")[0] ?? childrenOf(as, "segmentlist")[0];
  if (list) return listSourceOf(list, repBase);

  return { kind: "single", url: repBase };
}

function listSourceOf(list: XmlElement, repBase: string): DashSegmentSource {
  let init: DashSegmentRef | undefined;
  const initEl = childrenOf(list, "initialization")[0];
  if (initEl) {
    const src = getAttr(initEl, "sourceURL");
    init = {
      url: src !== undefined ? resolveUrl(src, repBase) : repBase,
      byteRange: parseRange(getAttr(initEl, "range")),
    };
  }
  const segments: DashSegmentRef[] = [];
  for (const su of childrenOf(list, "segmenturl")) {
    const media = getAttr(su, "media");
    segments.push({
      url: media !== undefined ? resolveUrl(media, repBase) : repBase,
      byteRange: parseRange(getAttr(su, "mediaRange")),
    });
  }
  return { kind: "list", init, segments };
}

interface SegmentTimelineEntry {
  /** Explicit start time (timescale units); omitted → continues previous end. */
  t?: number;
  /** Segment duration (timescale units). */
  d: number;
  /** ADDITIONAL repeats; -1 = repeat until the next S@t or the period end. */
  r?: number;
}

interface TemplateSpec {
  media: string;
  initialization?: string;
  timescale: number;
  startNumber: number;
  segmentDuration?: number;
  presentationTimeOffset?: number;
  sEntries: SegmentTimelineEntry[];
}

/**
 * Read SegmentTemplate from the Representation (wins) and AdaptationSet.
 * Attributes are merged per-attribute; the SegmentTimeline of the
 * Representation wins wholesale when present.
 */
function templateSpecOf(rep: XmlElement, as: XmlElement): TemplateSpec | null {
  const repTpl = childrenOf(rep, "segmenttemplate")[0];
  const asTpl = childrenOf(as, "segmenttemplate")[0];
  if (!repTpl && !asTpl) return null;
  const attr = (name: string): string | undefined =>
    (repTpl ? getAttr(repTpl, name) : undefined) ?? (asTpl ? getAttr(asTpl, name) : undefined);

  const media = attr("media");
  if (media === undefined || media === "") return null;

  const timelineEl =
    (repTpl ? childrenOf(repTpl, "segmenttimeline")[0] : undefined) ??
    (asTpl ? childrenOf(asTpl, "segmenttimeline")[0] : undefined);
  const sEntries: SegmentTimelineEntry[] = [];
  if (timelineEl) {
    for (const s of childrenOf(timelineEl, "s")) {
      const d = attrNumber(s, "d");
      if (d === undefined) continue;
      sEntries.push({ t: attrNumber(s, "t"), d, r: attrNumber(s, "r") });
    }
  }

  return {
    media,
    initialization: attr("initialization"),
    timescale: num(attr("timescale")) ?? 1,
    startNumber: num(attr("startNumber")) ?? 1,
    segmentDuration: num(attr("duration")),
    presentationTimeOffset: num(attr("presentationTimeOffset")),
    sEntries,
  };
}

// ── SegmentTimeline / template expansion ───────────────────────────────────

/**
 * Expand SegmentTimeline `<S t=".." d=".." r="..">` entries into aligned
 * arrays. `repeat` holds ADDITIONAL segment counts; r=-1 is resolved against
 * the next S@t or the period end when possible and left at -1 otherwise
 * (expandSegments then caps at maxSegments).
 */
function buildTimeline(
  sEntries: SegmentTimelineEntry[],
  timescale: number,
  periodDurationSeconds: number | undefined,
): { starts: number[]; durations: number[]; repeat: number[] } {
  const starts: number[] = [];
  const durations: number[] = [];
  const repeat: number[] = [];
  let cursor = 0;
  for (let i = 0; i < sEntries.length; i++) {
    const s = sEntries[i];
    if (!s) continue;
    const start = s.t ?? cursor;
    let r = s.r ?? 0;
    if (r < 0) {
      const nextStart = sEntries[i + 1]?.t;
      const end =
        nextStart ??
        (periodDurationSeconds !== undefined ? periodDurationSeconds * timescale : undefined);
      if (end !== undefined) {
        const count = Math.max(1, Math.ceil((end - start) / s.d));
        r = count - 1;
      }
    }
    starts.push(start);
    durations.push(s.d);
    repeat.push(r);
    cursor = start + s.d * (r < 0 ? 1 : r + 1);
  }
  return { starts, durations, repeat };
}

function expandTemplate(
  source: Extract<DashSegmentSource, { kind: "template" }>,
  rep: Pick<DashRepresentation, "id" | "bandwidth">,
  max: number,
): { init?: DashSegmentRef; segments: DashSegmentRef[] } {
  const vars = { id: rep.id, bandwidth: rep.bandwidth };
  const init: DashSegmentRef | undefined = source.initTemplate
    ? {
        url: substitute(source.initTemplate, {
          ...vars,
          number: source.startNumber,
          time: 0,
        }),
      }
    : undefined;

  const segments: DashSegmentRef[] = [];
  const push = (number: number, time: number): void => {
    segments.push({ url: substitute(source.mediaTemplate, { ...vars, number, time }) });
  };

  if (source.timeline) {
    const { starts, durations, repeat } = source.timeline;
    let number = source.startNumber;
    outer: for (let e = 0; e < starts.length; e++) {
      const start = starts[e] ?? 0;
      const dur = durations[e] ?? 0;
      const extra = repeat[e] ?? 0;
      const count = extra < 0 ? Number.POSITIVE_INFINITY : extra + 1;
      for (let j = 0; j < count; j++) {
        if (segments.length >= max) break outer;
        push(number, start + j * dur);
        number++;
      }
    }
    return { init, segments };
  }

  const { segmentDuration, timescale, periodDuration } = source;
  if (segmentDuration === undefined || segmentDuration <= 0 || periodDuration === undefined) {
    throw new Error("cannot expand live/undefined DASH segments: no segment count information");
  }
  const count = Math.min(Math.ceil(periodDuration / (segmentDuration / timescale)), max);
  for (let i = 0; i < count; i++) {
    push(source.startNumber + i, i * segmentDuration);
  }
  return { init, segments };
}

interface SubstVars {
  id: string;
  bandwidth?: number;
  number: number;
  time: number;
}

/**
 * Substitute DASH template identifiers: $RepresentationID$, $Bandwidth$,
 * $Number$, $Time$ (with an optional zero-padded format like `$Number%05d$`)
 * and `$$` for a literal `$`. Unknown identifiers are left as-is.
 */
function substitute(template: string, vars: SubstVars): string {
  return template.replace(
    /\$\$|\$([A-Za-z]+)(%0?\d+d)?\$/g,
    (match: string, name?: string, fmt?: string) => {
      if (match === "$$") return "$";
      let value: string;
      switch (name) {
        case "Number":
          value = String(vars.number);
          break;
        case "Time":
          value = String(vars.time);
          break;
        case "Bandwidth":
          value = vars.bandwidth !== undefined ? String(vars.bandwidth) : "";
          break;
        case "RepresentationID":
          value = vars.id;
          break;
        default:
          return match;
      }
      if (fmt) {
        const width = parseInt(fmt.replace(/\D/g, ""), 10);
        if (Number.isFinite(width) && width > 0) value = value.padStart(width, "0");
      }
      return value;
    },
  );
}

// ── subtitles ──────────────────────────────────────────────────────────────

function isSubtitleAdaptationSet(as: XmlElement, mime: string | undefined): boolean {
  const m = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    m === "text/vtt" ||
    m === "text/srt" ||
    m === "application/ttml+xml" ||
    m === "application/x-subtitle-vtt"
  ) {
    return true;
  }
  if ((getAttr(as, "contentType") ?? "").toLowerCase() === "text") return true;
  for (const el of [...childrenOf(as, "role"), ...childrenOf(as, "accessibility")]) {
    const scheme = (getAttr(el, "schemeIdUri") ?? "").toLowerCase();
    const value = (getAttr(el, "value") ?? "").toLowerCase();
    const isRoleScheme = scheme.includes("dash:role") || scheme.includes("scte");
    const isSubtitleValue = value === "subtitle" || value === "captions" || value === "caption";
    if (isRoleScheme && isSubtitleValue) return true;
  }
  return false;
}

function collectSubtitles(
  as: XmlElement,
  period: XmlElement,
  root: XmlElement,
  asBase: string,
  out: DashSubtitleTrack[],
): void {
  const asLabel = getAttr(as, "label");
  for (const rep of childrenOf(as, "representation")) {
    // Only standalone, BaseURL-backed representations are collected (v1).
    const hasBaseUrl =
      childrenOf(rep, "baseurl").length > 0 || childrenOf(as, "baseurl").length > 0;
    if (!hasBaseUrl) continue;
    const repBase = applyBaseUrls(asBase, rep);
    const mime = inheritedAttr(rep, as, period, root, "mimeType");
    const lang = inheritedLang(rep, as, period, root);
    out.push({
      id: getAttr(rep, "id") ?? `sub_${out.length}`,
      label: getAttr(rep, "label") ?? asLabel ?? getAttr(rep, "id") ?? lang ?? "subtitle",
      language: lang,
      url: repBase,
      format: subtitleFormat(mime, repBase),
    });
  }
}

function subtitleFormat(mime: string | undefined, url: string): DashSubtitleTrack["format"] {
  const m = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (m === "text/vtt") return "vtt";
  if (m === "text/srt") return "srt";
  if (m === "application/ttml+xml") return "ttml";
  const path = url.split(/[?#]/)[0] ?? "";
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "vtt") return "vtt";
  if (ext === "srt") return "srt";
  if (ext === "ttml" || ext === "xml") return "ttml";
  return "unknown";
}

// ── small helpers ──────────────────────────────────────────────────────────

/** video/audio/muxed classification from mimeType and codecs. */
function classifyKind(
  mime: string | undefined,
  codecs: string | undefined,
): DashRepresentation["kind"] {
  const m = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (m.startsWith("audio/")) return "audio";
  const c = (codecs ?? "").toLowerCase();
  const hasAudioCodec = /(^|[,;\s])(mp4a|ac-3|ec-3|opus|vorbis|mp3|flac|alac)/.test(c);
  const hasVideoCodec = /(^|[,;\s])(avc|hev|hvc|vp8|vp0?9|av01|theora|dv[ah])/.test(c);
  if (hasVideoCodec && hasAudioCodec) return "muxed";
  if (hasAudioCodec) return "audio";
  return "video";
}

/**
 * True when a ContentProtection element signals anything other than a
 * declared "clear" scheme.
 */
function hasProtection(el: XmlElement): boolean {
  for (const cp of childrenOf(el, "contentprotection")) {
    const scheme = (getAttr(cp, "schemeIdUri") ?? "").toLowerCase();
    const value = (getAttr(cp, "value") ?? "").toLowerCase();
    if (value === "clear" || scheme.endsWith(":clear")) continue;
    return true;
  }
  return false;
}

/** Attribute inheritance: Representation → AdaptationSet → Period → MPD. */
function inheritedAttr(
  rep: XmlElement,
  as: XmlElement,
  period: XmlElement,
  root: XmlElement,
  name: string,
): string | undefined {
  return getAttr(rep, name) ?? getAttr(as, name) ?? getAttr(period, name) ?? getAttr(root, name);
}

function inheritedLang(
  rep: XmlElement,
  as: XmlElement,
  period: XmlElement,
  root: XmlElement,
): string | undefined {
  const lang =
    inheritedAttr(rep, as, period, root, "lang") ??
    inheritedAttr(rep, as, period, root, "language");
  return lang !== undefined && lang !== "" ? lang : undefined;
}

function attrNumber(el: XmlElement, name: string): number | undefined {
  return num(getAttr(el, name));
}

function inheritedNum(
  rep: XmlElement,
  as: XmlElement,
  period: XmlElement,
  root: XmlElement,
  name: string,
): number | undefined {
  return num(inheritedAttr(rep, as, period, root, name));
}

function num(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

/** Parse an inclusive byte range "first-last" into offset + length. */
function parseRange(spec: string | undefined): { length: number; offset: number } | undefined {
  if (spec === undefined) return undefined;
  const m = /^(\d+)-(\d+)$/.exec(spec.trim());
  if (!m) return undefined;
  const start = parseInt(m[1] ?? "", 10);
  const end = parseInt(m[2] ?? "", 10);
  if (end < start) return undefined;
  return { offset: start, length: end - start + 1 };
}

/**
 * Parse an ISO 8601 duration ("PT1H2M3.5S", "P0Y0M0DT0H3M0.00S") into
 * seconds. Years count as 365 days and months as 30 days (media durations
 * essentially always use the time part). Returns undefined for missing or
 * unparseable values.
 */
function parseIsoDuration(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const m =
    /^P(?!$)(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?!$)(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
      value.trim(),
    );
  if (!m) return undefined;
  const years = num(m[1]) ?? 0;
  const months = num(m[2]) ?? 0;
  const days = num(m[3]) ?? 0;
  const hours = num(m[4]) ?? 0;
  const minutes = num(m[5]) ?? 0;
  const seconds = num(m[6]) ?? 0;
  return (
    years * 31_536_000 +
    months * 2_592_000 +
    days * 86_400 +
    hours * 3600 +
    minutes * 60 +
    seconds
  );
}

/**
 * Apply the BaseURL children of `el` onto `base`. When several BaseURL
 * siblings exist (CDN alternatives) the first one is used. Both absolute and
 * relative BaseURL text are supported.
 */
function applyBaseUrls(base: string, el: XmlElement): string {
  const part = childrenOf(el, "baseurl")[0]?.text.trim();
  return part !== undefined && part !== "" ? resolveUrl(part, base) : base;
}

function resolveUrl(url: string, base: string): string {
  try {
    return new URL(url, base).toString();
  } catch {
    throw new Error(`cannot resolve URL "${url}" against "${base}"`);
  }
}

/** First Period of the MPD; falls back to the MPD element itself. */
function firstPeriod(root: XmlElement): XmlElement {
  return childrenOf(root, "period")[0] ?? root;
}

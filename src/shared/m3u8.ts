/**
 * Pure HLS (M3U8) playlist parser.
 *
 * Parses master and media playlists into plain data structures. No DOM, no
 * chrome.*, no network — callers fetch the text themselves and pass the
 * manifest URL as `baseUrl` for relative-URI resolution.
 *
 * Handles: BOM and CRLF, comments and unknown tags, EXT-X-STREAM-INF
 * attribute lists (quoted values containing commas), EXT-X-MEDIA renditions,
 * EXTINF float durations, EXT-X-BYTERANGE (with offset continuation),
 * EXT-X-KEY (recorded per segment; METHOD=NONE clears), EXT-X-MAP (init
 * segment), EXT-X-MEDIA-SEQUENCE, EXT-X-TARGETDURATION, and EXT-X-ENDLIST.
 */

/** One media segment of a media playlist. */
export interface HlsSegment {
  /** Absolute segment URL. */
  url: string;
  /** EXTINF duration in seconds. */
  duration: number;
  /** Byte range into the resource (EXT-X-BYTERANGE), inclusive-offset form. */
  byteRange?: { length: number; offset: number };
  /**
   * Encryption in effect for this segment (the last EXT-X-KEY seen; a
   * METHOD=NONE tag clears it). Absent means the segment is not encrypted —
   * keys change mid-playlist (ad insertion, rotation), so they are per
   * segment and not a property of the playlist.
   */
  key?: HlsKey;
}

/** Encryption key (EXT-X-KEY) applying to the segments that follow it. */
export interface HlsKey {
  method: "NONE" | "AES-128" | "SAMPLE-AES" | "OTHER";
  /** Absolute key URL, when the method needs one. */
  uri?: string;
  /** IV hex string exactly as written in the playlist (e.g. "0x9f2c…"). */
  iv?: string;
}

/** A media rendition declared with EXT-X-MEDIA (audio or subtitles). */
export interface HlsRendition {
  type: "AUDIO" | "SUBTITLES";
  groupId: string;
  name: string;
  language?: string;
  /** Absolute URL if the rendition has its own playlist. */
  url?: string;
  isDefault: boolean;
}

/** One variant stream of a master playlist (EXT-X-STREAM-INF + URI line). */
export interface HlsVariantInfo {
  /** Absolute URL of the variant's media playlist. */
  url: string;
  bandwidth?: number;
  averageBandwidth?: number;
  width?: number;
  height?: number;
  /** CODECS attribute verbatim (quoted values may contain commas). */
  codecs?: string;
  frameRate?: number;
  /** GROUP-ID of the paired EXT-X-MEDIA audio group, if any. */
  audioGroupId?: string;
  /** GROUP-ID of the paired EXT-X-MEDIA subtitle group, if any. */
  subtitleGroupId?: string;
}

/** A master playlist: variant streams plus audio/subtitle renditions. */
export interface HlsMasterPlaylist {
  kind: "master";
  variants: HlsVariantInfo[];
  renditions: HlsRendition[];
}

/** A media playlist: the segments of a single stream. */
export interface HlsMediaPlaylist {
  kind: "media";
  /** EXT-X-TARGETDURATION in seconds. */
  targetDuration?: number;
  /** EXT-X-MEDIA-SEQUENCE: sequence number of `segments[0]` (0 when absent). */
  mediaSequence: number;
  /** true when #EXT-X-ENDLIST is present (VOD). */
  endList: boolean;
  segments: HlsSegment[];
  /** fMP4 init segment (EXT-X-MAP); `duration` is always 0. */
  initSegment?: HlsSegment;
}

/** Result of {@link parseM3u8}: either a master or a media playlist. */
export type HlsPlaylist = HlsMasterPlaylist | HlsMediaPlaylist;

/**
 * Parse M3U8 text into a master or media playlist.
 *
 * Kind detection: the first of EXT-X-STREAM-INF / EXT-X-MEDIA / EXTINF decides
 * (master vs media). `baseUrl` resolves relative URIs to absolute ones.
 * Throws Error("not an M3U8 playlist: …") on empty or non-M3U8 input.
 */
export function parseM3u8(text: string, baseUrl: string): HlsPlaylist {
  const lines = splitLines(text);
  requireHeader(lines);

  const state = newParseState(baseUrl);
  for (const line of lines) {
    if (!line || line === "#EXTM3U") continue;
    if (line.startsWith("#")) {
      handleTag(line, state);
    } else {
      handleUriLine(line, state);
    }
  }
  return buildPlaylist(state);
}

// ── parsing state ──────────────────────────────────────────────────────────

interface ParseState {
  baseUrl: string;
  /** Kind decided by the first of STREAM-INF/MEDIA/EXTINF. */
  kind: "master" | "media" | null;
  pendingStreamInf: Map<string, string> | null;
  /** EXTINF duration of the segment whose URI line we are waiting for. */
  pendingExtInf: number | null;
  /** Raw EXT-X-BYTERANGE spec for the next URI line. */
  pendingByteRange: string | null;
  /** Last EXT-X-KEY with a method other than NONE. */
  playlistKey: HlsKey | undefined;
  initSegment: HlsSegment | undefined;
  /** End byte position of the previous byte-ranged segment (offset continuation). */
  lastByteEnd: number | undefined;
  targetDuration: number | undefined;
  mediaSequence: number;
  endList: boolean;
  variants: HlsVariantInfo[];
  renditions: HlsRendition[];
  segments: HlsSegment[];
}

function newParseState(baseUrl: string): ParseState {
  return {
    baseUrl,
    kind: null,
    pendingStreamInf: null,
    pendingExtInf: null,
    pendingByteRange: null,
    playlistKey: undefined,
    initSegment: undefined,
    lastByteEnd: undefined,
    targetDuration: undefined,
    mediaSequence: 0,
    endList: false,
    variants: [],
    renditions: [],
    segments: [],
  };
}

function buildPlaylist(state: ParseState): HlsPlaylist {
  if (state.kind === "master") {
    return { kind: "master", variants: state.variants, renditions: state.renditions };
  }
  if (state.kind === "media") {
    return {
      kind: "media",
      targetDuration: state.targetDuration,
      mediaSequence: state.mediaSequence,
      endList: state.endList,
      segments: state.segments,
      initSegment: state.initSegment,
    };
  }
  throw new Error(
    "not an M3U8 playlist: no EXT-X-STREAM-INF, EXT-X-MEDIA or EXTINF tags found",
  );
}

// ── line dispatch ──────────────────────────────────────────────────────────

function handleTag(line: string, state: ParseState): void {
  const tag = tagName(line);
  const rest = line.slice(tag.length + 1); // skip the ":" too ("" when absent)
  switch (tag) {
    case "#EXT-X-STREAM-INF":
      state.kind ??= "master";
      state.pendingStreamInf = parseAttrList(rest);
      break;
    case "#EXT-X-MEDIA": {
      state.kind ??= "master";
      const rendition = renditionFromAttrs(parseAttrList(rest), state.baseUrl);
      if (rendition) state.renditions.push(rendition);
      break;
    }
    case "#EXTINF":
      state.kind ??= "media";
      state.pendingExtInf = extinfDuration(rest);
      break;
    case "#EXT-X-TARGETDURATION": {
      const n = parseInt(rest.trim(), 10);
      if (Number.isFinite(n)) state.targetDuration = n;
      break;
    }
    case "#EXT-X-MEDIA-SEQUENCE": {
      const n = parseInt(rest.trim(), 10);
      if (Number.isFinite(n) && n >= 0) state.mediaSequence = n;
      break;
    }
    case "#EXT-X-ENDLIST":
      state.endList = true;
      break;
    case "#EXT-X-BYTERANGE":
      state.pendingByteRange = rest.trim();
      break;
    case "#EXT-X-MAP": {
      const init = mapFromAttrs(parseAttrList(rest), state.baseUrl);
      if (init) init.key = state.playlistKey;
      state.initSegment = init;
      break;
    }
    case "#EXT-X-KEY": {
      const key = keyFromAttrs(parseAttrList(rest), state.baseUrl);
      // RFC 8216 §4.3.2.4: METHOD=NONE removes any encryption applied so far.
      state.playlistKey = key && key.method !== "NONE" ? key : undefined;
      break;
    }
    default:
      // #EXTM3U, comments, #EXT-X-VERSION, unknown tags: ignore.
      break;
  }
}

function handleUriLine(uri: string, state: ParseState): void {
  if (state.pendingStreamInf) {
    state.variants.push(variantFromAttrs(state.pendingStreamInf, uri, state.baseUrl));
    state.pendingStreamInf = null;
    return;
  }
  if (state.pendingExtInf !== null) {
    const byteRange = state.pendingByteRange
      ? parseByteRange(state.pendingByteRange, state.lastByteEnd)
      : undefined;
    state.segments.push({
      url: resolveUri(uri, state.baseUrl),
      duration: state.pendingExtInf,
      byteRange,
      key: state.playlistKey,
    });
    if (byteRange) state.lastByteEnd = byteRange.offset + byteRange.length;
    state.pendingExtInf = null;
    state.pendingByteRange = null;
    return;
  }
  // A URI line without a preceding EXTINF/EXT-X-STREAM-INF: ignore.
}

// ── tag payloads ───────────────────────────────────────────────────────────

function extinfDuration(rest: string): number {
  const comma = rest.indexOf(",");
  const raw = (comma >= 0 ? rest.slice(0, comma) : rest).trim();
  const duration = parseFloat(raw);
  return Number.isFinite(duration) ? duration : 0;
}

function variantFromAttrs(
  attrs: Map<string, string>,
  uri: string,
  baseUrl: string,
): HlsVariantInfo {
  const resolution = attrs.get("RESOLUTION");
  let width: number | undefined;
  let height: number | undefined;
  if (resolution) {
    const m = /^(\d+)[xX](\d+)$/.exec(resolution.trim());
    if (m) {
      width = parseInt(m[1] ?? "", 10);
      height = parseInt(m[2] ?? "", 10);
    }
  }
  return {
    url: resolveUri(uri, baseUrl),
    bandwidth: attrInt(attrs, "BANDWIDTH"),
    averageBandwidth: attrInt(attrs, "AVERAGE-BANDWIDTH"),
    width,
    height,
    codecs: attrs.get("CODECS"),
    frameRate: attrFloat(attrs, "FRAME-RATE"),
    audioGroupId: attrs.get("AUDIO"),
    subtitleGroupId: attrs.get("SUBTITLES"),
  };
}

function renditionFromAttrs(attrs: Map<string, string>, baseUrl: string): HlsRendition | null {
  const typeRaw = (attrs.get("TYPE") ?? "").toUpperCase();
  if (typeRaw !== "AUDIO" && typeRaw !== "SUBTITLES") return null;
  const uri = attrs.get("URI");
  return {
    type: typeRaw,
    groupId: attrs.get("GROUP-ID") ?? "",
    name: attrs.get("NAME") ?? "",
    language: optionalAttr(attrs, "LANGUAGE"),
    url: uri !== undefined ? resolveUri(uri, baseUrl) : undefined,
    isDefault: (attrs.get("DEFAULT") ?? "NO").toUpperCase() === "YES",
  };
}

function mapFromAttrs(attrs: Map<string, string>, baseUrl: string): HlsSegment | undefined {
  const uri = attrs.get("URI");
  if (uri === undefined) return undefined;
  const rangeSpec = attrs.get("BYTERANGE");
  return {
    url: resolveUri(uri, baseUrl),
    duration: 0,
    byteRange: rangeSpec ? parseByteRange(rangeSpec, 0) : undefined,
  };
}

function keyFromAttrs(attrs: Map<string, string>, baseUrl: string): HlsKey | undefined {
  const methodRaw = (attrs.get("METHOD") ?? "").toUpperCase();
  if (!methodRaw) return undefined;
  const method: HlsKey["method"] =
    methodRaw === "NONE"
      ? "NONE"
      : methodRaw === "AES-128"
        ? "AES-128"
        : methodRaw === "SAMPLE-AES"
          ? "SAMPLE-AES"
          : "OTHER";
  const uri = attrs.get("URI");
  return {
    method,
    uri: uri !== undefined ? resolveUri(uri, baseUrl) : undefined,
    iv: attrs.get("IV"),
  };
}

/**
 * Parse an EXT-X-BYTERANGE spec "length[@offset]". When the offset is omitted
 * the range continues at the byte after the previous ranged segment
 * (`prevEnd`); that continuation is mandatory, so a missing predecessor is an
 * error.
 */
function parseByteRange(
  spec: string,
  prevEnd: number | undefined,
): { length: number; offset: number } {
  const at = spec.indexOf("@");
  const length = parseInt((at >= 0 ? spec.slice(0, at) : spec).trim(), 10);
  let offset: number;
  if (at >= 0) {
    offset = parseInt(spec.slice(at + 1).trim(), 10);
  } else if (prevEnd !== undefined) {
    offset = prevEnd;
  } else {
    throw new Error(`EXT-X-BYTERANGE without offset and no previous byte range: "${spec}"`);
  }
  if (!Number.isFinite(length) || !Number.isFinite(offset) || length < 0 || offset < 0) {
    throw new Error(`invalid EXT-X-BYTERANGE: "${spec}"`);
  }
  return { length, offset };
}

// ── small helpers ──────────────────────────────────────────────────────────

/** Strip BOM, split on any newline convention, trim each line. */
function splitLines(text: string): string[] {
  return stripBom(text)
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim());
}

const BOM = String.fromCharCode(0xfeff);

/** Strip a leading byte-order mark, if present. */
function stripBom(s: string): string {
  return s.startsWith(BOM) ? s.slice(BOM.length) : s;
}

/** Verify the #EXTM3U header, tolerating leading blank/comment lines. */
function requireHeader(lines: string[]): void {
  for (const line of lines) {
    if (!line) continue;
    if (line === "#EXTM3U") return;
    if (line.startsWith("#") && !line.startsWith("#EXT")) continue; // leading comment
    throw new Error(`not an M3U8 playlist: missing #EXTM3U header (got "${truncate(line)}")`);
  }
  throw new Error("not an M3U8 playlist: missing #EXTM3U header");
}

/** The tag of a "#EXT…[:…]" line, up to (not including) the first ":". */
function tagName(line: string): string {
  const colon = line.indexOf(":");
  return colon >= 0 ? line.slice(0, colon) : line;
}

function truncate(s: string): string {
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

/**
 * Parse an HLS attribute list: comma-separated `A=B` pairs where B is a
 * quoted string (may contain commas) or a bare token (hex/decimal/enum).
 * Keys are normalized to upper case. Ignores malformed pairs.
 */
function parseAttrList(input: string): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /[\s,]/.test(input.charAt(i))) i++;
    const keyStart = i;
    while (i < input.length && !/[=,]/.test(input.charAt(i))) i++;
    const key = input.slice(keyStart, i).trim();
    if (input.charAt(i) !== "=") {
      // Bare token without "=" — skip past it.
      if (key) continue;
      i++;
      continue;
    }
    i++; // "="
    let value: string;
    const q = input.charAt(i);
    if (q === '"') {
      const end = input.indexOf('"', i + 1);
      value = input.slice(i + 1, end < 0 ? input.length : end);
      i = end < 0 ? input.length : end + 1;
    } else {
      const valueStart = i;
      while (i < input.length && input.charAt(i) !== ",") i++;
      value = input.slice(valueStart, i).trim();
    }
    if (key) out.set(key.toUpperCase(), value);
  }
  return out;
}

function attrInt(attrs: Map<string, string>, name: string): number | undefined {
  const raw = attrs.get(name);
  if (raw === undefined) return undefined;
  const n = parseInt(raw.trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

function attrFloat(attrs: Map<string, string>, name: string): number | undefined {
  const raw = attrs.get(name);
  if (raw === undefined) return undefined;
  const n = parseFloat(raw.trim());
  return Number.isFinite(n) ? n : undefined;
}

function optionalAttr(attrs: Map<string, string>, name: string): string | undefined {
  const raw = attrs.get(name);
  return raw !== undefined && raw !== "" ? raw : undefined;
}

/** Resolve a possibly-relative URI against the playlist URL. */
function resolveUri(uri: string, baseUrl: string): string {
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    throw new Error(`cannot resolve URI "${truncate(uri)}" against "${truncate(baseUrl)}"`);
  }
}

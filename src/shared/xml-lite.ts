/**
 * Minimal, tolerant XML reader — just enough for MPEG-DASH MPD documents.
 *
 * Not a general-purpose XML parser: no namespaces processing, no validation,
 * no CDATA-in-attribute handling. It understands elements (including prefixed
 * and self-closing forms), attributes (double/single-quoted or bare), text,
 * CDATA sections, comments, processing instructions and DOCTYPE, and decodes
 * the five predefined entities plus numeric character references.
 *
 * Pure: no DOM, no chrome.*.
 */

/** One element node of a parsed document. */
export interface XmlElement {
  /** Qualified tag name as written, e.g. "MPD" or "mpd:Period". */
  name: string;
  /** Attributes keyed by qualified name as written; values are entity-decoded. */
  attrs: Record<string, string>;
  /** Child elements in document order (text is not included here). */
  children: XmlElement[];
  /** Direct text content (entity-decoded, not trimmed). */
  text: string;
}

const NAME_CHAR = /[:A-Za-z0-9_.\-]/;
const WS = /\s/;

/**
 * Parse an XML document and return its root element.
 *
 * Tolerates junk around the root (XML declaration, comments, whitespace) and
 * unclosed tags at EOF. Throws Error when the document contains no element.
 */
export function parseXml(text: string): XmlElement {
  const src = stripBom(text);
  const doc: XmlElement = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlElement[] = [doc];
  let i = 0;

  while (i < src.length) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      appendText(stack, src.slice(i));
      break;
    }
    if (lt > i) appendText(stack, src.slice(i, lt));

    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end < 0 ? src.length : end + 3;
    } else if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      appendText(stack, src.slice(lt + 9, end < 0 ? src.length : end));
      i = end < 0 ? src.length : end + 3;
    } else if (src.startsWith("<?", lt) || src.startsWith("<!", lt)) {
      const end = src.indexOf(">", lt);
      i = end < 0 ? src.length : end + 1;
    } else if (src.startsWith("</", lt)) {
      const end = src.indexOf(">", lt);
      if (end < 0) break;
      closeTag(stack, src.slice(lt + 2, end).trim());
      i = end + 1;
    } else {
      const parsed = parseOpenTag(src, lt);
      if (!parsed) {
        i = lt + 1; // stray "<" — treat as text noise and keep scanning
        continue;
      }
      const top = stack[stack.length - 1];
      if (top) top.children.push(parsed.element);
      if (!parsed.selfClosing) stack.push(parsed.element);
      i = parsed.end;
    }
  }

  const root = doc.children[0];
  if (!root) throw new Error("not an XML document: no root element found");
  return root;
}

/** Local part of a qualified name, lowercased ("mpd:MPD" → "mpd"). */
export function localName(name: string): string {
  const colon = name.lastIndexOf(":");
  return (colon >= 0 ? name.slice(colon + 1) : name).toLowerCase();
}

/**
 * Case-insensitive attribute lookup by local name, e.g. getAttr(el, "media")
 * matches attributes written as "media", "Media" or "mpd:media".
 */
export function getAttr(el: XmlElement, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(el.attrs)) {
    if (localName(key) === want) return value;
  }
  return undefined;
}

/** Child elements whose local name matches `name` (case-insensitive). */
export function childrenOf(el: XmlElement, name: string): XmlElement[] {
  const want = name.toLowerCase();
  return el.children.filter((c) => localName(c.name) === want);
}

// ── internals ──────────────────────────────────────────────────────────────

const BOM = String.fromCharCode(0xfeff);

/** Strip a leading byte-order mark, if present. */
function stripBom(s: string): string {
  return s.startsWith(BOM) ? s.slice(BOM.length) : s;
}

function appendText(stack: XmlElement[], raw: string): void {
  const top = stack[stack.length - 1];
  if (top && raw.length > 0) top.text += decodeEntities(raw);
}

function closeTag(stack: XmlElement[], name: string): void {
  for (let s = stack.length - 1; s > 0; s--) {
    const open = stack[s];
    if (open && open.name === name) {
      stack.length = s;
      return;
    }
  }
  // Closing tag without a matching opener: ignore (tolerant parse).
}

function parseOpenTag(
  src: string,
  start: number,
): { element: XmlElement; end: number; selfClosing: boolean } | null {
  let i = start + 1;
  const nameStart = i;
  while (i < src.length && NAME_CHAR.test(src.charAt(i))) i++;
  const name = src.slice(nameStart, i);
  if (!name) return null;

  const attrs: Record<string, string> = {};
  while (i < src.length) {
    while (i < src.length && WS.test(src.charAt(i))) i++;
    const c = src.charAt(i);
    if (c === ">") {
      return { element: { name, attrs, children: [], text: "" }, end: i + 1, selfClosing: false };
    }
    if (c === "/" && src.charAt(i + 1) === ">") {
      return { element: { name, attrs, children: [], text: "" }, end: i + 2, selfClosing: true };
    }

    const attrStart = i;
    while (i < src.length && !/[\s=/>]/.test(src.charAt(i))) i++;
    const attrName = src.slice(attrStart, i);
    if (!attrName) {
      i++;
      continue;
    }

    while (i < src.length && WS.test(src.charAt(i))) i++;
    let value = "";
    if (src.charAt(i) === "=") {
      i++;
      while (i < src.length && WS.test(src.charAt(i))) i++;
      const q = src.charAt(i);
      if (q === '"' || q === "'") {
        const endQ = src.indexOf(q, i + 1);
        value = src.slice(i + 1, endQ < 0 ? src.length : endQ);
        i = endQ < 0 ? src.length : endQ + 1;
      } else {
        const valueStart = i;
        while (i < src.length && !/[\s>]/.test(src.charAt(i))) i++;
        value = src.slice(valueStart, i);
      }
    }
    attrs[attrName] = decodeEntities(value);
  }
  return null; // EOF before ">"
}

/** Decode XML entities in a single pass (no double-decoding). */
function decodeEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const code =
        body.charAt(1) === "x" || body.charAt(1) === "X"
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    switch (body.toLowerCase()) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        return match;
    }
  });
}

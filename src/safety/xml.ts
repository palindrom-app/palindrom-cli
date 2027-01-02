export type XmlElement = { attrs: string; body: string; selfClosing: boolean };

/**
 * Yields every top-level `<tag …>` element in order, preserving nested elements of the same name inside `body`.
 * Moves forward only, so its time grows linearly with file size. `<tag/>` is one empty element: it never swallows the next one.
 */
export function* xmlElements(xml: string, tag: string): Generator<XmlElement> {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let position = 0;
  for (;;) {
    const start = xml.indexOf(open, position);
    if (start < 0) return;
    const nameEnd = start + open.length;
    // `<t` also starts `<table>`.
    if (!/[\s/>]/.test(xml[nameEnd] ?? "")) {
      position = nameEnd;
      continue;
    }
    const tagEnd = xml.indexOf(">", nameEnd);
    if (tagEnd < 0) throw new Error(`Damaged file: a <${tag}> tag never ends.`);
    if (xml[tagEnd - 1] === "/") {
      yield { attrs: xml.slice(nameEnd, tagEnd - 1), body: "", selfClosing: true };
      position = tagEnd + 1;
      continue;
    }
    // Track nesting depth in a single forward pass so nested `<tag>` elements don't truncate `body`.
    let depth = 1;
    let cursor = tagEnd + 1;
    let bodyEnd = -1;
    while (depth > 0) {
      const nextClose = xml.indexOf(close, cursor);
      if (nextClose < 0) throw new Error(`Damaged file: a <${tag}> element never ends.`);
      const nextOpen = xml.indexOf(open, cursor);
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const innerNameEnd = nextOpen + open.length;
        if (!/[\s/>]/.test(xml[innerNameEnd] ?? "")) {
          cursor = innerNameEnd;
          continue;
        }
        const innerTagEnd = xml.indexOf(">", innerNameEnd);
        if (innerTagEnd < 0) throw new Error(`Damaged file: a <${tag}> tag never ends.`);
        if (xml[innerTagEnd - 1] !== "/") depth += 1;
        cursor = innerTagEnd + 1;
      } else {
        depth -= 1;
        if (depth === 0) bodyEnd = nextClose;
        cursor = nextClose + close.length;
      }
    }
    yield { attrs: xml.slice(nameEnd, tagEnd), body: xml.slice(tagEnd + 1, bodyEnd), selfClosing: false };
    position = bodyEnd + close.length;
  }
}

/** Removes every top-level `<tag …>…</tag>` (or `<tag …/>`) element in a single linear pass. */
export function stripXmlElements(xml: string, tag: string): string {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let position = 0;
  let out = "";
  for (;;) {
    const start = xml.indexOf(open, position);
    if (start < 0) return position === 0 ? xml : out + xml.slice(position);
    const nameEnd = start + open.length;
    if (!/[\s/>]/.test(xml[nameEnd] ?? "")) {
      out += xml.slice(position, nameEnd);
      position = nameEnd;
      continue;
    }
    const tagEnd = xml.indexOf(">", nameEnd);
    if (tagEnd < 0) return position === 0 ? xml : out + xml.slice(position);
    out += xml.slice(position, start);
    if (xml[tagEnd - 1] === "/") {
      position = tagEnd + 1;
      continue;
    }
    let depth = 1;
    let cursor = tagEnd + 1;
    while (depth > 0) {
      const nextClose = xml.indexOf(close, cursor);
      if (nextClose < 0) return out;
      const nextOpen = xml.indexOf(open, cursor);
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const innerNameEnd = nextOpen + open.length;
        if (!/[\s/>]/.test(xml[innerNameEnd] ?? "")) {
          cursor = innerNameEnd;
          continue;
        }
        const innerTagEnd = xml.indexOf(">", innerNameEnd);
        if (innerTagEnd < 0) return out;
        if (xml[innerTagEnd - 1] !== "/") depth += 1;
        cursor = innerTagEnd + 1;
      } else {
        depth -= 1;
        cursor = nextClose + close.length;
      }
    }
    position = cursor;
  }
}

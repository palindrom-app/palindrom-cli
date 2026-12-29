export type XmlElement = { attrs: string; body: string; selfClosing: boolean };

/**
 * Yields every `<tag …>` element in order, without its nested elements of the same name. Moves forward only, so its time
 * grows with the size of the file, never with its square. `<tag/>` is one empty element: it never swallows the next one.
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
    const bodyEnd = xml.indexOf(close, tagEnd + 1);
    if (bodyEnd < 0) throw new Error(`Damaged file: a <${tag}> element never ends.`);
    yield { attrs: xml.slice(nameEnd, tagEnd), body: xml.slice(tagEnd + 1, bodyEnd), selfClosing: false };
    position = bodyEnd + close.length;
  }
}

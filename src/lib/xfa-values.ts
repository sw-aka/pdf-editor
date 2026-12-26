/**
 * Reads the values of an XFA form from its XML.
 *
 * XFA forms store values twice, as form fields and as XML. The preview takes
 * those that the fields lack from the XML, so we have to know which ones it
 * finds there. Same rules as pdf.js (`DatasetReader`), but more tolerant of
 * damaged XML. Reads every character once: the XML comes from the user's file
 * and can be large or hostile.
 */

type Element = {
  /** Whether its first child is a `<value>`: a list of choices. */
  isList: boolean;
  hasText: boolean;
  isEmpty: boolean;
};

export type XfaValue = "none" | "text" | "list";

const DATASETS = "xfa:datasets";

/**
 * Returns a function that tells what the XML has for a field title. `isWhole`
 * says that `xml` is the complete form, of which only one part holds values.
 */
export function readXfaValues(
  xml: string,
  isWhole: boolean
): (title: string) => XfaValue {
  /**
   * The first element of each name, in the order of the document, and all of
   * that name in the same parent. Nothing else is kept: files can have millions.
   */
  const found = new Map<string, { parent?: Element; twins: Element[] }>();
  /** Names of elements with text anywhere. */
  const filled = new Set<string>();
  const open: { name: string; element: Element }[] = [];
  const nothing = () => "none" as const;

  const addText = (text: string) => {
    if (open.length === 0 || !/\S/.test(text)) return;
    open[open.length - 1].element.isEmpty = false;
    // If an element is marked, so are all around it.
    for (let i = open.length - 1; i >= 0 && !open[i].element.hasText; i--) {
      open[i].element.hasText = true;
      filled.add(open[i].name);
    }
  };

  const addElement = (name: string): Element => {
    const parent = open.at(-1)?.element;
    if (parent?.isEmpty) {
      parent.isEmpty = false;
      parent.isList = name === "value";
    }
    const element = { isList: false, hasText: false, isEmpty: true };
    const known = found.get(name);
    if (!known) found.set(name, { parent, twins: [element] });
    else if (known.parent === parent) known.twins.push(element);
    return element;
  };

  let at = 0;
  /** Move behind the next `mark` and return what is in front of it. */
  const readUntil = (mark: string): string | null => {
    const end = xml.indexOf(mark, at);
    if (end < 0) return null;
    const part = xml.slice(at, end);
    at = end + mark.length;
    return part;
  };

  while (at < xml.length) {
    if (xml[at] !== "<") {
      const next = xml.indexOf("<", at);
      const end = next < 0 ? xml.length : next;
      addText(xml.slice(at, end));
      at = end;
    } else if (xml.startsWith("<!--", at)) {
      at += 4;
      if (readUntil("-->") === null) return nothing;
    } else if (xml.startsWith("<![CDATA[", at)) {
      at += 9;
      const text = readUntil("]]>");
      if (text === null) return nothing;
      addText(text);
    } else if (xml.startsWith("<?", at)) {
      if (readUntil("?>") === null) return nothing;
    } else if (xml.startsWith("<!", at)) {
      if (readUntil(">") === null) return nothing;
    } else if (xml.startsWith("</", at)) {
      if (readUntil(">") === null) return nothing;
      open.pop();
      if (open.length === 0 && found.size > 0) break;
    } else {
      const start = at + 1;
      let nameEnd = 0;
      // Attributes may contain ">".
      for (at = start; xml[at] !== ">"; at++) {
        if (at >= xml.length) return nothing;
        if (!nameEnd && /[\s/]/.test(xml[at])) nameEnd = at;
        if (xml[at] === '"' || xml[at] === "'") {
          at = xml.indexOf(xml[at], at + 1);
          if (at < 0) return nothing;
        }
      }
      const name = xml.slice(start, nameEnd || at);
      const isClosed = xml[at - 1] === "/";
      at++;
      if (open.length === 0 && isWhole && name !== DATASETS) continue;
      const element = addElement(name);
      if (!isClosed) open.push({ name, element });
      else if (open.length === 0) break;
    }
  }

  return (title) => {
    const steps = title.split(".");
    const [, name, number] = /^(.+)\[(\d+)\]$/.exec(steps[steps.length - 1]) ?? [
      "", steps[steps.length - 1], "0",
    ];
    // A path instead of a name: rare, so any element of that name will do.
    if (steps.length > 1) return filled.has(name) ? "text" : "none";
    const twins = found.get(name)?.twins;
    const element = twins?.[Number(number)] ?? twins?.[0];
    if (!element?.hasText) return "none";
    return element.isList ? "list" : "text";
  };
}

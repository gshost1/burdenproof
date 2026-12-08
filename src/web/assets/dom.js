// Safe DOM builder for the live board. Every string becomes a text node or a plain attribute value;
// there is no HTML parsing anywhere in the client. Board content comes from an untrusted repo and
// untrusted models, so tags and attributes are allowlisted and event-handler attributes are refused.

const TAGS = new Set([
  "article", "aside", "b", "button", "code", "div", "em", "footer", "h1", "h2", "h3", "h4", "header",
  "i", "li", "main", "nav", "ol", "p", "pre", "section", "small", "span", "strong", "time", "ul",
]);

const ATTRS = new Set(["class", "id", "title", "role", "datetime", "type", "tabindex"]);

/** @param {string} name */
function attrAllowed(name) {
  return ATTRS.has(name) || /^aria-[a-z]+$/.test(name) || /^data-[a-z][a-z0-9-]*$/.test(name);
}

/**
 * h(doc, tag, attrs?, ...children): builds an element. Children may be strings or numbers (text
 * nodes), nodes, arrays, or null/undefined/false (skipped).
 */
export function h(doc, tag, attrs, ...children) {
  if (!TAGS.has(tag)) throw new Error(`dom: tag not allowed: ${tag}`);
  const el = doc.createElement(tag);
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      if (!attrAllowed(name)) throw new Error(`dom: attribute not allowed: ${name}`);
      el.setAttribute(name, value === true ? "" : String(value));
    }
  }
  append(doc, el, children);
  return el;
}

function append(doc, el, children) {
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    if (Array.isArray(child)) append(doc, el, child);
    else if (typeof child === "string" || typeof child === "number") el.appendChild(doc.createTextNode(String(child)));
    else el.appendChild(child);
  }
}

/** Removes every child of `el`. */
export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** Sets a bar width from a number (clamped 0-100) through the CSSOM, which CSP allows. */
export function setPct(el, pct) {
  const n = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  el.style.width = `${n.toFixed(1)}%`;
}

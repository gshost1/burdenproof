/**
 * Tiny DOM stand-in for testing the renderer without a browser. It has no HTML parser at all:
 * `innerHTML`/`outerHTML` setters throw, so any accidental use in the renderer fails the tests.
 */
import type { MiniDocument, MiniElement, MiniNode } from "./assets/dom.js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export abstract class FakeNode implements MiniNode {
  children: FakeNode[] = [];
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  appendChild(child: MiniNode): MiniNode {
    this.children.push(child as FakeNode);
    return child;
  }
  removeChild(child: MiniNode): MiniNode {
    this.children = this.children.filter((c) => c !== child);
    return child;
  }
  abstract get textContent(): string;
  abstract serialize(): string;
}

export class FakeText extends FakeNode {
  constructor(readonly text: string) {
    super();
  }
  get textContent() {
    return this.text;
  }
  serialize() {
    return esc(this.text);
  }
}

export class FakeElement extends FakeNode implements MiniElement {
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, ((ev: unknown) => void)[]>();
  readonly style = { width: "" };
  constructor(readonly tag: string) {
    super();
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  set innerHTML(_: string) {
    throw new Error("innerHTML used");
  }
  set outerHTML(_: string) {
    throw new Error("outerHTML used");
  }
  get textContent(): string {
    return this.children.map((c) => c.textContent).join("");
  }
  serialize(): string {
    const attrs = [...this.attrs].map(([k, v]) => ` ${k}="${esc(v)}"`).join("");
    return `<${this.tag}${attrs}>${this.children.map((c) => c.serialize()).join("")}</${this.tag}>`;
  }
  /** Depth-first walk over this element and every descendant element. */
  *walk(): Generator<FakeElement> {
    yield this;
    for (const c of this.children) if (c instanceof FakeElement) yield* c.walk();
  }
}

export class FakeDocument implements MiniDocument {
  createElement(tag: string) {
    return new FakeElement(tag);
  }
  createTextNode(text: string) {
    return new FakeText(text);
  }
}

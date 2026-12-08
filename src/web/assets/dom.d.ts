/** Minimal structural DOM the renderer needs; satisfied by the browser and by the test fake. */
export interface MiniNode {
  readonly firstChild: MiniNode | null;
  appendChild(child: MiniNode): MiniNode;
  removeChild(child: MiniNode): MiniNode;
}
export interface MiniElement extends MiniNode {
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, fn: (ev: unknown) => void): void;
  readonly style: { width: string };
}
export interface MiniDocument {
  createElement(tag: string): MiniElement;
  createTextNode(text: string): MiniNode;
  getElementById?(id: string): MiniElement | null;
}
export type Child = string | number | MiniNode | null | undefined | false | Child[];

export function h(doc: MiniDocument, tag: string, attrs?: Record<string, string | number | boolean | null | undefined> | null, ...children: Child[]): MiniElement;
export function clear(el: MiniNode): void;
export function setPct(el: MiniElement, pct: number): void;

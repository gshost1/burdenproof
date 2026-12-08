import type { BoardState } from "../state.js";
import type { MiniDocument, MiniNode } from "./dom.js";

export interface RenderOptions {
  connection?: "live" | "polling" | "offline";
  onJump?: (recordId: string) => void;
}

export function shortId(id: string): string;
export function renderBoard(doc: MiniDocument, root: MiniNode, state: BoardState, opts?: RenderOptions): void;

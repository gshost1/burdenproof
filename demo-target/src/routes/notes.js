import { randomUUID } from "node:crypto";
import { HttpError, readJsonBody, sendJson } from "../lib/http.js";

/** In-memory notes, scoped per tenant. */
export function createNoteRoutes({ tenantFor, maxBodyBytes }) {
  const notesByTenant = new Map();

  function requireTenant(req) {
    const tenant = tenantFor(req);
    if (!tenant) throw new HttpError(401, "missing or unknown API token");
    return tenant;
  }

  function notesFor(tenant) {
    let notes = notesByTenant.get(tenant);
    if (!notes) notesByTenant.set(tenant, (notes = []));
    return notes;
  }

  async function listNotes(req, res) {
    const tenant = requireTenant(req);
    sendJson(res, 200, { notes: notesFor(tenant) });
  }

  async function createNote(req, res) {
    const tenant = requireTenant(req);
    const body = await readJsonBody(req, maxBodyBytes);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    const text = typeof body?.body === "string" ? body.body : "";
    if (!title || title.length > 200) throw new HttpError(400, "title must be 1-200 characters");
    if (text.length > 10_000) throw new HttpError(400, "body must be at most 10000 characters");
    const attachments = Array.isArray(body?.attachments) ? body.attachments.filter((a) => typeof a === "string").slice(0, 10) : [];
    const note = { id: randomUUID(), title, body: text, attachments, createdAt: new Date().toISOString() };
    notesFor(tenant).push(note);
    sendJson(res, 201, { note });
  }

  return { listNotes, createNote };
}

import { NextRequest, NextResponse } from "next/server";
import {
  listClients,
  addClient,
  listUsers,
  addTask,
  addNote,
  matchClient,
} from "@/lib/db";
import { PRIORITIES, Priority } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Secure "create task" endpoint for automations (e.g. a scheduled Claude task
 * that reads Gmail / call transcripts and pushes tasks in). Token-protected,
 * no login cookie. Auto-creates tasks (no review queue).
 *
 *   POST /api/ingest
 *   Authorization: Bearer <INGEST_TOKEN>
 *   { "tasks": [ { client, title, priority?, dueDate?, assignee?, source? } ] }
 *
 * `tasks` may be a single object instead of an array. `client` is matched by id,
 * then exact name, then email/domain; if nothing matches it's created by name.
 * `assignee` is a username or user id (optional). `source` (e.g. an email
 * subject or call title) is recorded as a note on the task for provenance.
 */
export async function POST(req: NextRequest) {
  const token = process.env.INGEST_TOKEN || process.env.INBOUND_TOKEN;
  const auth = req.headers.get("authorization");
  if (!token || auth !== `Bearer ${token}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const raw = (body as { tasks?: unknown }).tasks ?? body;
  const specs = Array.isArray(raw) ? raw : [raw];

  try {
    const clients = await listClients();
    const users = await listUsers();
    const created: { id: string; title: string; client: string }[] = [];
    const errors: string[] = [];

    for (const specUnknown of specs) {
      const spec = (specUnknown || {}) as Record<string, unknown>;
      const title = typeof spec.title === "string" ? spec.title.trim() : "";
      if (!title) {
        errors.push("Skipped a task with no title");
        continue;
      }

      // Resolve (or create) the client.
      const clientRef = typeof spec.client === "string" ? spec.client.trim() : "";
      let client =
        clients.find((c) => c.id === clientRef) ||
        clients.find((c) => c.name.toLowerCase() === clientRef.toLowerCase()) ||
        (clientRef.includes("@") ? await matchClient([clientRef]) : null);
      if (!client && clientRef) {
        client = await addClient(clientRef);
        clients.push(client);
      }
      if (!client) {
        errors.push(`No client for task "${title}" (provide "client")`);
        continue;
      }

      // Resolve an optional assignee by username or id.
      const assigneeRef = typeof spec.assignee === "string" ? spec.assignee.trim().toLowerCase() : "";
      const assignee = assigneeRef
        ? users.find((u) => u.id.toLowerCase() === assigneeRef || u.username.toLowerCase() === assigneeRef)
        : undefined;

      const priority: Priority = PRIORITIES.includes(spec.priority as Priority)
        ? (spec.priority as Priority)
        : "Medium";
      const dueDate = typeof spec.dueDate === "string" ? spec.dueDate : "";

      const task = await addTask({
        clientId: client.id,
        title,
        priority,
        dueDate,
        assigneeId: assignee?.id,
      });

      // Record where it came from, for a defensible trail.
      const source = typeof spec.source === "string" ? spec.source.trim() : "";
      if (source) {
        await addNote({
          taskId: task.id,
          authorId: "",
          authorName: "Automation",
          body: `Auto-created from: ${source}`,
        });
      }

      created.push({ id: task.id, title: task.title, client: client.name });
    }

    return NextResponse.json({ created, count: created.length, errors });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Something went wrong";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

import { MOCK_RESIDENTS } from "./mockData";
import { analyzePoseWindow, validatePoseFrames } from "./poseEvidence";
import { RECOMMENDED_ACTIONS } from "./classifySafety";
import type { CaregiverNote, SafetyEvent, SafeZone } from "./types";

type DemoSession = { id: string; residentId: string; source: SafetyEvent["source"]; status: string };
const severityRank = { stable: 0, watch: 1, assist: 2, urgent: 3 };
const json = (value: unknown, status = 200) => Response.json(value, { status });

/** A fresh, browser-owned demo. Never reads a database or calls a provider. */
export function createDemoApi() {
  const residents = structuredClone(MOCK_RESIDENTS).map(resident => ({ ...resident,
    monitoringConfig: { recordingEnabled: false, audioEnabled: false },
  }));
  const sessions = new Map<string, DemoSession>();
  const events = new Map<string, SafetyEvent>();
  const notes = new Map<string, CaregiverNote[]>();
  const episodes = new Map<string, string>();
  const recovery = new Map<string, number>();
  const requests = new Map<string, string | null>();

  function detect(body: Record<string, unknown>): SafetyEvent | null {
    const session = sessions.get(String(body.sessionId));
    if (!session || session.status !== "active" || session.residentId !== body.residentId || session.source !== body.source) {
      throw new Error("Start this feed before recording a demo observation.");
    }
    const resident = residents.find(item => item.id === session.residentId)!;
    const requestId = `${session.id}:${String(body.sourceEventId)}`;
    if (requests.has(requestId)) return events.get(requests.get(requestId) ?? "") ?? null;
    const time = Number(body.videoTime);
    const observation = analyzePoseWindow(validatePoseFrames(body.poseFrames, time),
      typeof body.aspect === "number" ? body.aspect : 16 / 9, body.safeZone as SafeZone | undefined);
    const prefix = `${session.id}:`;
    if (observation.available && observation.severity === "stable") {
      const started = recovery.get(session.id);
      if (started === undefined || time < started) recovery.set(session.id, time);
      else if (time - started >= 2) {
        for (const key of episodes.keys()) if (key.startsWith(prefix)) episodes.delete(key);
      }
    } else recovery.delete(session.id);
    if (!observation.available || observation.severity === "stable") return null;
    const category = ["possible_fall", "fall_risk", "unsafe_posture"].includes(observation.eventType) ? "fall" : observation.eventType;
    const key = `${prefix}${category}`;
    const prior = events.get(episodes.get(key) ?? "");
    // Acknowledging or closing an incident never gets undone by the next frame.
    if (prior && ["resolved", "dismissed"].includes(prior.status ?? "")) return null;
    const now = new Date().toISOString();
    const id = prior?._id ?? crypto.randomUUID();
    const promote = !prior || severityRank[observation.severity] > severityRank[prior.severity];
    const event: SafetyEvent = prior ? { ...prior } : {
      _id: id, residentId: resident.id, residentName: resident.name, room: resident.room,
      severity: observation.severity, eventType: observation.eventType, confidence: 0,
      reason: observation.reason, recommendedAction: RECOMMENDED_ACTIONS[observation.eventType] ?? "Review the observation.",
      signals: observation.signals, source: session.source, sessionId: session.id,
      detectionMethod: "mediapipe_pose_v1", status: "open", acknowledged: false,
      acknowledgedBy: null, acknowledgedAt: null, createdAt: now,
      stateHistory: [{ status: "open", at: now, by: "Demo visitor" }],
      workflow: {
        video: { status: "not_requested", updatedAt: now },
        voice: { status: "not_requested", updatedAt: now },
        messaging: { status: "not_requested", recipientIds: [], updatedAt: now },
        dashboard: { status: "visible", updatedAt: now },
      },
    };
    if (promote) Object.assign(event, { severity: observation.severity, eventType: observation.eventType,
      reason: observation.reason, signals: observation.signals,
      recommendedAction: RECOMMENDED_ACTIONS[observation.eventType] ?? "Review the observation." });
    if (event.severity === "urgent" && !event.firstUrgentAt) event.firstUrgentAt = now;
    events.set(id, event);
    episodes.set(key, id);
    requests.set(requestId, id);
    // Bound the lifetime of a long-running public tab.
    while (requests.size > 500) requests.delete(requests.keys().next().value!);
    while (events.size > 100) {
      const oldest = events.keys().next().value!;
      events.delete(oldest); notes.delete(oldest);
      for (const [episode, eventId] of episodes) if (eventId === oldest) episodes.delete(episode);
    }
    return event;
  }

  return async function demoApi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = input instanceof Request ? new Request(input, init)
      : new Request(new URL(String(input), "https://demo.invalid"), init);
    if (request.signal.aborted) throw new DOMException("Request aborted", "AbortError");
    const { pathname: path, searchParams } = new URL(request.url);
    const method = request.method;
    try {
      const body: Record<string, unknown> = method === "GET" || method === "HEAD" ? {} : await request.json().catch(() => ({}));
      if (path === "/api/residents" && method === "GET") return json({ residents, demoMode: true, mongoConnected: false });
      if (path === "/api/auth/me" && method === "GET") return json({ id: "demo", name: "Demo visitor", role: "viewer", patientIds: residents.map(r => r.id) });
      if (path === "/api/notifications" && method === "GET") return json({ notifications: [] });
      if (path === "/api/video-clips/presign-upload" && method === "GET") return json({ s3Configured: false });
      if (path === "/api/audio/analyze" && method === "GET") return json({ elevenLabsConfigured: false });
      if (path === "/api/monitoring-sessions" && method === "POST") {
        if (!residents.some(r => r.id === body.residentId) || !["live_camera", "multi_feed_demo"].includes(String(body.source)) || body.consent !== true) return json({ error: "Invalid demo session" }, 400);
        const session: DemoSession = { id: String(body.id ?? crypto.randomUUID()), residentId: String(body.residentId), source: body.source as DemoSession["source"], status: "active" };
        sessions.set(session.id, session);
        if (sessions.size > 100) sessions.delete(sessions.keys().next().value!);
        return json(session, 201);
      }
      if (path.startsWith("/api/monitoring-sessions/") && method === "PATCH") {
        const session = sessions.get(path.split("/").at(-1)!);
        if (!session) return json({ error: "Demo session ended" }, 404);
        if (!["active", "paused", "ended", "interrupted"].includes(String(body.status))) return json({ error: "Invalid session status" }, 400);
        session.status = String(body.status);
        return json(session);
      }
      if (path === "/api/observations" && method === "POST") return json({ event: detect(body) });
      if (path === "/api/events" && method === "GET") {
        const ids = searchParams.has("ids") ? searchParams.get("ids")!.split(",") : null;
        const residentId = searchParams.get("residentId");
        const matches = [...events.values()].reverse().filter(event => (!ids || ids.includes(event._id!)) && (!residentId || event.residentId === residentId));
        return json({ events: matches.slice(0, Math.min(Number(searchParams.get("limit")) || 100, 100)) });
      }
      const match = path.match(/^\/api\/events\/([^/]+)\/(acknowledge|resolve|dismiss|notes)$/);
      if (match) {
        const [, id, action] = match;
        const event = events.get(id);
        if (!event) return json({ error: "Demo incident not found" }, 404);
        if (action === "notes") {
          if (method === "GET") return json({ notes: notes.get(id) ?? [] });
          if (method === "POST" && typeof body.note === "string" && body.note.trim()) {
            const note: CaregiverNote = { _id: crypto.randomUUID(), eventId: id, residentId: event.residentId,
              note: body.note.trim().slice(0, 2000), createdBy: "Demo visitor", createdAt: new Date().toISOString() };
            notes.set(id, [...(notes.get(id) ?? []), note].slice(-50));
            return json(note, 201);
          }
          return json({ error: "Enter a note" }, 400);
        }
        if (method !== "PATCH") return json({ error: "Method not allowed" }, 405);
        if (["resolved", "dismissed"].includes(event.status ?? "")) return json({ error: "This incident is already closed" }, 409);
        if (action !== "acknowledge" && (typeof body.reason !== "string" || !body.reason.trim())) return json({ error: "Enter a reason" }, 400);
        const now = new Date().toISOString();
        event.status = action === "acknowledge" ? "acknowledged" : action === "resolve" ? "resolved" : "dismissed";
        if (action === "acknowledge") Object.assign(event, { acknowledged: true, acknowledgedAt: now, acknowledgedBy: "Demo visitor" });
        else event.resolvedAt = now;
        event.stateHistory?.push({ status: event.status, at: now, by: "Demo visitor", reason: typeof body.reason === "string" ? body.reason.slice(0, 2000) : undefined });
        return json(event);
      }
      // Do not fall through to authenticated APIs or paid integrations.
      return json({ error: "This feature is not available in the public demo." }, 403);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Demo request failed" }, 400);
    }
  };
}

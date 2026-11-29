import { test } from "node:test";
import assert from "node:assert/strict";
import { createDemoApi } from "../src/lib/demoApi";
import { apiFetch } from "../src/lib/apiClient";
import { pose } from "./fixtures/poseFrames";
import { GET as protectedResidents } from "../src/app/api/residents/route";

const post = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const frames = (kind: "upright" | "neck", start = 0) => Array.from({ length: 21 }, (_, i) => ({ time: start + i * .2, landmarks: pose(kind) }));

test("public demo opens without credentials while real resident APIs still require a session", async () => {
  const demo = createDemoApi();
  const response = await demo("/api/residents");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.residents.length, 4);
  assert.equal(body.demoMode, true);
  assert.equal(body.residents[0].monitoringConfig.recordingEnabled, false);
  const residentRoute = protectedResidents as (request: Request) => Promise<Response>;
  assert.equal((await residentRoute(new Request("https://senserra.vercel.app/api/residents"))).status, 401);
  assert.equal((await demo("/api/staff", post({}))).status, 403);
  assert.equal((await demo("/api/sms/test", post({}))).status, 403);
  assert.equal((await demo("/api/video-clips/presign-upload", post({}))).status, 403);
  assert.equal((await (await demo("/api/audio/analyze")).json()).elevenLabsConfigured, false);
});

test("demo observations, responses and reports work across requests and stay isolated to one visitor", async () => {
  const demo = createDemoApi(), otherVisitor = createDemoApi();
  const session = { id: "demo-session", residentId: "resident_001", source: "multi_feed_demo", consent: true };
  assert.equal((await demo("/api/monitoring-sessions", post(session))).status, 201);
  const observation = { ...session, sessionId: session.id, sourceEventId: "first", videoTime: 4, poseFrames: frames("neck") };
  const event = (await (await demo("/api/observations", post(observation))).json()).event;
  assert.equal(event.severity, "urgent");
  assert.equal(event.eventType, "possible_choking");
  assert.equal(event.workflow.messaging.status, "not_requested");
  assert.equal(event.workflow.video.status, "not_requested");
  const duplicate = (await (await demo("/api/observations", post(observation))).json()).event;
  assert.equal(duplicate._id, event._id);
  assert.equal((await (await otherVisitor("/api/events")).json()).events.length, 0);
  assert.equal((await (await demo(`/api/events?ids=${event._id}`)).json()).events.length, 1);
  const acknowledged = await (await demo(`/api/events/${event._id}/acknowledge`, post({}, "PATCH"))).json();
  assert.equal(acknowledged.acknowledged, true);
  assert.equal((await demo(`/api/events/${event._id}/notes`, post({ note: "Reviewed in the demo" }))).status, 201);
  assert.equal((await (await demo(`/api/events/${event._id}/notes`)).json()).notes.length, 1);
  assert.equal((await demo(`/api/events/${event._id}/resolve`, post({}, "PATCH"))).status, 400);
  const resolved = await (await demo(`/api/events/${event._id}/resolve`, post({ reason: "Demo review complete" }, "PATCH"))).json();
  assert.equal(resolved.status, "resolved");
  assert.equal((await (await demo("/api/observations", post({ ...observation, sourceEventId: "later" }))).json()).event, null);
  assert.equal((await (await demo("/api/events")).json()).events[0].status, "resolved");
  await demo(`/api/monitoring-sessions/${session.id}`, post({ status: "ended" }, "PATCH"));
  assert.equal((await demo("/api/observations", post({ ...observation, sourceEventId: "ended" }))).status, 400);
});

test("the public demo rejects timer-only observations and does not invent stable incidents", async () => {
  const demo = createDemoApi();
  const session = { id: "camera", residentId: "resident_001", source: "live_camera", consent: true };
  await demo("/api/monitoring-sessions", post(session));
  const body = { ...session, sessionId: session.id, sourceEventId: "stable", videoTime: 4 };
  assert.equal((await demo("/api/observations", post(body))).status, 400);
  assert.equal((await (await demo("/api/observations", post({ ...body, poseFrames: frames("upright") }))).json()).event, null);
  assert.equal((await (await demo("/api/events")).json()).events.length, 0);
});

test("demo client handles local API calls without network and preserves asset fetching", async t => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { pathname: "/app", origin: "https://senserra.vercel.app" } } });
  const remote: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => { remote.push(String(input)); return new Response("asset"); });
  try {
    assert.equal((await apiFetch("/api/residents")).status, 200);
    assert.equal((await apiFetch("/api/staff")).status, 403);
    assert.equal((await apiFetch("/api/assistant", post({ message: "hello" }))).status, 403);
    assert.deepEqual(remote, []);
    await apiFetch("/mediapipe/pose_landmarker_full.task");
    assert.deepEqual(remote, ["/mediapipe/pose_landmarker_full.task"]);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { canGeneratePlaudNotes, deferPlaudEmptyRetry, nextPlaudEmptyRetry, hasImmediatelyRecoverablePlaudItems, hasRecoverablePlaudItems, plaudAccessForRequest, plaudCompletionFileId, plaudItemPresentation, plaudConnectionSummary, mergePlaudSnapshot, plaudQueueSummary, plaudReadFailureSnapshot, plaudReadRetryDelay, plaudSafeError, plaudSnapshotForScope, plaudSyncFeedback } from "../src/plaud-status.ts";
import { restorePlaudOnStartup } from "../src/plaud-startup.ts";
import { planPlaudSyncContinuation } from "../src/plaud-sync-intent.ts";

const item = (patch = {}) => ({ fileId: "synthetic", fileName: "合成录音", duration: 60, createdAt: 1,
  editedAt: 1, hasTranscript: false, hasSummary: false, processing: false,
  queueStage: "", transcriptPath: "", error: "", ...patch });

const safePreflight = (patch = {}) => ({ ok: false, preflight: true, submissionStarted: false,
  retryable: true, recoveryScope: "synthetic-scope", errorCode: "PLAUD_NETWORK_TIMEOUT", errorStage: "list", ...patch });

test("manual sync continuation requires an explicit never-submitted, scoped transient preflight failure", () => {
  assert.ok(planPlaudSyncContinuation(safePreflight(), 1, null, 1000));
  assert.ok(planPlaudSyncContinuation(safePreflight({ errorCode: "PLAUD_READ_TRANSIENT" }), 1, null, 1000),
    "Vendor discovery failure may continue when the backend verifies zero submissions");
  assert.equal(planPlaudSyncContinuation(safePreflight({ errorCode: "PLAUD_READ_TRANSIENT", submissionStarted: undefined }), 1, null, 1000), null);
  for (const patch of [
    { submissionStarted: undefined }, { submissionStarted: true }, { preflight: false }, { retryable: false },
    { recoveryScope: "" }, { recoveryScope: true }, { superseded: true }, { snapshot: { superseded: true } },
    { errorCode: "PLAUD_AUTH_REQUIRED" }, { errorCode: "PLAUD_ACCESS_DENIED" }, { errorCode: "PLAUD_READ_FAILED" },
    { errorCode: "PLAUD_GENERATION_UNCONFIRMED" }, { errorCode: "UNKNOWN" }
  ]) assert.equal(planPlaudSyncContinuation(safePreflight(patch), 1, null, 1000), null);
});

test("manual sync continuation backs off for one absolute expiry without losing short-outage intent", () => {
  const first = planPlaudSyncContinuation(safePreflight(), 1, null, 1000);
  const second = planPlaudSyncContinuation(safePreflight(), 1, first, 3000);
  const third = planPlaudSyncContinuation(safePreflight(), 1, second, 8000);
  assert.deepEqual([first.retryAt, second.retryAt, third.retryAt], [3000, 8000, 23000]);
  assert.equal(second.expiresAt, first.expiresAt);
  assert.equal(third.expiresAt, first.expiresAt);
  const fourth = planPlaudSyncContinuation(safePreflight(), 1, third, 23000);
  assert.equal(fourth.retryAt, 53000);
  let previous = fourth;
  let attempts = 4;
  for (;;) {
    const next = planPlaudSyncContinuation(safePreflight(), 1, previous, previous.retryAt);
    if (!next) break;
    assert.equal(next.expiresAt, first.expiresAt);
    assert.ok(next.retryAt < first.expiresAt);
    previous = next;
    assert.ok(++attempts < 20, "Bounded time and capped retries prevent an unlimited generating intent");
  }
  assert.equal(planPlaudSyncContinuation(safePreflight(), 1, first, first.expiresAt), null);
  assert.equal(planPlaudSyncContinuation(safePreflight(), 2, first, 3000), null);
  assert.equal(planPlaudSyncContinuation(safePreflight({ recoveryScope: "changed-account" }), 1, first, 3000), null);
  assert.equal(planPlaudSyncContinuation(safePreflight(), 1, null, 1000, 2500), null,
    "Time spent on the initial preflight belongs to the same user intent budget");
});

test("rate limits respect both retry-at and retry-after without an immediate refresh storm", () => {
  const result = safePreflight({ errorCode: "PLAUD_RATE_LIMITED", retryAt: 91000, retryAfterMs: 60000 });
  assert.equal(planPlaudSyncContinuation(result, 1, null, 1000).retryAt, 91000);
  assert.equal(plaudReadRetryDelay({ ok: false, retryable: true, remoteStatus: "rate_limited", retryAt: 91000, retryAfterMs: 60000 }, 0, 1000), 90000);
  assert.equal(plaudReadRetryDelay({ ok: false, retryable: true, remoteStatus: "rate_limited", retryAt: 301000, retryAfterMs: 300000 }, 0, 31000), 270000,
    "An owner release does not restart a server cooldown that already has an absolute deadline");
  assert.equal(planPlaudSyncContinuation(safePreflight({ retryAt: 1000000 }), 1, null, 1000), null);
});

test("background recovery cannot announce full completion with pending local work", () => {
  const feedback = plaudSyncFeedback({ ok: true, status: "complete", resumePendingCount: 2 });
  assert.equal(feedback.tone, "waiting");
  assert.match(feedback.text, /2 份待继续处理/);
  assert.doesNotMatch(feedback.text, /同步完成|已同步到最新/);
});

test("confirmed generation, uncertain submission and unsubmitted recordings have distinct states", () => {
  assert.equal(plaudItemPresentation(item({ queueStage: "generating", processing: true, error: "timeout" })).label, "等待远端生成");
  assert.equal(plaudItemPresentation(item({ queueStage: "generation_unknown", syncOutcome: "waiting" })).label, "等待提交确认");
  const uploaded = item({ queueStage: "uploaded", syncOutcome: "retryable", retryable: true, resumeEligible: false, error: "timeout" });
  assert.equal(plaudItemPresentation(uploaded).label, "等待连接恢复");
  assert.equal(hasRecoverablePlaudItems({ items: [uploaded] }), false);
  assert.match(plaudItemPresentation(uploaded).detail, /再次同步/);
});

test("a local transcript or final workflow result wins over obsolete errors", () => {
  for (const patch of [{ transcriptPath: "/synthetic/transcript.md" }, { queueStage: "managed" }, { queueStage: "notes_non_project" }, { queueStage: "discussion_complete" }]) {
    const value = item({ ...patch, error: "old failure", syncOutcome: "failed", resumeEligible: true });
    assert.equal(plaudItemPresentation(value).detail, "");
    assert.equal(hasRecoverablePlaudItems({ items: [value] }), false);
  }
});

test("completed discussions never offer regeneration or background transcript recovery", () => {
  const completed = item({ queueStage: "discussion_complete", hasTranscript: true, resumeEligible: true });
  assert.equal(canGeneratePlaudNotes(completed), false);
  assert.deepEqual(plaudItemPresentation(completed), { label: "纪要已生成", tone: "complete", detail: "" });
  assert.equal(hasRecoverablePlaudItems({ items: [completed] }), false);
  assert.equal(hasImmediatelyRecoverablePlaudItems({ ok: true, items: [completed] }), false);
  const missing = { ...completed, errorCode: "PLAUD_TRANSCRIPT_ARTIFACT_MISSING" };
  assert.equal(canGeneratePlaudNotes(missing), false);
  assert.match(plaudItemPresentation(missing).label, /纪要已生成/);
});

test("remote transcript readiness wins over a stale processing flag without promising unqueued downloads", () => {
  for (const queueStage of ["", "uploaded", "generating", "generation_unknown"]) {
    const value = item({ queueStage, hasTranscript: true, processing: true, syncOutcome: "waiting", resumeEligible: false });
    const status = plaudItemPresentation(value);
    assert.equal(status.label, "文字稿已就绪");
    assert.equal(status.tone, "neutral");
    assert.equal(status.detail, "");
    assert.equal(canGeneratePlaudNotes(value), true);
    assert.equal(hasRecoverablePlaudItems({ items: [value] }), false);
    assert.equal(hasImmediatelyRecoverablePlaudItems({ ok: true, items: [value] }), false);
  }
});

test("remote summary alone does not claim the full transcript is ready", () => {
  const value = item({ hasSummary: true, processing: true, resumeEligible: false });
  const status = plaudItemPresentation(value);
  assert.equal(status.label, "远端已有内容，待同步");
  assert.equal(status.detail, "");
  assert.equal(hasImmediatelyRecoverablePlaudItems({ ok: true, items: [value] }), false);
});

test("unqueued remote generation does not promise an automatic local download", () => {
  const value = item({ processing: true, resumeEligible: false });
  assert.equal(plaudItemPresentation(value).label, "等待远端生成");
  assert.match(plaudItemPresentation(value).detail, /稍后刷新/);
  assert.doesNotMatch(plaudItemPresentation(value).detail, /继续检查|自动下载/);
  assert.equal(hasRecoverablePlaudItems({ items: [value] }), false);
  const queued = { ...value, queueStage: "generating", resumeEligible: true };
  assert.match(plaudItemPresentation(queued).detail, /继续检查并自动下载/);
});

test("fresh remote transcripts immediately resume only explicitly eligible existing local work", () => {
  const value = item({ queueStage: "generating", hasTranscript: true, processing: true, syncOutcome: "waiting", resumeEligible: true });
  const snapshot = { ok: true, remoteStatus: "connected", items: [value] };
  assert.equal(plaudItemPresentation(value).label, "待自动补下载");
  assert.doesNotMatch(plaudItemPresentation(value).detail, /仍在处理|等待远端/);
  assert.equal(hasImmediatelyRecoverablePlaudItems(snapshot), true);
  for (const patch of [{ ok: false }, { stale: true }, { remoteStatus: "auth_required" },
    { remoteStatus: "access_denied" }, { remoteStatus: "network_error" }, { remoteStatus: "rate_limited" }]) {
    assert.equal(hasImmediatelyRecoverablePlaudItems({ ...snapshot, ...patch }), false);
  }
  for (const patch of [{ queueStage: "" }, { resumeEligible: undefined }, { resumeEligible: false },
    { hasTranscript: false, hasSummary: true }, { transcriptPath: "/synthetic/transcript.md" },
    { queueStage: "managed" }, { syncOutcome: "failed" }, { errorCode: "PLAUD_GENERATION_NOT_SUBMITTED" }]) {
    assert.equal(hasImmediatelyRecoverablePlaudItems({ ...snapshot, items: [{ ...value, ...patch }] }), false);
  }
});

test("remote readiness never hides a permanent refusal or missing source artifact", () => {
  for (const errorCode of ["PLAUD_AUTH_REQUIRED", "PLAUD_ACCESS_DENIED", "PLAUD_GENERATION_REJECTED", "PLAUD_TRANSCRIPT_INVALID", "PLAUD_TRANSCRIPT_ARTIFACT_MISSING"]) {
    const value = item({ hasTranscript: true, processing: true, queueStage: "generating", syncOutcome: "waiting", resumeEligible: true, errorCode });
    assert.equal(plaudItemPresentation(value).tone, "attention");
    assert.equal(canGeneratePlaudNotes(value), false);
    assert.equal(hasRecoverablePlaudItems({ items: [value] }), false);
    assert.equal(hasImmediatelyRecoverablePlaudItems({ ok: true, items: [value] }), false);
  }
});

test("an explicit per-record refusal remains visible even when remote text exists", () => {
  const value = item({ hasTranscript: true, syncOutcome: "failed", error: "PLAUD_ACCESS_DENIED: synthetic" });
  assert.equal(plaudItemPresentation(value).label, "需要处理");
  assert.match(plaudItemPresentation(value).detail, /权限/);
});

test("explicit missing source artifacts remain actionable without downgrading completed notes", () => {
  const value = item({ transcriptPath: "/synthetic/missing.md", queueStage: "managed", syncOutcome: "failed", errorCode: "PLAUD_TRANSCRIPT_ARTIFACT_MISSING" });
  const status = plaudItemPresentation(value);
  assert.equal(status.tone, "attention");
  assert.match(status.label, /纪要已生成/);
  assert.match(status.detail, /已有纪要和归档保留/);
  assert.match(status.detail, /不会重新生成/);
  assert.equal(hasRecoverablePlaudItems({ items: [value] }), false);
});

test("temporary download errors retain automatic recovery and never request another generation", () => {
  const value = item({ hasTranscript: true, queueStage: "download_failed", syncOutcome: "retryable", retryable: true, resumeEligible: true, error: "timeout" });
  assert.equal(plaudItemPresentation(value).label, "待自动补下载");
  assert.match(plaudItemPresentation(value).detail, /不会重复生成/);
  assert.equal(hasRecoverablePlaudItems({ items: [value] }), true);
});

test("all failures are never green, including legacy ok:true results", () => {
  for (const status of [undefined, "complete", "failed"]) {
    const result = plaudSyncFeedback({ ok: true, status, failedCount: 2 });
    assert.equal(result.tone, "failed");
    assert.doesNotMatch(result.text, /同步完成/);
    assert.match(result.text, /2 份需要处理/);
  }
});

test("partial completion retains successful counts and explains list refresh failure", () => {
  const result = plaudSyncFeedback({ ok: false, status: "partial", recoveredCount: 1,
    waitingCount: 2, failedCount: 1, listRefreshFailed: true });
  assert.equal(result.tone, "partial");
  for (const expected of [/已补下载 1 份/, /2 份等待/, /1 份需要处理/, /已保留本地成果/]) assert.match(result.text, expected);
});

test("unsubmitted retryable records are not advertised as remote generation or automatic resubmission", () => {
  const result = plaudSyncFeedback({ ok: false, status: "waiting", retryableCount: 1,
    results: [{ fileId: "new", ok: false, outcome: "retryable", stage: "uploaded", errorCode: "PLAUD_GENERATION_NOT_SUBMITTED" }] });
  assert.match(result.text, /尚未提交生成/);
  assert.match(result.text, /再次同步/);
  assert.doesNotMatch(result.text, /远端生成|会继续检查并补下载/);
});

test("a generation budget timeout before submission is a manual next step, never remote processing", () => {
  const value = item({ queueStage: "uploaded", syncOutcome: "waiting", resumeEligible: true, errorCode: "PLAUD_GENERATION_NOT_SUBMITTED" });
  assert.equal(plaudItemPresentation(value).label, "待生成");
  assert.match(plaudItemPresentation(value).detail, /本轮尚未提交/);
  assert.equal(hasRecoverablePlaudItems({ items: [value] }), false);
});

test("legacy not-submitted failures remain pending until remote content is actually available", () => {
  const value = item({ queueStage: "uploaded", syncOutcome: "failed", resumeEligible: true, errorCode: "PLAUD_GENERATION_NOT_SUBMITTED" });
  assert.equal(plaudItemPresentation(value).label, "待生成");
  assert.equal(canGeneratePlaudNotes(value), false);
  const remoteReady = { ...value, hasTranscript: true, processing: true };
  assert.equal(plaudItemPresentation(remoteReady).label, "文字稿已就绪");
  assert.equal(plaudItemPresentation(remoteReady).detail, "");
  assert.equal(canGeneratePlaudNotes(remoteReady), true);
  assert.equal(hasImmediatelyRecoverablePlaudItems({ ok: true, items: [remoteReady] }), false);
});

test("queue summary does not hide a real failure behind pending recordings", () => {
  const summary = plaudQueueSummary({ pendingCount: 2, items: [
    item({ processing: true }), item({ syncOutcome: "failed", error: "权限不足" })
  ] });
  assert.match(summary, /1 个等待远端生成/);
  assert.match(summary, /1 个需处理/);
});

test("fallback errors omit credential forms, links and stack lines", () => {
  const value = plaudSafeError("拒绝访问 token=synthetic-secret https://example.test/private\nstack trace");
  assert.doesNotMatch(value, /synthetic-secret|example.test|stack trace/);
  assert.match(value, /拒绝访问/);
});

test("a transient authorization renewal or browser network failure does not demand login", () => {
  assert.doesNotMatch(plaudSafeError("PLAUD_UNAUTHORIZED: synthetic renewal"), /重新登录|失效/);
  assert.match(plaudSafeError("PLAUD_AUTH_REQUIRED: synthetic login"), /重新登录/);
  for (const error of ["Failed to fetch", "net::ERR_CONNECTION_CLOSED"]) assert.match(plaudSafeError(error), /暂时中断/);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function startupFixture(patch = {}) {
  const calls = [];
  const operations = {
    isCurrent: () => true,
    pendingList: () => null,
    pendingSync: () => null,
    pendingMutation: () => null,
    resume: async () => { calls.push("resume"); return { ok: true, resumePendingCount: 0 }; },
    list: async () => { calls.push("list"); return { ok: true, items: [] }; },
    ...patch
  };
  return { calls, operations };
}

test("startup renders the remote list before recovering pending transcripts", async () => {
  const { calls, operations } = startupFixture();
  await restorePlaudOnStartup(operations);
  assert.deepEqual(calls, ["list", "resume"]);
});

test("unavailable or stale remote data never starts an automatic recovery", async () => {
  for (const snapshot of [null, { ok: false }, { ok: true, stale: true }, { ok: true, paused: true }]) {
    const { calls, operations } = startupFixture({ list: async () => snapshot });
    await restorePlaudOnStartup(operations);
    assert.deepEqual(calls, []);
  }
});

test("startup joins a live sync and reuses its snapshot", async () => {
  const { calls, operations } = startupFixture({ pendingSync: () => Promise.resolve({ snapshot: { ok: true } }) });
  await restorePlaudOnStartup(operations);
  assert.deepEqual(calls, []);
});

test("startup shares an in-flight list and the download it starts", async () => {
  const active = deferred();
  let download = null;
  const { calls, operations } = startupFixture({ pendingList: () => active.promise, pendingSync: () => download });
  const restore = restorePlaudOnStartup(operations);
  download = Promise.resolve({ ok: true });
  active.resolve({ ok: true });
  await restore;
  assert.deepEqual(calls, []);
});

test("startup waits for a mutation and stops if the account changes during a read", async () => {
  const mutation = deferred(), list = deferred();
  let busy = true, current = true;
  const { calls, operations } = startupFixture({ isCurrent: () => current,
    pendingMutation: () => busy ? mutation.promise : null, list: () => { calls.push("list"); return list.promise; } });
  const restore = restorePlaudOnStartup(operations);
  assert.deepEqual(calls, []);
  busy = false;
  mutation.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, ["list"]);
  current = false;
  list.resolve({ ok: true });
  await restore;
  assert.deepEqual(calls, ["list"]);
});

test("an unverified startup/browser scope cannot display the global fallback cache", () => {
  const cached = { ok: true, items: [item()], syncedAt: 123 };
  const failed = { ...cached, ok: false, stale: true, remoteStatus: "auth_required", lastSuccessfulSnapshot: cached };
  const hidden = plaudSnapshotForScope(failed, false);
  assert.deepEqual(hidden.items, []);
  assert.equal(hidden.lastSuccessfulSnapshot, undefined);
  assert.equal(hidden.syncedAt, undefined);
  assert.equal(hidden.remoteStatus, "auth_required");
  assert.match(hidden.error, /登录/);
  assert.equal(plaudSnapshotForScope(failed, true), failed, "A verified current scope may retain its existing fallback");
  assert.equal(plaudSnapshotForScope(cached, false), cached, "A successful fresh read establishes the current scope");
});

test("expected profile use is neutral and never schedules a retry that competes with its owner", () => {
  const snapshot = { ok: true, paused: true, stale: true, remoteStatus: "workflow_in_use", retryable: true, items: [item()] };
  assert.equal(plaudReadRetryDelay(snapshot, 0), null);
  assert.equal(plaudSnapshotForScope(snapshot, false).error, "");
  assert.deepEqual(plaudSnapshotForScope(snapshot, false).items, []);
  assert.equal(plaudSyncFeedback({ ok: true, paused: true, status: "paused" }).tone, "waiting");
});

test("transient recent-list errors keep a capped read-only recovery cadence", () => {
  const snapshot = { ok: false, retryable: true, remoteStatus: "network_error", items: [] };
  assert.deepEqual([0, 1, 2, 3, 4, 5, 20].map(attempt => plaudReadRetryDelay(snapshot, attempt)), [2000, 5000, 15000, 30000, 60000, 300000, 300000]);
  for (const attempt of [-1, 0.5, NaN, Infinity]) assert.equal(plaudReadRetryDelay(snapshot, attempt), null);
  for (const remoteStatus of ["auth_required", "access_denied", "unknown", "runtime_unavailable", "workflow_in_use"]) {
    assert.equal(plaudReadRetryDelay({ ...snapshot, remoteStatus }, 0), null);
  }
  assert.equal(plaudReadRetryDelay({ ...snapshot, retryable: false }, 0), null);
  assert.equal(plaudReadRetryDelay({ ...snapshot, ok: true }, 0), null);
  assert.equal(plaudReadRetryDelay({ ...snapshot, remoteStatus: "rate_limited" }, 0), 30000);
});

test("rejected reads preserve truthful stale state and only known network failures retry", () => {
  for (const error of [new Error("Failed to fetch"), "ETIMEDOUT", "PLAUD_NETWORK_TIMEOUT: synthetic", "net::ERR_TIMED_OUT", "ERR_NETWORK_CHANGED", "ENOTFOUND", "ENETUNREACH", "ERR_PROXY_CONNECTION_FAILED"]) {
    const failure = plaudReadFailureSnapshot(error);
    assert.equal(failure.remoteStatus, "network_error");
    assert.equal(failure.stale, true);
    assert.equal(failure.retryable, true);
    const merged = mergePlaudSnapshot({ ok: true, items: [item()], syncedAt: 123 }, failure);
    assert.equal(merged.items.length, 1);
    assert.equal(merged.syncedAt, 123);
  }
  for (const error of ["Unexpected parser result", "PLAUD_AUTH_REQUIRED: expired", "PLAUD_ACCESS_DENIED: denied"]) {
    assert.equal(plaudReadRetryDelay(plaudReadFailureSnapshot(error), 0), null);
  }
  assert.match(plaudConnectionSummary({ items: [item()] }, false, false), /本地录音.*联网后自动更新/);
  assert.doesNotMatch(plaudConnectionSummary({ items: [] }, false, false), /已显示|已保留/);
});

test("a never-submitted sync stays pending and never claims failed recordings or completion", () => {
  const feedback = plaudSyncFeedback(safePreflight());
  assert.equal(feedback.tone, "waiting");
  assert.match(feedback.text, /尚未提交新的生成请求/);
  assert.doesNotMatch(feedback.text, /同步完成|同步未完成|需要处理|已生成/);
  assert.equal(plaudSyncFeedback(safePreflight({ submissionStarted: true })).tone, "failed");
  assert.equal(plaudSyncFeedback(safePreflight({ failedCount: 1 })).tone, "failed");
  assert.equal(plaudSyncFeedback(safePreflight({ errorCode: "PLAUD_AUTH_REQUIRED" })).tone, "failed");
  assert.equal(plaudSyncFeedback(safePreflight({ errorCode: "PLAUD_ACCESS_DENIED" })).tone, "failed");
});

test("completion keeps the turn's frozen recording identity when its conversation changes", () => {
  assert.equal(plaudCompletionFileId({ projectId: "other-entity", plaudFileId: "new-recording" }, { plaudFileId: "original-recording" }), "original-recording");
  assert.equal(plaudCompletionFileId({ projectId: "plaud-original", plaudFileId: "original" }, {}), "original");
  assert.equal(plaudCompletionFileId({ projectId: "other-entity", plaudFileId: "original" }, {}), undefined);
  assert.equal(plaudCompletionFileId({ projectId: "plaud-other", plaudFileId: "original" }, {}), undefined);
});

test("explicit user remote actions take precedence over a recording's local transcript", () => {
  for (const request of ["请同步 PLAUD", "重新同步 PLAUD 录音", "请刷新 PLAUD 连接", "诊断 PLAUD 连接", "请为 PLAUD 录音生成文字稿"]) {
    assert.deepEqual(plaudAccessForRequest(request), { kind: "remote" }, request);
    assert.deepEqual(plaudAccessForRequest(request, "a", "/local/a.md"), { kind: "remote" }, request);
  }
  for (const request of ["重命名这条录音", "删除该录音", "下载这条录音的文字稿"]) {
    assert.deepEqual(plaudAccessForRequest(request, "a", "/local/a.md"), { kind: "remote" });
    assert.equal(plaudAccessForRequest(request), undefined, "An unrelated task's recording need not be PLAUD");
  }
  for (const request of ["", "根据 PLAUD 文字稿写纪要", "研究 PLAUD 的转录技术", "不要重新同步 PLAUD，使用本地文字稿更新纪要", "重命名纪要文件"]) {
    assert.deepEqual(plaudAccessForRequest(request, "a", "/local/a.md"), { kind: "recording", fileId: "a", transcriptPath: "/local/a.md" });
    assert.equal(plaudAccessForRequest(request), undefined);
  }
});


test("verified persisted snapshots can render at startup, while unknown old caches remain hidden", () => {
  const cached = { ok: true, cached: true, cacheVerified: true, stale: true, items: [item()], syncedAt: 123,
    remoteStatus: "verification_pending" };
  assert.equal(plaudSnapshotForScope(cached, false), cached);
  assert.deepEqual(plaudSnapshotForScope({ ...cached, cacheVerified: false }, false).items, []);
});

test("failed list and recovery snapshots retain visible recordings but a successful empty list clears them", () => {
  const cached = { ok: true, cacheVerified: true, stale: true, items: [item()], syncedAt: 123 };
  const failed = { ok: false, items: [], remoteStatus: "auth_required", errorCode: "PLAUD_AUTH_REQUIRED", errorStage: "init" };
  const merged = mergePlaudSnapshot(cached, plaudSnapshotForScope(failed, false));
  assert.equal(merged.items, cached.items);
  assert.equal(merged.syncedAt, 123);
  assert.equal(merged.errorCode, "PLAUD_AUTH_REQUIRED");
  assert.equal(merged.ok, false);
  const empty = { ok: true, items: [], remoteStatus: "connected", syncedAt: 456 };
  assert.equal(mergePlaudSnapshot(merged, empty), empty);
});

test("connection status only promises retained recordings when it actually has rows", () => {
  for (const snapshot of [null, { items: [] }, { items: [], cached: true }]) {
    assert.doesNotMatch(plaudConnectionSummary(snapshot, false), /已保留|已显示|上次/);
  }
  assert.match(plaudConnectionSummary({ items: [item()] }, true), /已保留录音/);
  assert.equal(plaudConnectionSummary({ items: [item()], remoteStatus: "auth_required" }, false), "PLAUD 登录已失效");
});


test("an explicit account-cache invalidation clears prior rows, including a paused or failed response", () => {
  const previous = { ok: true, cached: true, cacheVerified: true, items: [item()], syncedAt: 123 };
  for (const paused of [true, false]) {
    const invalidated = { ...previous, ok: false, paused, cacheInvalidated: true, remoteStatus: "auth_required" };
    const merged = mergePlaudSnapshot(previous, invalidated);
    assert.deepEqual(merged.items, []);
    assert.equal(merged.syncedAt, undefined);
    assert.equal(merged.cacheVerified, false);
  }
});

test("loading a trusted local cache does not start another retry timer before background startup checks", () => {
  assert.equal(plaudReadRetryDelay({ ok: true, cached: true, cacheVerified: true, stale: true,
    retryable: true, remoteStatus: "verification_pending", items: [item()] }, 0), null);
});

test("a failed remote refresh still incorporates newly completed local transcript work", () => {
  const previous = { ok: true, items: [item(), item({ fileId: 'older-page' })], syncedAt: 123 };
  const ready = item({ queueStage: 'transcript_ready', transcriptPath: '/synthetic/ready.md', hasTranscript: true });
  const result = mergePlaudSnapshot(previous, { ok: false, stale: true, cacheVerified: true, items: [ready], remoteStatus: 'network_error' });
  assert.equal(result.items[0].transcriptPath, ready.transcriptPath);
  assert.equal(result.items[1].fileId, 'older-page');
});


test("unverified-scope failures retain only the numeric vendor status for diagnosis", () => {
  const failure = { ok: false, stale: true, remoteStatus: 'authorization_pending', errorCode: 'PLAUD_AUTH_CONTEXT_MISMATCH',
    errorStage: 'init', apiStatus: -3901, items: [] };
  assert.equal(plaudSnapshotForScope(failure, false).apiStatus, -3901);
  assert.equal(plaudSnapshotForScope({ ...failure, apiStatus: 'private response' }, false).apiStatus, undefined);
  assert.equal(plaudReadRetryDelay(failure, 0), null);
});

test("empty remote transcript placeholders back off independently of usable recordings", () => {
  const empty = item({ hasTranscript: true, queueStage: "uploaded", resumeEligible: true,
    retryable: true, syncOutcome: "retryable", errorCode: "PLAUD_TRANSCRIPT_EMPTY" });
  const result = { snapshot: { ok: true, items: [empty] }, retryableCount: 1,
    results: [{ fileId: empty.fileId, stage: "uploaded", outcome: "retryable", errorCode: empty.errorCode }] };
  assert.equal(canGeneratePlaudNotes(empty), false);
  assert.equal(canGeneratePlaudNotes({ ...empty, transcriptPath: "/synthetic/verified.md" }), true);
  assert.equal(plaudItemPresentation(empty).label, "文字稿暂无内容");
  assert.match(plaudSyncFeedback(result).text, /1 份文字稿暂无内容/);
  assert.doesNotMatch(plaudSyncFeedback(result).text, /等待连接恢复/);
  const first = nextPlaudEmptyRetry(result, null, 0);
  assert.equal(first.delay, 90_000);
  assert.equal(deferPlaudEmptyRetry(first, result.snapshot, 89_999), true);
  assert.equal(deferPlaudEmptyRetry(first, result.snapshot, 90_000), false);
  for (const changed of [{ fileId: "new-recording" }, { editedAt: 2 }, { processing: true }]) {
    assert.equal(deferPlaudEmptyRetry(first, { items: [{ ...empty, ...changed }] }, 0), false);
  }
  let retry = first;
  for (const delay of [180_000, 360_000, 720_000, 900_000, 900_000]) {
    retry = nextPlaudEmptyRetry(result, retry, retry.retryAt);
    assert.equal(retry.delay, delay);
  }
  assert.equal(nextPlaudEmptyRetry({ ...result, recoveredCount: 1 }, retry, 0), null);
  assert.equal(nextPlaudEmptyRetry({ ...result, failedCount: 1 }, retry, 0), null);
});

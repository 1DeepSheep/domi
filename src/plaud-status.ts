import type { CodexRunRequest, DomiPlaudItem, DomiPlaudSnapshot, DomiPlaudSyncResult } from "./env";

export type PlaudFeedbackTone = "complete" | "partial" | "waiting" | "failed";
export type PlaudFeedback = { text: string; tone: PlaudFeedbackTone };
export type PlaudItemPresentation = { label: string; tone: "complete" | "attention" | "waiting" | "neutral"; detail: string };

export function plaudCompletionFileId(thread: { projectId: string; plaudFileId?: string }, message: { plaudFileId?: string }) {
  if (message.plaudFileId) return message.plaudFileId;
  // Older turns have no per-message identity. Only their dedicated recording
  // workspace can establish a unique fallback; an entity-bound thread cannot.
  return thread.plaudFileId && thread.projectId === `plaud-${thread.plaudFileId}` ? thread.plaudFileId : undefined;
}

export function plaudAccessForRequest(userInstructionText: string, fileId?: string, transcriptPath?: string): CodexRunRequest["plaudAccess"] {
  // Only inspect this turn's actual user instruction. Workflow templates and
  // transcript contents must not turn a local notes task into remote access.
  const target = fileId ? "PLAUD|(?:这|该|本)条?录音|录音(?:标题|名称|连接)" : "PLAUD";
  const action = "同步|下载|上传|刷新|检测|诊断|修复连接|登录|重命名|删除|生成文字稿|生成转写|重新转写";
  const remoteAction = new RegExp(`(?:${action})[^。！？!?;；\\n]{0,24}(?:${target})|(?:${target})[^。！？!?;；\\n]{0,24}(?:${action})`, "i");
  const explicitRemote = userInstructionText.split(/[。！？!?;；\n]/).some((sentence) => {
    // A request to use an existing transcript, or to discuss the product,
    // does not authorize the denied remote action in the same clause.
    const clauses = sentence.split(/[，,]/).filter((clause) => !/(?:不要|不用|无需|不需要|禁止)[^。]{0,12}(?:同步|下载|上传|刷新|检测|诊断|登录|重命名|删除|生成|转写)/.test(clause));
    return clauses.some((clause) => remoteAction.test(clause));
  });
  if (explicitRemote) return { kind: "remote" };
  return fileId ? { kind: "recording", fileId, ...(transcriptPath ? { transcriptPath } : {}) } : undefined;
}

export function plaudSnapshotForScope(snapshot: DomiPlaudSnapshot, scopeVerified: boolean): DomiPlaudSnapshot {
  if (snapshot.cacheInvalidated) return { ...snapshot, items: [], syncedAt: undefined,
    lastSuccessfulAt: undefined, lastSuccessfulSnapshot: undefined, cacheVerified: false };
  // Only the backend can attest that persisted rows belong to this Profile
  // and have not been invalidated by a login/account change.
  scopeVerified ||= snapshot.cacheVerified === true;
  if (snapshot.paused) return { ...snapshot, items: scopeVerified ? snapshot.items : [],
    syncedAt: scopeVerified ? snapshot.syncedAt : undefined, lastSuccessfulSnapshot: undefined, warning: "", error: "" };
  if (scopeVerified || (!snapshot.stale && !snapshot.lastSuccessfulSnapshot)) return snapshot;
  // The persistent fallback predates this browser/startup scope and does not
  // carry a verified account identity. Retain the actual failure, not its rows.
  return {
    ok: false, stale: true, items: [], pendingCount: 0, queueCount: 0,
    remoteStatus: snapshot.remoteStatus, retryable: snapshot.retryable,
    errorCode: snapshot.errorCode, errorStage: snapshot.errorStage,
    ...(Number.isSafeInteger(snapshot.apiStatus) ? { apiStatus: snapshot.apiStatus } : {}),
    retryAt: snapshot.retryAt, retryAfterMs: snapshot.retryAfterMs,
    error: plaudSafeError(snapshot.error, snapshot.remoteStatus === "auth_required"
      ? "PLAUD 登录已失效，请在设置中重新登录。"
      : "PLAUD 最近录音暂时无法读取，请稍后重试。")
  };
}

/** A failed background read cannot erase the list already shown for this scope. */
export function mergePlaudSnapshot(current: DomiPlaudSnapshot | null, incoming: DomiPlaudSnapshot): DomiPlaudSnapshot {
  if (incoming.cacheInvalidated) return plaudSnapshotForScope(incoming, false);
  if (incoming.ok && !incoming.stale) return incoming;
  const fallback = current?.items?.length ? current
    : incoming.lastSuccessfulSnapshot?.items?.length ? incoming.lastSuccessfulSnapshot : null;
  if (!fallback) return incoming;
  // The backend may have completed local transcript/notes work even when its
  // final remote list failed. Keep those refreshed row states and extra pages
  // already on screen; an absent failed-page row is not evidence of deletion.
  const updates = new Map((incoming.items || []).map(item => [item.fileId, item]));
  const items = updates.size ? fallback.items!.map(item => updates.get(item.fileId) || item) : fallback.items;
  return { ...incoming, items, syncedAt: fallback.syncedAt,
    lastSuccessfulAt: fallback.lastSuccessfulAt || fallback.syncedAt,
    pendingCount: fallback.pendingCount, queueCount: fallback.queueCount,
    pageOffset: fallback.pageOffset, pageSize: fallback.pageSize,
    hasMore: fallback.hasMore, nextOffset: fallback.nextOffset,
    cached: fallback.cached, cacheVerified: fallback.cacheVerified, stale: true };
}

export function plaudConnectionSummary(snapshot: DomiPlaudSnapshot | null, retryPending: boolean, online = true) {
  if (snapshot?.remoteStatus === "auth_required") return "PLAUD 登录已失效";
  if (snapshot?.remoteStatus === "access_denied") return "PLAUD 访问受限";
  if (snapshot?.remoteStatus === "runtime_unavailable") return "PLAUD 连接组件暂不可用";
  if (!online) return snapshot?.items?.length ? "已显示本地录音，联网后自动更新" : "联网后自动读取录音";
  if (retryPending) return snapshot?.items?.length ? "已保留录音，正在后台重连" : "正在自动恢复最近录音";
  return snapshot?.items?.length ? "已保留录音，暂未更新" : "暂时无法读取录音";
}

export function plaudReadRetryDelay(snapshot: DomiPlaudSnapshot | null, attempt: number, now = Date.now()) {
  // A temporary network/proxy outage can last longer than three quick tries.
  // Keep read-only recovery alive, with a capped cadence rather than requiring
  // another click. This never authorizes a generation request.
  const delays = [2_000, 5_000, 15_000, 30_000, 60_000, 300_000];
  if (!snapshot || snapshot.paused || !snapshot.retryable || (snapshot.ok && !snapshot.stale)
    || (snapshot.cached && snapshot.cacheVerified && !snapshot.errorCode && !snapshot.error && !snapshot.warning)
    || !["verification_pending", "authorization_pending", "profile_locked", "browser_unavailable", "network_error", "rate_limited", "service_unavailable"].includes(snapshot.remoteStatus || "")
    || !Number.isSafeInteger(attempt) || attempt < 0) return null;
  return Math.max(delays[Math.min(attempt, delays.length - 1)], snapshot.remoteStatus === "rate_limited" ? 30_000 : 0,
    Number.isFinite(snapshot.retryAt) ? Math.max(0, snapshot.retryAt! - now)
      : Number.isFinite(snapshot.retryAfterMs) ? Math.max(0, snapshot.retryAfterMs!) : 0);
}

/** Legacy/rejected IPC reads still need an explicit stale state and recovery policy. */
export function plaudReadFailureSnapshot(error: unknown, stage = "read"): DomiPlaudSnapshot {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const network = /PLAUD_NETWORK_TIMEOUT|timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|ENETUNREACH|EAI_AGAIN|ERR_(?:CONNECTION_(?:CLOSED|RESET|REFUSED)|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED)|fetch failed|failed to fetch|network error/i.test(message);
  const auth = /\bPLAUD_AUTH_REQUIRED\b/.test(message);
  const denied = /\bPLAUD_ACCESS_DENIED\b/.test(message);
  return { ok: false, stale: true, items: [], errorStage: stage,
    retryable: !auth && !denied && network,
    remoteStatus: auth ? "auth_required" : denied ? "access_denied" : network ? "network_error" : "unknown",
    errorCode: auth ? "PLAUD_AUTH_REQUIRED" : denied ? "PLAUD_ACCESS_DENIED" : network ? "PLAUD_NETWORK_TIMEOUT" : "PLAUD_READ_FAILED",
    error: plaudSafeError(error) };
}

export function plaudSafeError(error: unknown, fallback = "暂时无法连接 PLAUD，请稍后刷新。") {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/PLAUD_TRANSCRIPT_ARTIFACT_MISSING/.test(message)) return "本地原始文字稿文件缺失，请恢复原文件；不会重新生成。";
  if (/PLAUD_AUTH_REQUIRED/.test(message)) return "PLAUD 登录已失效，请在设置中重新登录。";
  if (/PLAUD_UNAUTHORIZED/.test(message)) return "本轮授权尚未完成，已保留进度；请稍后检查连接。";
  if (/PLAUD_ACCESS_DENIED/.test(message)) return "PLAUD 未允许访问这条录音，请检查账户权限。";
  if (/PLAUD_RATE_LIMITED/.test(message)) return "PLAUD 暂时限制了请求频率，请稍后再试。";
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ERR_CONNECTION_CLOSED|fetch failed|failed to fetch|network error/i.test(message)) {
    return "连接 PLAUD 暂时中断，已保留当前进度。";
  }
  // The bridge returns safe user-facing text. Do not display multiline traces,
  // raw URLs or common credential forms if an older runtime returns an error.
  return message.split(/\r?\n/, 1)[0].replace(/https?:\/\/\S+/gi, "远端服务")
    .replace(/(?:Bearer\s+|(?:token|secret|password|authorization)\s*[:=]\s*)\S+/gi, "[已隐藏]")
    .trim().slice(0, 220) || fallback;
}

export function hasPlaudArtifactError(item: DomiPlaudItem) {
  return item.errorCode === "PLAUD_TRANSCRIPT_ARTIFACT_MISSING"
    || /PLAUD_TRANSCRIPT_ARTIFACT_MISSING/.test(item.error);
}

function hasPlaudPermanentError(item: DomiPlaudItem) {
  return /\bPLAUD_(?:AUTH_REQUIRED|ACCESS_DENIED|GENERATION_REJECTED|TRANSCRIPT_INVALID)\b/.test(`${item.errorCode || ""} ${item.error || ""}`);
}

export function canGeneratePlaudNotes(item: DomiPlaudItem) {
  if (hasPlaudArtifactError(item)) return false;
  if (!item.transcriptPath && item.errorCode === "PLAUD_TRANSCRIPT_EMPTY") return false;
  if (!item.transcriptPath && ((item.syncOutcome === "failed" && item.errorCode !== "PLAUD_GENERATION_NOT_SUBMITTED") || hasPlaudPermanentError(item))) return false;
  if (["managed", "notes_non_project", "discussion_complete"].includes(item.queueStage)) return false;
  return Boolean(item.hasTranscript || item.hasSummary || item.transcriptPath
    || ["transcript_ready", "context_pending", "context_ready", "notes_project", "reviewed", "documented"].includes(item.queueStage));
}

export function plaudItemPresentation(item: DomiPlaudItem): PlaudItemPresentation {
  if (hasPlaudArtifactError(item)) return {
    label: ["managed", "notes_non_project", "discussion_complete"].includes(item.queueStage) ? "纪要已生成 · 原文需处理" : "原文文件需处理",
    tone: "attention",
    detail: "本地原始文字稿文件缺失，已有纪要和归档保留。请恢复原文件，不会重新生成。"
  };
  if (item.queueStage === "managed") return { label: "已生成并入库", tone: "complete", detail: "" };
  if (["notes_non_project", "discussion_complete"].includes(item.queueStage)) return { label: "纪要已生成", tone: "complete", detail: "" };
  if (item.transcriptPath || ["transcript_ready", "context_pending", "context_ready", "notes_project", "reviewed", "documented"].includes(item.queueStage)) {
    return { label: "文字稿待整理", tone: "neutral", detail: "" };
  }
  if ((item.syncOutcome === "failed" && item.errorCode !== "PLAUD_GENERATION_NOT_SUBMITTED") || hasPlaudPermanentError(item)) {
    return { label: "需要处理", tone: "attention", detail: plaudSafeError(item.error || item.errorCode, "这条录音暂时无法处理，请检查 PLAUD 中的录音状态。") };
  }
  if (item.errorCode === "PLAUD_TRANSCRIPT_EMPTY") return {
    label: "文字稿暂无内容", tone: "waiting",
    detail: item.resumeEligible ? "PLAUD 返回的文字稿为空，domi 会稍后再查。" : "PLAUD 返回的文字稿为空。"
  };
  // PLAUD can leave wait_pull set after a transcript is available. Existing
  // remote content wins over that flag and an older local generation stage,
  // but only an explicit local recovery candidate promises automatic download.
  if (item.hasTranscript || item.hasSummary) {
    const automatic = Boolean(item.queueStage) && item.resumeEligible === true
      && item.errorCode !== "PLAUD_GENERATION_NOT_SUBMITTED";
    const retry = item.syncOutcome === "retryable" || item.retryable;
    return {
      label: item.hasTranscript ? automatic ? "待自动补下载" : "文字稿已就绪" : "远端已有内容，待同步",
      tone: automatic ? "waiting" : "neutral",
      detail: automatic ? [
        retry ? plaudSafeError(item.error || item.errorCode, "PLAUD 暂时未能返回文字稿。") : "",
        item.hasTranscript ? "domi 会同步已有文字稿，不会重复生成。" : "domi 会继续检查并同步可用文字稿，不会重复生成。"
      ].filter(Boolean).join(" ") : ""
    };
  }
  if (item.errorCode === "PLAUD_GENERATION_NOT_SUBMITTED") return {
    label: "待生成", tone: "neutral",
    detail: "本轮尚未提交生成，请点击“同步 PLAUD 并生成文字稿”继续处理。"
  };
  if (item.syncOutcome === "retryable" || item.retryable) {
    if (item.queueStage === "uploaded") return {
      label: item.generationRequestedAt ? "等待提交确认" : "等待连接恢复", tone: "waiting",
      detail: `${plaudSafeError(item.error || item.errorCode)} domi 会先确认状态；尚未提交的录音需要再次同步才会开始生成。`
    };
    return {
      label: item.hasTranscript || item.hasSummary ? "待自动补下载" : "等待自动恢复",
      tone: "waiting",
      detail: `${plaudSafeError(item.error || item.errorCode, "PLAUD 暂时未能返回文字稿。")} domi 会继续查询已有任务，不会重复生成。`
    };
  }
  if (item.queueStage === "uploaded") return {
    label: "未生成文字稿", tone: "neutral",
    detail: item.syncOutcome === "waiting" ? "尚未提交生成，请点击“同步 PLAUD 并生成文字稿”继续。" : ""
  };
  if (item.syncOutcome === "waiting" || item.processing || ["generation_submitting", "generation_unknown", "generating"].includes(item.queueStage)) {
    const unconfirmed = ["generation_submitting", "generation_unknown"].includes(item.queueStage) && !item.generationAcceptedAt;
    const automatic = Boolean(item.queueStage) && item.resumeEligible === true;
    return {
      label: unconfirmed ? "等待提交确认" : "等待远端生成",
      tone: "waiting",
      detail: unconfirmed
        ? automatic ? "正在确认 PLAUD 是否已接收请求，不会重复提交。" : "PLAUD 尚未确认是否已接收请求，请稍后刷新查看状态。"
        : automatic ? "PLAUD 仍在处理，domi 会继续检查并自动下载文字稿。" : "PLAUD 仍在处理，可稍后刷新查看生成结果。"
    };
  }
  if (item.error) return { label: "需要处理", tone: "attention", detail: plaudSafeError(item.error) };
  return { label: "未生成文字稿", tone: "neutral", detail: "" };
}

export function hasRecoverablePlaudItems(snapshot: DomiPlaudSnapshot | null) {
  return (snapshot?.items || []).some(item => {
    if (item.transcriptPath || hasPlaudArtifactError(item) || hasPlaudPermanentError(item) || item.errorCode === "PLAUD_GENERATION_NOT_SUBMITTED" || item.syncOutcome === "failed" || ["managed", "notes_non_project", "discussion_complete"].includes(item.queueStage)) return false;
    if (typeof item.resumeEligible === "boolean") return item.resumeEligible;
    return item.queueStage !== "uploaded" && plaudItemPresentation(item).tone === "waiting";
  });
}

export function hasImmediatelyRecoverablePlaudItems(snapshot: DomiPlaudSnapshot | null) {
  if (!snapshot?.ok || snapshot.stale || (snapshot.remoteStatus && snapshot.remoteStatus !== "connected")) return false;
  return hasRecoverablePlaudItems({ ...snapshot, items: (snapshot.items || []).filter(item =>
    item.hasTranscript && Boolean(item.queueStage) && item.resumeEligible === true) });
}

export type PlaudEmptyRetry = { rows: Map<string, string>; delay: number; retryAt: number };

function remoteTranscriptVersion(item: DomiPlaudItem) {
  return JSON.stringify([item.editedAt, item.hasTranscript, item.hasSummary, item.processing, item.queueStage]);
}

export function nextPlaudEmptyRetry(result: DomiPlaudSyncResult, previous: PlaudEmptyRetry | null, now: number): PlaudEmptyRetry | null {
  const rows = result.results;
  if (!rows?.length || result.failedCount || result.generatedCount || result.recoveredCount || result.listRefreshFailed
    || !result.snapshot?.ok || result.snapshot.stale || result.snapshot.paused
    || rows.some(row => row.errorCode !== "PLAUD_TRANSCRIPT_EMPTY" || row.outcome !== "retryable")) return null;
  const visible = new Map(result.snapshot.items?.map(item => [item.fileId, item]));
  const versions = new Map<string, string>();
  for (const row of rows) {
    const item = visible.get(row.fileId);
    versions.set(row.fileId, item ? remoteTranscriptVersion(item) : "");
  }
  const unchanged = previous && previous.rows.size === versions.size && [...versions].every(([id, version]) => previous.rows.get(id) === version);
  const delay = unchanged ? Math.min(previous.delay * 2, 15 * 60_000) : 90_000;
  return { rows: versions, delay, retryAt: now + delay };
}

export function deferPlaudEmptyRetry(retry: PlaudEmptyRetry | null, snapshot: DomiPlaudSnapshot | null, now: number) {
  if (!retry || retry.retryAt <= now) return false;
  return !(snapshot?.items || []).some(item => item.resumeEligible && !item.transcriptPath
    && retry.rows.get(item.fileId) !== remoteTranscriptVersion(item));
}

export function plaudQueueSummary(snapshot: DomiPlaudSnapshot) {
  if (!snapshot.items?.length && snapshot.pendingCount) return `${snapshot.pendingCount} 个待确认`;
  const counts = new Map<string, number>();
  for (const item of snapshot.items || []) {
    const presentation = plaudItemPresentation(item);
    if (presentation.tone === "complete") continue;
    const label = presentation.tone === "attention" ? "需处理"
      : presentation.label === "文字稿待整理" ? "待整理"
        : ["文字稿已就绪", "远端已有内容，待同步"].includes(presentation.label) ? "待同步"
          : presentation.label === "未生成文字稿" ? "待生成"
            : presentation.label;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts].map(([label, count]) => `${count} 个${label}`).join(" · ") || "队列已清";
}

export function plaudSyncFeedback(result: DomiPlaudSyncResult): PlaudFeedback {
  if (result.paused || result.status === "paused") return { tone: "waiting", text: "任务正在使用 PLAUD，完成后会自动更新最近录音。" };
  if (result.preflight === true && result.submissionStarted === false && result.retryable === true
    && /^(?:PLAUD_NETWORK_TIMEOUT|PLAUD_SESSION_PROBE_INCOMPLETE|PLAUD_UNAUTHORIZED|PLAUD_BROWSER_UNAVAILABLE|PLAUD_WORKER_EXITED|PLAUD_RATE_LIMITED|PLAUD_SERVICE_UNAVAILABLE|PLAUD_PROFILE_LOCKED|PLAUD_WORKFLOW_IN_USE|PLAUD_READ_TRANSIENT)$/.test(result.errorCode || "")
    && !result.generatedCount && !result.recoveredCount && !result.failedCount && !result.results?.length) {
    // An active scoped intent supplies its own automatic-continuation message.
    // When it expires, retain a truthful pending action without a red failure
    // banner claiming that any recording or completed transcript failed.
    return { tone: "waiting", text: "同步暂未开始，尚未提交新的生成请求。连接恢复后可再次同步。" };
  }
  const count = (value: number | undefined) => Number.isFinite(value) ? Math.max(0, Math.floor(value!)) : 0;
  const generated = count(result.generatedCount);
  const recovered = count(result.recoveredCount);
  const waiting = count(result.waitingCount);
  const retryable = count(result.retryableCount);
  const failed = count(result.failedCount);
  const completed = generated + recovered;
  const pending = Math.max(waiting + retryable, count(result.resumePendingCount));
  const unsubmitted = (result.results || []).filter(item => item.errorCode === "PLAUD_GENERATION_NOT_SUBMITTED");
  const empty = (result.results || []).filter(item => item.errorCode === "PLAUD_TRANSCRIPT_EMPTY" && item.outcome === "retryable");
  const uncertainUploads = (result.results || []).filter(item => item.errorCode !== "PLAUD_TRANSCRIPT_EMPTY" && item.stage === "uploaded" && item.outcome !== "ready" && item.errorCode !== "PLAUD_GENERATION_NOT_SUBMITTED");
  const unsubmittedWaiting = unsubmitted.filter(item => item.outcome === "waiting").length;
  const unsubmittedRetryable = unsubmitted.filter(item => item.outcome === "retryable").length;
  const uploadedWaiting = unsubmittedWaiting + uncertainUploads.filter(item => item.outcome === "waiting").length;
  const uploadedRetryable = empty.length + unsubmittedRetryable + uncertainUploads.filter(item => item.outcome === "retryable").length;
  // Legacy runtimes can report ok:true with failedCount>0. Never color such a
  // result green or announce completion merely because the command exited zero.
  const tone: PlaudFeedbackTone = failed || result.listRefreshFailed ? completed ? "partial" : "failed"
    : pending ? completed ? "partial" : "waiting"
      : result.status || (result.ok ? "complete" : "failed");
  const parts = [
    generated ? `已生成 ${generated} 份文字稿` : "",
    recovered ? `已补下载 ${recovered} 份文字稿` : "",
    waiting > uploadedWaiting ? `${waiting - uploadedWaiting} 份等待远端生成或确认` : "",
    retryable > uploadedRetryable ? `${retryable - uploadedRetryable} 份等待自动恢复` : "",
    pending > waiting + retryable ? `${pending - waiting - retryable} 份待继续处理` : "",
    empty.length ? `PLAUD 返回的 ${empty.length} 份文字稿暂无内容` : "",
    uncertainUploads.length ? `${uncertainUploads.length} 份等待连接恢复或提交确认` : "",
    unsubmitted.length ? `${unsubmitted.length} 份尚未提交生成` : "",
    failed ? `${failed} 份需要处理` : ""
  ].filter(Boolean);
  const title = tone === "complete" ? "同步完成" : tone === "partial" ? "部分完成"
    : tone === "waiting" ? pending > unsubmitted.length ? "等待 PLAUD 处理" : "等待继续同步" : "同步未完成";
  const warning = result.warning || (result.listRefreshFailed ? "最近录音暂时无法刷新，已保留本地成果。" : "");
  const reason = tone === "failed" && result.error ? plaudSafeError(result.error) : "";
  return {
    tone,
    text: [parts.length ? `${title}：${parts.join("；")}` : title === "同步完成" ? "已同步到最新 PLAUD 队列" : title,
      pending > unsubmitted.length ? "domi 会继续确认状态并补下载现有文字稿，不会重复提交。" : "",
      unsubmitted.length ? "尚未提交的录音请稍后再次同步以开始生成。" : "",
      warning ? plaudSafeError(warning) : "", reason].filter(Boolean).join(" ")
  };
}

// Persistent WS broker daemon (`figma-agent __broker`): binds the first free
// port in 9410-9419, advertises itself in /tmp, and relays request/reply frames
// between the connected Figma plugins and ephemeral CLI clients (pure relay —
// never interprets `cmd`). Holds a multi-plugin registry (one slot per open file,
// keyed by instanceId) so two files never evict each other; routes each command to
// the most-recently-active file (or the FIGMA_AGENT_FILE-matched one). Design: a
// persistent broker-daemon pattern (one long-lived relay process, hot-swappable
// across CLI rebuilds), adapted from southleft/figma-console-mcp's websocket-server
// pending-request correlation (347-360) / heartbeat (672-685).
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket, { WebSocketServer } from 'ws';
import {
  BROKER_FILE, BROKER_IDLE_SHUTDOWN_MS, COWORK_MAX_TIMEOUT_MS, EXEC_JS_MAX_TIMEOUT_MS, HEARTBEAT_INTERVAL_MS,
  LOOPBACK_HOST, PLUGIN_PONG_TIMEOUT_MS, PLUGIN_WAIT_MS, PORT_RANGE_END, PORT_RANGE_START, PROTOCOL_VERSION,
  readCapturedAt, readRelayDropStats, readReplayed,
  type BrokerAdvertisement, type ErrorCode, type EventMsg, type JobInfo, type JobRecovery, type ReplyErr, type ReplyOk,
  type RequestMsg, type WireMsg,
} from '../../../shared/protocol.ts';
import {
  cleanupOrphanedAdvertisementTempFiles, isPidAlive, readAdvertisement, selfBuildMtime, writeAdvertisement,
} from './broker-discovery.ts';
import {
  ChunkAssembler, deleteConnectionChunk, deleteConnectionChunks, envMs, getConnectionChunks, isChunkMsg, isEventMsg,
  isReplyMsg, isRequestMsg, parseWireMsg, rawToString, requestChunkCandidateId, sendWireMsg, summarizeChunkCleanups,
  sweepAbandonedChunks, validateRequestChunkFrame, type ChunkBuffers, type ChunkCleanup,
} from './protocol-helpers.ts';
import { PluginRegistry, appReadiness, suspectedZombie, type PluginEntry } from './plugin-registry.ts';
import { createSessionTallies, type SessionTallies } from './session-tallies.ts';
import { buildBrokerHelloData, noPluginMessage } from './broker-status.ts';
import { MutationAdmissionGate, mutationGatePathFor } from './mutation-admission-gate.ts';
import { durableFileKey, exactTargetFileKey } from './file-identity.ts';
import { isBrokerSafeRead } from '../../../shared/mutating-commands.ts';
import {
  clearReconnected, filterAwaitingReconnect, lastPluginsPathFor, readLastPlugins,
  toAwaitingReconnectStatus, writeLastPluginsAtomic, type AwaitingReconnectEntry, type LastPluginRecord,
} from './last-plugins-log.ts';
import {
  appendDisconnectRecord, buildDisconnectRecord, disconnectLogPathFor, pushDisconnectRing, readDisconnectTail, rotateDisconnectLog,
  type DisconnectClosedBy, type DisconnectRecord, type PluginLiveness, type PluginSocketInfo,
} from './disconnect-log.ts';
import { pinDisconnected, resolveRouteFilter, type RouteFilter } from './route-filter.ts';
import { formatAmbiguousFileMessage } from './ambiguous-file-error.ts';
import {
  appendChangeFrames, changeLogPathFor, migrateLegacyUnboundChanges, migrateStagedChanges,
  unboundStagingPath, unboundStagingRoot,
} from './change-log.ts';
import {
  appendEditFrames, editFeedPathForIdentity, migrateLegacyUnboundEdits, safeSlug, unboundEditStagingPath,
} from './edit-feed-log.ts';
import { appendErrorFrame, buildErrorLogFrame, errorLogPathFor, unboundErrorStagingPath } from './error-log.ts';
import { addQueued as addQueuedContention, contentionLogPath, contentionLogPathFor } from './contention-log.ts';
import { readIdleMs, readIdleMsFor } from './figma-sync-config.ts';
import { spawnReconcileApply, type ReconcileApplyHandle } from './figma-sync-apply.ts';
import { reconcileLeaseDirFor } from './reconcile-lease.ts';
import {
  fileIdentity, loadBindIndex, needsAliasPromotion, readBindMarker, recordBinding, removeBinding,
  resolveProjectDir, writeBindCache, writeBindMarker, type Binding,
} from './project-bind.ts';
import {
  JobTable, isFinishedState, isHealthyRunningJob, isReplyDiscardState, isReplyFromDispatchedInstance, toJobInfo,
  type JobRecord,
} from './job-table.ts';
import { createWaiter as createCoworkWaiter, onEdits as feedCoworkWaiter, tick as tickCoworkWaiter, type CoworkWaiterState } from './cowork-waiter.ts';
import {
  completeSkippingStale, emptyQueue, enqueue as enqueueJob, queuePosition, remove as removeFromQueue,
  type QueueState,
} from './file-queue.ts';
import {
  collectBrokerResourceSnapshot,
  type BrokerResourceObserver,
} from './broker-resource-snapshot.ts';
import type { ComponentChange } from '../../../shared/figma-changes.ts';
import type { EditInput, EditSource } from '../../../shared/edit-feed.ts';

const LOG_FILE = '/tmp/figma-agent-broker.log';
// Resolved once at `runBrokerDaemon` startup (default: the constant above, unchanged
// production behavior) — the log path is injectable so a test broker never appends to
// the shared /tmp log a live dev session reads. `log()` reads this mutable binding
// rather than the constant directly; safe as module state because each daemon run
// resolves it exactly once, before any request handling (and therefore any `log()`
// call) can occur.
let activeLogFile: string = LOG_FILE;

// envMs (protocol-helpers.ts) lets manual acceptance shrink the idle-shutdown /
// heartbeat / plugin-wait knobs to seconds — shared with broker-discovery.ts so
// `isAdvertisementLive`'s staleness slack shrinks in lockstep with HEARTBEAT_MS
// below, rather than being a second hardcoded copy of the same cadence.
const IDLE_SHUTDOWN_MS = envMs('FIGMA_AGENT_IDLE_SHUTDOWN_MS', BROKER_IDLE_SHUTDOWN_MS);
const HEARTBEAT_MS = envMs('FIGMA_AGENT_HEARTBEAT_MS', HEARTBEAT_INTERVAL_MS);
const PLUGIN_WAIT_TIMEOUT_MS = envMs('FIGMA_AGENT_PLUGIN_WAIT_MS', PLUGIN_WAIT_MS);
const APP_READINESS_LEASE_MS = envMs('FIGMA_AGENT_APP_READINESS_MS', PLUGIN_PONG_TIMEOUT_MS);
// Idle check cadence scales with the (possibly shrunk) idle window so a 5s test
// override actually fires within a few seconds, not the fixed 60s of production.
const IDLE_CHECK_MS = Math.min(60_000, Math.max(500, Math.floor(IDLE_SHUTDOWN_MS / 3)));

// Commands answered instantly with E_NO_PLUGIN when no plugin is connected —
// never parked in the plugin-wait queue (a status probe must not hang 12s).
const WAIT_EXEMPT = new Set(['STATUS']);

// A running job with no reply within this window is marked failed(E_TIMEOUT) FOR
// REPORTING ONLY — the file's mutation slot stays blocked (the script may still be
// running; the sandbox cannot interrupt a live `eval`, so advancing would deliberately
// recreate the interleaving this whole wave exists to prevent). Margin above the
// hardest real timeout so the watchdog never fires before a legitimate long EXEC_JS
// would have anyway. Env-overridable (same `envMs` knob pattern as the other three
// above) — closing round's daemon harness shrinks this to observe a real watchdog fire
// in a test's own bounded seconds, never a 125s real sleep.
const WATCHDOG_MARGIN_MS = 5_000;
const WATCHDOG_TIMEOUT_MS = envMs('FIGMA_AGENT_WATCHDOG_MS', EXEC_JS_MAX_TIMEOUT_MS + WATCHDOG_MARGIN_MS);

// Broker-restart reconnect visibility (last-plugins.json) — env-overridable via the
// same envMs knob pattern as every other cadence constant above, so a test can shrink
// all three windows to observe a real fire in bounded seconds rather than real minutes.
const LAST_PLUGINS_DEBOUNCE_MS = envMs('FIGMA_AGENT_LAST_PLUGINS_DEBOUNCE_MS', 1_500);
const AWAITING_RECONNECT_WINDOW_MS = envMs('FIGMA_AGENT_AWAITING_RECONNECT_WINDOW_MS', 10 * 60_000);
const AWAITING_RECONNECT_EXPIRY_MS = envMs('FIGMA_AGENT_AWAITING_RECONNECT_EXPIRY_MS', 30 * 60_000);

/** Optional routing pin: only route to a plugin whose fileName matches (case-
 *  insensitive substring). Read per-call so it reflects the broker's env. */
function currentFilter(): string | null {
  const raw = process.env.FIGMA_AGENT_FILE?.trim();
  return raw ? raw : null;
}

/** A plugin advertises the guard it honours; absence means "older bundle, cannot be trusted with --file". */
function pluginSupportsFileGuard(entry: PluginEntry<WebSocket>): boolean {
  const caps = entry.caps ?? entry.scene.caps;
  return Array.isArray(caps) && caps.includes('fileGuard');
}

type TrackedWs = WebSocket & { isAlive?: boolean; openedAt?: number };

/** A request parked until a plugin (re)connects or the wait window elapses. */
interface ParkedRequest {
  id: string;
  from: WebSocket;
  rawText: string;
  deadline: number;
  filter: RouteFilter;
  // Registry-integrity fix round (finding 3): carried through to `admitRequest`'s
  // ADMISSION POINT at flush time — a parked request must teach the binding exactly like
  // a direct one, not silently skip it because a plugin happened to be offline when it
  // was first sent.
  projectDir?: string | undefined;
  cmd?: string | undefined;
  readOnly?: boolean | undefined;
  activity?: string | undefined;
  targetFileKey?: string | undefined;
  requestedTargetFileKey?: string | undefined;
  admissionRevision?: number | undefined;
  admittedAt?: number | undefined;
  targetInstanceId?: string | undefined;
  observedFileKey?: string | null | undefined;
  readinessProbeId?: string | undefined;
  awaitingReadiness?: true | undefined;
}

interface DispatchReservation {
  generation: number;
  targetInstanceId: string;
  targetFileKey: string;
  admissionRevision: number;
  probeId?: string;
  deadline?: number;
}

/**
 * auto-connect slice 3 — the broker-side wrapper around the pure `CoworkWaiterState`
 * (cowork-waiter.ts): the socket/identity bookkeeping the pure module deliberately
 * doesn't own. `targetInstanceId` is resolved ONCE at registration (same as any other
 * command's routing) — a cowork wait watches ONE specific plugin instance's file for
 * its whole duration, never re-resolved mid-wait even if a different file becomes the
 * routing target in the meantime.
 */
interface CoworkWaiterEntry {
  reqId: string;
  from: WebSocket;
  fileIdentity: string;
  fileName: string | null;
  targetInstanceId: string;
  startedAt: number;
  state: CoworkWaiterState;
  /** Set only when the caller's requested `timeoutMs` exceeded COWORK_MAX_TIMEOUT_MS —
   *  same "nothing vanishes silently" disclosure contract as `ambiguousCount`. */
  timeoutCappedMs?: number;
}

interface BrokerState {
  registry: PluginRegistry<WebSocket>; // one slot per connected plugin instance
  cliClients: Set<WebSocket>;
  pending: Map<string, WebSocket>; // request id → CLI client awaiting the reply
  dispatchedTo: Map<string, WebSocket>; // request id → plugin ws (pins chunk streams to ONE plugin)
  waiting: ParkedRequest[]; // requests parked for a not-yet-connected plugin
  lastBusyAt: number;
  // Registry-integrity phase 01 (5.1): fileIdentity → Binding, filled from `bind` (durable
  // markers, loaded at startup) and from a live RequestMsg.projectDir (source: 'request').
  bindIndex: Map<string, Binding>;
  // Every project dir the broker has EVER learned a binding for — mirrors the /tmp cache
  // 1:1, kept in memory so a repeat isn't a disk write every time.
  knownProjectDirs: Set<string>;
  // Concurrency & jobs (backlog 1.1+2.6+4.3) — the job table (outlives the CLI socket)
  // and one per-file FIFO mutation queue, keyed by the SAME file-slug identity chain the
  // routing + registry waves already established (fileIdentity → slugged fileName →
  // 'unknown').
  jobs: JobTable;
  queues: Map<string, QueueState>;
  // Buffered chunk frames for a CLI-originated request not yet fully admitted — keyed by
  // CONNECTION first, then by wire request id (stage-4 fix round, minor 6). Current ids
  // carry a random client namespace, but partially assembled frames are still untrusted:
  // a legacy or malformed client can reuse an id, and a flat `Map<string, ...>` would let
  // their frames merge into one garbled reassembly. Concurrency & jobs §4: a request whose `cmd`/
  // `readOnly` live inside the not-yet-reassembled JSON must not be labelled with a
  // synthetic pseudo-command; it is buffered until `last`, then reassembled and admitted
  // with its REAL envelope. `lastFrameAt` is the abandoned-entry bound (stage-4 fold,
  // phase 02): a CLI that dies mid-send (before `last` arrives) must not leak its buffered
  // frames forever — the park sweeper drops an entry whose last frame is older than one
  // sweep period, reusing the SAME interval rather than a new timer.
  pendingChunks: ChunkBuffers<WebSocket>;
  // Broker-restart reconnect visibility — recently-seen-but-not-yet-reconnected plugins,
  // seeded at startup from last-plugins.json, cleared per-entry on RE-HELLO (by
  // instanceId or fileName), expired wholesale once this broker has been up
  // AWAITING_RECONNECT_EXPIRY_MS. NEVER exposed in `plugins[]` — see last-plugins-log.ts's
  // own Law 1 doc for why this stays a separate top-level `status` field.
  awaitingReconnect: AwaitingReconnectEntry[];
  // auto-connect slice 3 — active `cowork` waits, one entry per outstanding COWORK
  // request. Broker-terminal (never forwarded, never queued) — same precedent as
  // `waiting` above, but fed by EDIT_FEED batches instead of plugin availability.
  coworkWaiters: CoworkWaiterEntry[];
  // Session coverage this broker witnessed per plugin instance (session-tallies.ts):
  // frames the relay lost before it could connect, and capture batches that arrived
  // stamped as replayed. Deliberately NOT on the registry entry — a close deletes that
  // entry, and the relay re-reports only when it has NEW loss to declare, so the tally
  // would be erased by exactly the reconnect it has to survive.
  tallies: SessionTallies;
  dispatchReservations: Map<string, DispatchReservation>;
}

function log(line: string): void {
  try {
    appendFileSync(activeLogFile, `${new Date().toISOString()} [${process.pid}] ${line}\n`);
  } catch { /* logging is best-effort */ }
}

function persistBindCache(projectDirs: readonly string[]): void {
  const result = writeBindCache(projectDirs);
  if (!result.ok) log(`BIND_CACHE write failed (${result.error.code}); restart discovery may require rebinding. Inspect the cache directory and reported filesystem cause.`);
}

function tryBind(port: number, host: string): Promise<WebSocketServer | null> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ host, port });
    wss.once('listening', () => resolve(wss));
    wss.once('error', () => resolve(null)); // EADDRINUSE / EAFNOSUPPORT → skip
  });
}

/**
 * Concurrency & jobs — `ok` lives on the reply ENVELOPE. For a single frame, read it
 * directly; for a chunked reply, reassemble with the SAME `ChunkAssembler` used
 * elsewhere purely to read `ok` — still envelope-level, still never `params`. Used to
 * classify a finished job as `done` vs `failed` without re-deriving anything the reply
 * did not already carry. Malformed/unreadable frames classify as NOT ok (never silently
 * "succeeded").
 */
function replyOk(frames: readonly string[]): boolean {
  if (frames.length === 0) return false;
  if (frames.length === 1) {
    try {
      return (JSON.parse(frames[0]!) as { ok?: unknown }).ok === true;
    } catch {
      return false;
    }
  }
  try {
    const assembler = new ChunkAssembler();
    let complete: unknown;
    for (const frame of frames) {
      const parsed = parseWireMsg(frame);
      if (!parsed || !isChunkMsg(parsed)) return false;
      const done = assembler.accept(parsed);
      if (done) complete = done;
    }
    return complete !== undefined && typeof complete === 'object' && complete !== null &&
      (complete as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

function sendReplyErr(
  ws: WebSocket,
  id: string,
  code: ErrorCode,
  message: string,
  details?: { jobId?: string; recovery?: JobRecovery },
): void {
  const reply: ReplyErr = { id, ok: false, error: { code, message, ...details } };
  try {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
  } catch { /* client already gone */ }
}

/** `sendReplyErr`'s success twin — did not exist before concurrency & jobs (backlog
 *  1.1+2.6+4.3); the `JOB` command is the first broker-terminal request that needs to
 *  answer OK directly (PROJECT_BIND rolled its own `sendWireMsg` call inline). */
function sendReplyOk(ws: WebSocket, id: string, result: unknown): void {
  const reply: ReplyOk = { id, ok: true, result };
  try {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
  } catch { /* client already gone */ }
}

/**
 * The audit line for every force-release (allowed-wedged or `--force` override) — pure
 * string construction, exported so the "audit log names the requester" invariant is
 * unit-testable without a live broker. Never silent: `activity` is the label the JOB
 * command's own request carried, falling back to an explicit "unlabeled request" rather
 * than omitting the requester entirely when a caller didn't set one.
 */
export function buildForceReleaseAuditLine(
  jobId: string, cmd: string, fileSlug: string, override: boolean, activity: string | undefined,
  priorState?: JobInfo['state'],
): string {
  const requester = activity ?? 'unlabeled request';
  return `job ${jobId} (${cmd})${priorState ? ` [${priorState}]` : ''} force-released${override ? ' via --force override' : ''} — requested by "${requester}" — "${fileSlug}"'s mutation slot freed; any later reply from that script is discarded`;
}

/** A FIFO slot owner that has not sent is cancelled, never force-released. */
export function reservedForceReleaseReason(
  jobId: string, state: JobInfo['state'], slotOwnerId: string | null,
): string | null {
  return state === 'queued' && slotOwnerId === jobId
    ? `job '${jobId}' is queued and has not been dispatched; use: figma-agent job ${jobId} --cancel`
    : null;
}

/** Capture stamps this broker had to refuse since it started (a plugin clock running
 *  ahead, or a malformed frame). Logged with the running total on every refusal, same
 *  shape as errorLogAppendFailures below — a repeatedly-skewed plugin is visible as a
 *  trend rather than one easy-to-miss line. */
let capturedAtRejected = 0;

/**
 * The timestamp to file a capture batch under: the plugin's own `capturedAt` when it
 * carries a trustworthy one (a batch replayed out of the relay's pre-connect buffer),
 * else this broker's append time (an older plugin bundle, or a live batch). A stamp
 * present but out of range is refused and COUNTED — an edit parked in the future would
 * never surface in `changes --since` again.
 */
function captureTimestamp(kind: string, data: Record<string, unknown>): number {
  const { ts, rejected } = readCapturedAt(data, Date.now());
  if (rejected) {
    capturedAtRejected += 1;
    log(`${kind}: capturedAt refused (${capturedAtRejected} total) — filed at broker time instead`);
  }
  return ts;
}

/**
 * Extract a DOC_CHANGE batch's fields and append every frame to the change log.
 * Best-effort: malformed data or an fs error is swallowed (logged) — capture must
 * never break the relay. `ts` is the batch's capture time (see captureTimestamp).
 */
function appendDocChange(changesPath: string, data: Record<string, unknown>): void {
  try {
    const changes = Array.isArray(data.changes) ? (data.changes as ComponentChange[]) : [];
    if (changes.length === 0) return;
    const page = typeof data.page === 'string' ? data.page : '';
    const fileKey = typeof data.fileKey === 'string' ? data.fileKey : null;
    // Registry-integrity phase 03, §1: carried through so a Figma-Free file (fileKey
    // null) still has a second rung on the identity chain instead of collapsing to
    // 'unknown'. Optional — an older plugin bundle omitting it degrades to today's shape.
    const fileName = typeof data.fileName === 'string' ? data.fileName : undefined;
    const written = appendChangeFrames(
      changesPath,
      changes,
      { page, fileKey, ...(fileName !== undefined ? { fileName } : {}) },
      captureTimestamp('DOC_CHANGE', data),
    );
    if (written > 0) {
      const replayNote = readReplayed(data) ? ` — replayed ${written} frame(s) captured while no broker was reachable` : '';
      log(`DOC_CHANGE: appended ${written} change frame(s) → ${changesPath}${replayNote}`);
    }
  } catch (err) {
    log(`DOC_CHANGE append failed: ${(err as Error).message}`);
  }
}

/**
 * Owner-edit change feed (wave 4.4 P1): append the plugin's widened, actor-labelled
 * batch to its OWN per-file feed — never figma.changes.jsonl (spec A6). Best-effort,
 * same contract as appendDocChange: a log failure must never disrupt the relay.
 *
 * Backlog 5.7 fold-in: `path` is now resolved by the CALLER (same shape as
 * `appendDocChange`'s `changesPath`) via the SAME binding-index routing DOC_CHANGE
 * already uses — bound → the project's own `design/changes/<identity>.jsonl`; unbound →
 * staged, migrated in once a bind resolves this identity (`handleProjectBind`). This
 * function no longer resolves the broker's own cwd-derived path itself.
 */
function appendEditFeed(path: string, data: Record<string, unknown>): void {
  try {
    const edits = Array.isArray(data.edits) ? (data.edits as EditInput[]) : [];
    if (edits.length === 0) return;
    const fileKey = typeof data.fileKey === 'string' ? data.fileKey : null;
    const fileName = typeof data.fileName === 'string' ? data.fileName : null;
    const source: EditSource = data.source === 'gapfill' ? 'gapfill' : 'live';
    // A replayed batch keeps the `source` it was captured with (it really was a live
    // edit when it happened); `replayed` is the separate, explicit fact that it reached
    // this broker late, and it rides every frame so a reader of the feed can tell.
    const replayed = readReplayed(data);
    const { written, droppedInvalid } = appendEditFrames(
      path, edits, { fileKey, fileName: fileName ?? '', source, replayed }, captureTimestamp('EDIT_FEED', data),
    );
    // droppedInvalid is logged even at 0 alongside a non-zero write, and always when
    // itself non-zero, so a malformed batch never disappears silently (post-review fix).
    if (written > 0 || droppedInvalid > 0) {
      const replayNote = replayed ? ` — replayed ${written} frame(s) captured while no broker was reachable` : '';
      log(`EDIT_FEED: appended ${written} edit frame(s), dropped ${droppedInvalid} invalid → ${path}${replayNote}`);
    }
  } catch (err) {
    log(`EDIT_FEED append failed: ${(err as Error).message}`);
  }
}

/**
 * Count a capture batch that arrived stamped as replayed, against the instance that sent
 * it. Every edit in it still lands in the feed, dated to when it was captured — what this
 * counts is the window in which the live view could not account for those edits, so
 * `figma-agent status` can say so instead of an agent inferring it from feed timestamps.
 *
 * Called from the EDIT_FEED branch ONLY, and that branch misses nothing. A capture batch
 * can travel as TWO frames (document-change-capture.ts posts a DOC_CHANGE and an
 * EDIT_FEED, both stamped `replayed`), and EDIT_FEED is the SUPERSET of the two: the
 * DOC_CHANGE list is component-scoped (its rows are pushed only when the changed node
 * resolves to a component), while the widened edit list is pushed for every change in the
 * batch. So a DOC_CHANGE never travels without an EDIT_FEED beside it, and counting both
 * branches would report every component batch twice. Proven in
 * tests/document-change-capture.test.ts, not assumed.
 *
 * An EMPTY replayed batch is not counted: there was no edit to have missed.
 */
function countReplayedBatch(
  tallies: SessionTallies, instanceId: string | undefined, data: Record<string, unknown>,
): void {
  if (instanceId === undefined || !readReplayed(data)) return;
  const edits = data.edits;
  if (!Array.isArray(edits) || edits.length === 0) return;
  tallies.countReplayedBatch(instanceId);
}

/** Count of `appendErrorLog` failures since the broker started — logged alongside every
 *  failure (not just the latest one) so a repeatedly-failing write (e.g. a read-only
 *  design/ dir) is visible as a trend, not a single easy-to-miss line. */
let errorLogAppendFailures = 0;

/**
 * Append one relayed `ReplyErr` to the error log (backlog 4.6). Best-effort, same
 * contract as appendDocChange/appendEditFeed: a log failure must never disrupt the
 * relay. Still a pure relay — this reads the reply envelope the broker already parsed
 * (`isReplyMsg`), never `cmd`/`params` semantics; `cmd`/`activity` on the envelope are
 * values ui-relay.ts already had and chose to echo back, not something the broker
 * derives or interprets for a routing decision.
 */
function appendErrorLog(errorsPath: string, reply: ReplyErr, fallbackFileName: string | null): void {
  try {
    const frame = buildErrorLogFrame(reply, fallbackFileName, Date.now());
    appendErrorFrame(errorsPath, frame);
  } catch (err) {
    errorLogAppendFailures += 1;
    log(`ERROR_LOG append failed (${errorLogAppendFailures} total): ${(err as Error).message}`);
  }
}

/** Count of `appendContentionLog` failures since the broker started — same shape as
 *  `errorLogAppendFailures`, logged alongside every failure so a repeatedly-failing write
 *  is visible as a trend, not a single easy-to-miss line. */
let contentionLogAppendFailures = 0;

/**
 * Write-through one finished job's `queuedMs` into its file's durable contention counter
 * (contention-log.ts) — best-effort, same contract as appendErrorLog/appendEditFeed: a
 * log failure must never disrupt the relay. `job-table.ts` only stamps `queuedMs` in
 * `markRunning` (a mutating job that actually got dispatched) and `cancelQueued` (one
 * cancelled while still queued); a job that fails straight out of the queue without
 * either (its pinned plugin vanished before it ever ran) carries no `queuedMs` at all —
 * `undefined` here means exactly that, nothing to add, never a bug to paper over.
 */
function appendContentionLog(path: string, fileSlug: string, queuedMs: number | undefined, now: number): void {
  if (queuedMs === undefined) return;
  try {
    addQueuedContention(path, fileSlug, queuedMs, now);
  } catch (err) {
    contentionLogAppendFailures += 1;
    log(`CONTENTION_LOG append failed (${contentionLogAppendFailures} total): ${(err as Error).message}`);
  }
}

/**
 * Closing round (daemon harness ruling) — every field defaults to today's real behaviour
 * (the shared /tmp advertisement file, the real 9410-9419 port range, `process.exit`, the
 * shared /tmp log file). The ONLY caller that ever overrides these is the in-process
 * daemon harness (tests/broker-daemon-harness.test.ts): a tmpdir advertisement path,
 * `ports: [0]` (an OS-assigned ephemeral bind, so a test broker never fights over — or
 * clobbers — a real one), an `exit` stub that throws a sentinel instead of killing the
 * test runner, and a scratch `logFile` so a test broker never appends to the real
 * /tmp/figma-agent-broker.log a live dev session shares. Production callers
 * (figma-agent.ts's `__broker` entry) pass no options at all.
 */
export interface BrokerDaemonOptions {
  advertisePath?: string;
  mutationGatePath?: string;
  ports?: readonly number[];
  exit?: (code: number) => never;
  logFile?: string;
  /** Optional in-process diagnostics. No observer means no snapshot work. */
  resourceObserver?: BrokerResourceObserver;
}

function defaultPortRange(): number[] {
  const out: number[] = [];
  for (let p = PORT_RANGE_START; p <= PORT_RANGE_END; p++) out.push(p);
  return out;
}

export async function runBrokerDaemon(options?: BrokerDaemonOptions): Promise<void> {
  const advertisePath = options?.advertisePath ?? BROKER_FILE;
  const mutationGate = new MutationAdmissionGate(options?.mutationGatePath ?? mutationGatePathFor(advertisePath));
  const ports = options?.ports ?? defaultPortRange();
  const exit: (code: number) => never = options?.exit ?? ((code: number): never => process.exit(code));
  // Resolved BEFORE any `log()` call below — a harness-spawned broker must never
  // append to the real /tmp log a live dev session shares.
  activeLogFile = options?.logFile ?? LOG_FILE;

  // Refuse to double-start when a live same-or-newer broker already advertises.
  const existing = readAdvertisement(advertisePath);
  if (existing && existing.pid !== process.pid && isPidAlive(existing.pid) &&
      existing.protocolV === PROTOCOL_VERSION && existing.buildMtime >= selfBuildMtime() - 1) {
    log(`another broker (pid ${existing.pid}) already live — exiting`);
    exit(0);
  }

  let wss: WebSocketServer | null = null;
  let port = 0;
  for (const p of ports) {
    if (wss) break;
    const bound = await tryBind(p, LOOPBACK_HOST);
    if (bound) {
      wss = bound;
      // `.address()` gives back the REAL bound port even for an ephemeral (0) request —
      // `p` itself would stay 0 and every downstream connect/advertise would be wrong.
      const addr = bound.address();
      port = typeof addr === 'object' && addr !== null ? addr.port : p;
    }
  }
  if (!wss) {
    log(`no free port in ${ports.join(',')} — exiting`);
    exit(1);
  }
  // Also bind the IPv6 loopback on the same port: Figma's Chromium may resolve
  // `localhost` to ::1 first, which an IPv4-only listener silently refuses.
  const wss6 = await tryBind(port, '::1');
  if (!wss6) log('IPv6 loopback (::1) bind unavailable — IPv4 only');

  const startedAt = Date.now();
  // Registry-integrity phase 01: rebuild the binding index from the /tmp restart-survival
  // cache + each survivor project's own marker, then immediately rewrite the cache with
  // only the dirs that still look like projects — a stale entry is dropped, never trusted.
  const { index: bindIndex, usableDirs } = loadBindIndex();
  persistBindCache(usableDirs);

  // One-time startup migration (issue #7 / backlog 5.6 ruling: migrate, never silently
  // orphan) — anything staged under the OLD cwd-relative unbound root, from a broker
  // that ran before this fix, must not be abandoned by the very change that fixes
  // cwd-misattribution for good; that would betray this wave's own thesis. Runs BEFORE
  // the WS server accepts any connection (below), so no live DOC_CHANGE/EDIT_FEED write
  // can race it. Guarded by a breadcrumb under the NEW root so a broker that already
  // ran this once doesn't pay a readdir cost on every future restart.
  //
  // Stage-4 fix (reviewer finding 1) — START-AND-DEFER, with loud visibility, never
  // ABORT: this is a best-effort move of already-safe, already-retryable UNBOUND staging
  // data (copy-before-delete in migrateStagedChanges), not a reason to keep the whole
  // relay from ever accepting a connection. A readdir/append/mkdir failure here (a full
  // or unwritable /tmp) is caught, logged clearly, and the breadcrumb is deliberately
  // NOT written — the next restart retries. `legacyMigrationDeferred` is surfaced in
  // BROKER_HELLO/status (same "discarded thing gets a machine-readable counter" pattern
  // as `senderMismatchCount`, backlog 2.10/issue #15) so an operator can't miss that
  // unbound data is still stuck, even though the broker itself came up fine.
  let legacyMigrationDeferred = false;
  const legacyMigratedMarker = join(unboundStagingRoot(), '.legacy-migrated');
  if (!existsSync(legacyMigratedMarker)) {
    try {
      const migratedLegacyChangeFiles = migrateLegacyUnboundChanges();
      const migratedLegacyEditFiles = migrateLegacyUnboundEdits();
      if (migratedLegacyChangeFiles > 0 || migratedLegacyEditFiles > 0) {
        log(`legacy unbound staging migrated to the new root: ${migratedLegacyChangeFiles} change file(s), ${migratedLegacyEditFiles} edit file(s)`);
      }
      mkdirSync(unboundStagingRoot(), { recursive: true });
      writeFileSync(legacyMigratedMarker, JSON.stringify({ at: Date.now() }), 'utf8');
    } catch (err) {
      legacyMigrationDeferred = true;
      log(`LEGACY UNBOUND STAGING MIGRATION FAILED, deferred to next restart (data untouched, not lost): ${(err as Error).message}`);
    }
  }

  // Broker-restart reconnect visibility — same dir as the advertisement file (broker-
  // instance state, cwd-independent, never a project's `design/` dir). Seeded once, at
  // startup, from whatever the PREVIOUS broker incarnation last persisted; a missing or
  // corrupt file degrades to "nothing awaiting" (readLastPlugins's own contract).
  const lastPluginsPath = lastPluginsPathFor(advertisePath);
  const initialAwaitingReconnect = filterAwaitingReconnect(
    readLastPlugins(lastPluginsPath), startedAt, AWAITING_RECONNECT_WINDOW_MS,
  );

  const st: BrokerState = {
    registry: new PluginRegistry<WebSocket>(), cliClients: new Set(), pending: new Map(),
    dispatchedTo: new Map(), waiting: [], lastBusyAt: Date.now(),
    bindIndex, knownProjectDirs: new Set(usableDirs),
    jobs: new JobTable(), queues: new Map(), pendingChunks: new Map(),
    awaitingReconnect: initialAwaitingReconnect,
    coworkWaiters: [], dispatchReservations: new Map(),
    tallies: createSessionTallies({
      onEvict: (instanceId, tally) => log(
        `session tally evicted for [${instanceId}] (cap reached): `
        + `${tally.relayDroppedFrames} relay-dropped frame(s), ${tally.replayedBatches} replayed batch(es)`,
      ),
    }),
  };

  // Plugin-disconnect record — one JSONL line per plugin socket close, beside the
  // advertisement. The socket map (set on PLUGIN_HELLO) is the gate, not
  // `registry.getByWs`: a re-HELLO repoints the registry entry at the NEW socket, so a
  // superseded orphan would otherwise look exactly like a CLI and go unrecorded. A socket
  // leaves the map once its record is written, so shutdown + the later close never
  // record it twice.
  const disconnectLogPath = disconnectLogPathFor(advertisePath);
  const reconcileLeaseDir = reconcileLeaseDirFor(advertisePath);
  const pluginSockets = new WeakMap<WebSocket, PluginSocketInfo>();
  const brokerCloseCause = new WeakMap<WebSocket, DisconnectClosedBy>();
  let recentDisconnects: DisconnectRecord[] = [];
  let disconnectLogAppendFailures = 0;
  let disconnectLogReadFailures = 0;
  try {
    const seeded = readDisconnectTail(disconnectLogPath);
    recentDisconnects = seeded.records;
    disconnectLogReadFailures += seeded.readFailures;
    if (seeded.records.length > 0 || seeded.skipped > 0 || seeded.readFailures > 0) {
      log(`DISCONNECT_LOG seeded ${seeded.records.length} record(s), skipped ${seeded.skipped} malformed`);
    }
  } catch (err) {
    disconnectLogReadFailures += 1;
    log(`DISCONNECT_LOG seed read failed: ${(err as Error).message}`);
  }
  const livenessOf = (entry: PluginEntry<WebSocket>): PluginLiveness => ({
    fileName: (entry.scene.fileName as string | undefined) ?? null,
    fileKey: (entry.scene.fileKey as string | null | undefined) ?? null,
    lastSeenAt: entry.lastSeenAt,
    lastAppFrameAt: entry.lastAppFrameAt,
  });
  /** Build the record from live state — call BEFORE any close cleanup removes the
   *  socket's jobs or registry entry — then append it synchronously. Never throws. */
  const recordPluginClose = (
    ws: WebSocket, closedBy: DisconnectClosedBy, closeCode: number | null, closeReason: string | Buffer | undefined,
  ): void => {
    const info = pluginSockets.get(ws);
    if (info === undefined) return;
    pluginSockets.delete(ws);
    let record: DisconnectRecord;
    try {
      const entry = st.registry.getByInstanceId(info.instanceId);
      const inFlightJobs = [];
      for (const [requestId, target] of st.dispatchedTo) {
        if (target !== ws) continue;
        const job = st.jobs.byRequestId(requestId);
        if (job) inFlightJobs.push(job);
      }
      const queueDepthByFile: Record<string, number> = {};
      for (const [fileSlug, q] of st.queues) {
        if (q.running !== null || q.waiting.length > 0) queueDepthByFile[fileSlug] = q.waiting.length;
      }
      const effectiveClosedBy = info.superseded ? 'broker-superseded' : closedBy;
      record = buildDisconnectRecord({
        now: Date.now(), info, liveEntry: entry?.ws === ws ? livenessOf(entry) : null,
        closedBy: effectiveClosedBy, closeCode, closeReason, inFlightJobs, queueDepthByFile,
        ...(info.superseded ? { superseded: true } : {}),
      });
    } catch (err) {
      disconnectLogAppendFailures += 1;
      log(`DISCONNECT_LOG record build failed (${disconnectLogAppendFailures} total): ${(err as Error).message}`);
      return;
    }
    recentDisconnects = pushDisconnectRing(recentDisconnects, record);
    try {
      appendDisconnectRecord(disconnectLogPath, record);
    } catch (err) {
      disconnectLogAppendFailures += 1;
      log(`DISCONNECT_LOG append failed (${disconnectLogAppendFailures} total): ${(err as Error).message}`);
      return;
    }
    try { rotateDisconnectLog(disconnectLogPath); } catch (err) { log(`DISCONNECT_LOG rotation failed: ${(err as Error).message}`); }
  };

  let resourceObserverTeardown: (() => void) | null = null;
  if (options?.resourceObserver) {
    try {
      const teardown = options.resourceObserver(() => collectBrokerResourceSnapshot({
        pendingChunks: st.pendingChunks,
        parkedRequestFrames: st.waiting.map((request) => request.rawText),
        jobTable: st.jobs.resourceSnapshot(),
        queues: st.queues,
        pendingRequestReferenceCount: st.pending.size,
        dispatchedRequestReferenceCount: st.dispatchedTo.size,
        dispatchReservationReferenceCount: st.dispatchReservations.size,
      }));
      if (typeof teardown === 'function') resourceObserverTeardown = teardown;
    } catch (error) {
      // Startup has not installed its ordinary shutdown handlers or published an advertisement.
      const listeners = wss6 ? [wss, wss6] : [wss];
      const closed = await Promise.allSettled(listeners.map((server) => new Promise<void>((resolve, reject) => {
        for (const client of server.clients) client.terminate();
        server.close((closeError) => closeError ? reject(closeError) : resolve());
      })));
      const failures = closed.filter((result) => result.status === 'rejected').length;
      if (failures > 0) log(`observer startup cleanup failed for ${failures} listener(s); inspect the broker process before retrying`);
      throw error;
    }
  }
  // Sweep leftover `${advertisePath}.<pid>.tmp` files from a prior instance's hard
  // kill (SIGKILL between the temp write and the rename never runs its own cleanup)
  // BEFORE writing our own — startup only, not the heartbeat tick, since this lists
  // the directory.
  const orphanedTempFiles = cleanupOrphanedAdvertisementTempFiles(advertisePath);
  if (orphanedTempFiles > 0) log(`swept ${orphanedTempFiles} orphaned advertisement temp file(s)`);
  writeAdvertisement(port, startedAt, advertisePath);
  // Self-heal guard (heartbeat self-heal, issue #5): true while this process is the
  // rightful owner of `advertisePath`. The refresh interval below re-advertises if the
  // file vanishes out from under a still-alive broker (disk cleaner, another tool's
  // stale-file sweep, accidental `rm`) — but ONLY while this flag is true. `shutdown()`
  // flips it false BEFORE unlinking, so a broker that has decided to exit can never have
  // a later tick of its own refresh interval resurrect the file it just deliberately
  // removed. Scoped to this daemon run, not derived from the filesystem — the
  // filesystem is exactly the state a resurrection would be repairing.
  let ownsAdvertisement = true;
  log(`broker listening on ${LOOPBACK_HOST}:${port}${wss6 ? ' + [::1]:' + port : ''} (${bindIndex.size} project binding(s) loaded)`);

  // Sender-verification counter (backlog 2.10) — how many reply frames `routeFromPlugin`
  // discarded because the sending socket's plugin instance did not match the job's
  // `targetInstanceId`. Logged for visibility ("nothing vanishes silently"); scoped to
  // this daemon run (a closure local, not module-level) so it never leaks across daemon
  // instances started back-to-back within the same test process.
  let senderMismatchCount = 0;
  let dispatchGeneration = 0;
  let readinessProbeCounter = 0;

  // Live-sync idle-commit (spec 004 P4): the idle window sent to each plugin, and a
  // debounce so a double-click never launches two overlapping `ui figma reconcile
  // --apply` processes.
  const idleMs = readIdleMs();
  let syncInFlight = false;
  let activeReconcileHandle: ReconcileApplyHandle | null = null;

  // Target pin (#35 P2): the panel's "Target this plugin" button routes here — a
  // deliberate human act, ranked above the env pin and recency but below a per-request
  // `--instance`/`--file` (see route-filter.ts). RUNTIME-ONLY (never persisted, never
  // survives a broker restart, like every other piece of `st`) and cleared the moment its
  // instance disconnects (`handleClose`) — a pin must never keep pointing at a dead plugin.
  let targetInstancePin: string | null = null;

  /** Send one unsolicited EventMsg to a single socket (best-effort). */
  const sendEvent = (ws: WebSocket, type: EventMsg['type'], data: Record<string, unknown>): void => {
    try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, data } satisfies EventMsg)); }
    catch { /* socket already gone */ }
  };

  /**
   * The JOB_STATE event payload. `announcesRunning` tells the requester this broker also
   * sends `running` at dispatch, so the CLI may start its run budget then; an older CLI
   * just records the event as its last-seen job. Event-only on purpose: `toJobInfo` also
   * feeds job polls, `job --list` and `status`, which keep their shape.
   */
  const jobStateEvent = (job: JobRecord, blockedBy?: string): Record<string, unknown> => ({
    ...toJobInfo(job),
    announcesRunning: true,
    ...(blockedBy !== undefined ? { blockedBy } : {}),
  });

  /** The job holding `fileSlug`'s slot after the watchdog failed it (it stays until an
   *  audited `job <id> --force-release`), or undefined when the head is live or absent. */
  const heldHeadOf = (fileSlug: string): string | undefined => {
    const head = st.queues.get(fileSlug)?.running;
    if (head === null || head === undefined) return undefined;
    const rec = st.jobs.byId(head);
    return rec !== 'unknown' && rec !== 'expired' && rec.retentionHeld === true ? head : undefined;
  };

  // Broker-restart reconnect visibility — how many `writeLastPluginsAtomic` failures
  // since this broker started, same "discarded thing gets a machine-readable counter"
  // contract as errorLogAppendFailures/contentionLogAppendFailures above.
  let lastPluginsAppendFailures = 0;
  let lastPluginsDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Debounced write of the CURRENT live plugin set (register / disconnect / scene
   * update all call this) — never on a shutdown hook, since the broker can be SIGKILL'd
   * before any hook runs. Resetting the timer on every call (standard debounce) is what
   * keeps the on-disk snapshot at most one `LAST_PLUGINS_DEBOUNCE_MS` window stale, per
   * the spec's own flush requirement. Best-effort: a write failure is counted and
   * logged, never a silent drop, and never disrupts the relay.
   */
  const schedulePluginSetPersist = (): void => {
    if (lastPluginsDebounceTimer) clearTimeout(lastPluginsDebounceTimer);
    lastPluginsDebounceTimer = setTimeout(() => {
      lastPluginsDebounceTimer = null;
      const records: LastPluginRecord[] = st.registry.liveEntries().map((e) => ({
        instanceId: e.instanceId,
        fileName: (e.scene.fileName as string | undefined) ?? null,
        lastSeenAt: e.lastSeenAt,
      }));
      try {
        writeLastPluginsAtomic(lastPluginsPath, records);
      } catch (err) {
        lastPluginsAppendFailures += 1;
        log(`LAST_PLUGINS write failed (${lastPluginsAppendFailures} total): ${(err as Error).message}`);
      }
    }, LAST_PLUGINS_DEBOUNCE_MS);
  };

  // PEERS (panel IA v2): the target is RECENCY-based, so registration and disconnection
  // are not the only things that move it — a scene update or a reply landing both bump
  // `lastActiveAt` too. Broadcasting only on register/remove would leave a panel claiming
  // "command target" after the target has actually moved. De-duplicated by signature so a
  // busy command stream does not spam the socket.
  let lastPeersSig = '';
  const broadcastPeers = (): void => {
    // #35 P2: a LIVE pin outranks recency for `isActiveTarget` too — the panel's whole
    // point is telling the owner "commands go here because you pinned it", not the
    // ordinary recency story. A pin whose instance already vanished (about to be cleared
    // by `handleClose`, or a stale read racing that clear) is never treated as live here.
    const pinnedEntry = targetInstancePin !== null ? st.registry.getByInstanceId(targetInstancePin) : null;
    const pinnedLive = pinnedEntry && pinnedEntry.ws.readyState === WebSocket.OPEN ? pinnedEntry : null;
    const target = pinnedLive ?? st.registry.selectTarget(currentFilter());
    const entries = st.registry.liveEntries();
    const sig = `${entries.length}|${target?.instanceId ?? ''}|${pinnedLive?.instanceId ?? ''}`;
    if (sig === lastPeersSig) return; // nothing a panel would render differently
    lastPeersSig = sig;
    for (const entry of entries) {
      sendEvent(entry.ws, 'PEERS', {
        count: entries.length,
        isActiveTarget: target?.instanceId === entry.instanceId,
        pinned: pinnedLive?.instanceId === entry.instanceId,
      });
    }
  };

  // SYNC_REQUEST → run the deterministic kernel apply, then report SYNC_RESULT back to
  // the requesting plugin. Registry-write logic stays in `ui` (Art I) — the broker only
  // spawns it. Debounced: a click mid-apply is ignored (the panel just waits).
  //
  // Registry-integrity phase 01 (5.1), §3: the project comes from the FILE that triggered
  // this sync (this plugin's own scene), never the broker's spawn cwd. Unbound → refuse
  // loudly instead of guessing — applying into the wrong project silently corrupts a
  // registry, which is worse than not applying at all. The feed keeps accruing either way.
  const handleSyncRequest = (ws: WebSocket): void => {
    if (syncInFlight) { sendEvent(ws, 'SYNC_RESULT', { ok: false, summary: 'a sync is already running' }); return; }
    const scene = st.registry.getByWs(ws)?.scene;
    const fileName = (scene?.fileName as string | undefined) ?? null;
    const fileKey = (scene?.fileKey as string | null | undefined) ?? null;
    const slug = fileIdentity(fileKey, fileName);
    const bound = resolveProjectDir(slug, st.bindIndex);
    if (bound === null) {
      const label = fileName ?? '(unnamed file)';
      const summary = `No project bound for "${label}" — run: figma-agent bind --file "${label}" --dir <project>`;
      log(`SYNC_REQUEST refused — unbound: ${label}`);
      // Fix round (finding 2): a stable `code` (E_UNBOUND), not an ad-hoc boolean — one
      // canonical signal the panel's state machine (and any future consumer) matches on.
      sendEvent(ws, 'SYNC_RESULT', { ok: false, code: 'E_UNBOUND', fileName: label, summary });
      return;
    }
    syncInFlight = true;
    log(`SYNC_REQUEST → spawning: ui figma reconcile --apply --file-slug ${slug} --dir ${bound}`);
    // Registry-integrity phase 03 (5.2), §2 — `slug` narrows the kernel calls to THIS
    // file's own targets in a change-log the project may share with another file; `fileName`
    // (nullable → undefined) pins the live scan back to the SAME plugin instance.
    activeReconcileHandle = spawnReconcileApply(
      bound,
      slug,
      fileName ?? undefined,
      (r) => {
        if (r.childExited === false) {
          log(`sync lane HELD — reconcile child not confirmed dead: ${r.summary}`);
        } else {
          syncInFlight = false;
          activeReconcileHandle = null;
        }
        log(`SYNC_RESULT ok=${r.ok} — ${r.summary}`);
        sendEvent(ws, 'SYNC_RESULT', { ...r });
      },
      { leaseDir: reconcileLeaseDir, log },
    );
  };

  // The 5 daemon-lifetime setInterval timers (heartbeat/zombie-watchdog, park-sweep, job
  // watchdog, advertise-refresh, idle-check) are ASSIGNED further down, where each
  // `setInterval(...)` call actually happens — declared here, next to `shutdown()`,
  // same `let ... | null` shape as `lastPluginsDebounceTimer` a few lines above, so
  // `shutdown()` can reference and null-check them without a temporal-dead-zone hazard:
  // referencing a `const` declared ~1100 lines below this closure would throw
  // `ReferenceError` on any call path that could reach `shutdown()` before that later
  // code runs. Nothing reaches it that way today (the whole synchronous setup body always
  // completes before any socket callback fires), but that safety was an unwritten
  // invariant an `await` added anywhere in between would have silently broken.
  let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  let parkSweepInterval: ReturnType<typeof setInterval> | null = null;
  let watchdogInterval: ReturnType<typeof setInterval> | null = null;
  let advertiseRefreshInterval: ReturnType<typeof setInterval> | null = null;
  let idleCheckInterval: ReturnType<typeof setInterval> | null = null;

  function onSigterm(): void { shutdown(0, 'SIGTERM'); }
  function onSigint(): void { shutdown(0, 'SIGINT'); }
  function onUncaughtException(err: Error): void {
    log(`uncaughtException: ${err.stack ?? err.message}`);
  }

  const shutdown = (code: number, reason: string): never => {
    log(`shutdown (${reason})`);
    if (activeReconcileHandle) {
      try {
        activeReconcileHandle.cancelForShutdown(reason);
      } catch (err) {
        log(`reconcile shutdown cancellation failed: ${(err as Error).message}`);
      }
      activeReconcileHandle = null;
    }
    // Every still-connected plugin drops with this process: record each one now,
    // synchronously, because `exit()` below never returns to run their close handlers.
    for (const server of wss6 ? [wss, wss6] : [wss]) {
      for (const client of server?.clients ?? []) recordPluginClose(client, 'broker-shutdown', null, reason);
    }
    const teardown = resourceObserverTeardown;
    resourceObserverTeardown = null;
    if (teardown) {
      try { teardown(); } catch (err) { log(`resource observer teardown failed: ${(err as Error).message}`); }
    }
    // Drop ownership BEFORE unlinking — a refresh-interval tick racing this shutdown
    // (the `exit` stub in tests throws rather than truly halting the process, so later
    // ticks are reachable) must see `ownsAdvertisement === false` and skip re-writing
    // the file this call is about to deliberately remove.
    ownsAdvertisement = false;
    // A clean exit does not flush a pending debounced persist — an abrupt SIGKILL never
    // could either, and the whole design tolerates losing at most one debounce window
    // (see schedulePluginSetPersist's own doc); this only stops the timer from keeping a
    // test's `exit` stub (which throws rather than truly halting) reachable afterward.
    if (lastPluginsDebounceTimer) { clearTimeout(lastPluginsDebounceTimer); lastPluginsDebounceTimer = null; }
    // These used to outlive `shutdown()` in every environment where `exit()` doesn't
    // truly halt the process: a real `node <bin> __broker` normally dies via
    // `process.exit()`, which kills every timer anyway, so this was invisible in
    // production. The test harness's `exit` stub THROWS instead (so the vitest worker
    // survives), which is exactly the environment where these clears matter — a whole
    // file's worth of tests each starting a broker left every earlier test's intervals
    // ticking in the SAME process, degrading event-loop timing for every later test.
    // A no-op either way in real production use, since `process.exit()` immediately
    // after would have cleared them anyway.
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    if (parkSweepInterval) clearInterval(parkSweepInterval);
    if (watchdogInterval) clearInterval(watchdogInterval);
    if (advertiseRefreshInterval) clearInterval(advertiseRefreshInterval);
    if (idleCheckInterval) clearInterval(idleCheckInterval);
    process.off('SIGTERM', onSigterm);
    process.off('SIGINT', onSigint);
    process.off('uncaughtException', onUncaughtException);
    try {
      // Only remove the advertisement if it is still ours (a newer broker may own it).
      const ad = JSON.parse(readFileSync(advertisePath, 'utf8')) as BrokerAdvertisement;
      if (ad.pid === process.pid) unlinkSync(advertisePath);
    } catch { /* already gone */ }
    try { wss?.close(); } catch { /* ignore */ }
    try { wss6?.close(); } catch { /* ignore */ }
    exit(code);
  };

  const broadcastToClients = (text: string): void => {
    for (const client of st.cliClients) {
      try { if (client.readyState === WebSocket.OPEN) client.send(text); }
      catch { /* skip dead client */ }
    }
  };

  // Registry-integrity phase 01 (5.1), §2: "bind must index both aliases." A bind made
  // while the named file was NOT connected records the slug alone (`pendingKey: true`);
  // the first FILE_INFO whose scene matches that slug fills in the real fileKey — both in
  // the live index (so lookup-by-key starts working immediately) and in the project's own
  // durable marker (so a restart doesn't lose the promotion). No-op when nothing is pending.
  //
  // Fix round (finding 4, part 1 — alias asymmetry): the guard used to bail whenever
  // `fileKey` had ANY entry, including a weaker `source: 'request'` alias left over from
  // an earlier unbound interaction with this same file. An explicit bind must ALWAYS win
  // over that — "explicit > implicit, always" — so the only reason to skip is that this
  // EXACT promotion (same projectDir, source:'bind') already happened.
  const promotePendingBind = (ws: WebSocket): void => {
    const scene = st.registry.getByWs(ws)?.scene;
    const fileName = scene?.fileName as string | undefined;
    const fileKey = scene?.fileKey as string | null | undefined;
    if (!fileName || !fileKey) return;
    const slug = fileIdentity(null, fileName);
    const existing = st.bindIndex.get(slug);
    if (!existing || existing.source !== 'bind') return; // only promote an EXPLICIT bind's slug
    const target: Binding = { projectDir: existing.projectDir, source: 'bind', at: existing.at };
    if (!needsAliasPromotion(st.bindIndex.get(fileKey), target)) return; // already promoted, no-op
    recordBinding(st.bindIndex, fileKey, target);
    // Stage-4 fix round (M2) — from THIS moment, every future EDIT_FEED batch resolves via
    // `fileIdentity(fileKey, fileName)` = fileKey (not the name-slug used before this
    // promotion), so the feed would otherwise SPLIT across `<slug>.jsonl` (earlier
    // batches) and `<fileKey>.jsonl` (later ones) forever. Merge the name-slug feed
    // forward into the fileKey feed, once, reusing the SAME raw-line-copy protocol
    // unbound staging already uses (schema-agnostic — no duplicate crash-safety logic).
    const migratedEditCount = migrateStagedChanges(
      editFeedPathForIdentity(existing.projectDir, slug),
      editFeedPathForIdentity(existing.projectDir, fileKey),
    );
    if (migratedEditCount > 0) {
      log(`BIND promoted: merged ${migratedEditCount} edit-feed frame(s) from ${slug}.jsonl into ${fileKey}.jsonl`);
    }
    const marker = readBindMarker(existing.projectDir);
    const entry = marker?.bindings.find((b) => b.fileNameSlug === slug);
    if (marker && entry && (entry.fileKey !== fileKey || entry.pendingKey === true)) {
      entry.fileKey = fileKey;
      delete entry.pendingKey;
      writeBindMarker(existing.projectDir, marker);
      log(`BIND promoted: "${fileName}" → ${existing.projectDir} (fileKey learned)`);
    }
  };

  // Registry-integrity phase 01 (5.1), §2: a RequestMsg carrying `projectDir` teaches the
  // broker fileIdentity → projectDir, but ONLY from the ROUTED plugin's own scene — never
  // from the request's `expectedFile` guess (the risk register's exact mitigation: a
  // request must never record a binding for the wrong file just because the broker routed
  // elsewhere). `source: 'request'` so an explicit `bind` always outranks it.
  const recordRequestBinding = (targetWs: WebSocket, projectDir?: string): void => {
    if (!projectDir) return;
    const scene = st.registry.getByWs(targetWs)?.scene;
    if (!scene) return;
    const identity = fileIdentity(
      (scene.fileKey as string | null | undefined) ?? null,
      (scene.fileName as string | undefined) ?? null,
    );
    recordBinding(st.bindIndex, identity, { projectDir, source: 'request', at: Date.now() });
    if (!st.knownProjectDirs.has(projectDir)) {
      st.knownProjectDirs.add(projectDir);
      persistBindCache([...st.knownProjectDirs]);
    }
  };

  // `figma-agent bind` (registry-integrity phase 01, fix round) — BROKER-LOCAL, never
  // forwarded to a plugin (no file's Figma tab is involved), intercepted in `isRequestMsg`
  // before `forwardToPlugin`. Answers directly with a ReplyOk carrying fileKey/pendingKey/
  // migratedCount — the ORIGINAL fire-and-forget BIND event could never report any of
  // that back to the CLI, which is the bug this conversion fixes.
  const handleProjectBind = (ws: WebSocket, msg: RequestMsg): void => {
    const params = msg.params as
      { fileName?: unknown; projectDir?: unknown; unbind?: unknown; removedFileKeys?: unknown } | null;
    const fileName = typeof params?.fileName === 'string' ? params.fileName : null;
    const projectDir = typeof params?.projectDir === 'string' ? params.projectDir : null;
    if (!fileName || !projectDir) {
      sendReplyErr(ws, msg.id, 'E_INVALID_ARGS', 'PROJECT_BIND needs fileName and projectDir');
      return;
    }
    const slug = fileIdentity(null, fileName);
    const reply = (result: Record<string, unknown>): void => {
      sendWireMsg(ws, { id: msg.id, ok: true, result } satisfies ReplyOk);
    };

    if (params?.unbind === true) {
      // Fix round (finding 4, part 2 — alias asymmetry): walk by the binding's OWN
      // identity, not just the one key (`slug`) the caller passed. `bind.ts` reads the
      // marker BEFORE rewriting it and tells us every fileKey that entry carried, so a
      // stale fileKey alias can never survive an unbind just because the caller only
      // addressed the file by name.
      const removedFileKeys = Array.isArray(params.removedFileKeys)
        ? params.removedFileKeys.filter((k): k is string => typeof k === 'string')
        : [];
      removeBinding(st.bindIndex, [slug, ...removedFileKeys]);
      log(`BIND removed: "${fileName}" (${projectDir})${removedFileKeys.length > 0 ? ` [+${removedFileKeys.length} alias(es)]` : ''}`);
      reply({ fileName, projectDir, removed: true });
      return;
    }

    const at = Date.now();
    recordBinding(st.bindIndex, slug, { projectDir, source: 'bind', at });
    const hit = st.registry.matching(fileName, { exact: true })[0];
    const fileKey = (hit?.scene.fileKey as string | null | undefined) ?? null;
    if (fileKey) recordBinding(st.bindIndex, fileKey, { projectDir, source: 'bind', at });
    if (!st.knownProjectDirs.has(projectDir)) {
      st.knownProjectDirs.add(projectDir);
      persistBindCache([...st.knownProjectDirs]);
    }
    // Fix round (finding 1 — BLOCKER): migrate whatever staged while this file was
    // unbound into the now-bound component log, exactly once — `migrateStagedChanges` is
    // idempotent, so a re-bind of an already-migrated file finds nothing left staged.
    const migratedCount = migrateStagedChanges(unboundStagingPath(slug), changeLogPathFor(projectDir));
    // Backlog 5.7 fold-in — the SAME migration for the edit feed's own unbound staging.
    // `migrateStagedChanges` is schema-agnostic (a raw-line copy), so it is reused as-is —
    // `slug` is `fileIdentity(null, fileName)`, exactly the key the EDIT_FEED branch stages
    // under; the bound TARGET identity prefers `fileKey` when known (matching what a live
    // batch would resolve to right after this bind), else falls back to the same `slug`.
    const migratedEditCount = migrateStagedChanges(
      unboundEditStagingPath(slug),
      editFeedPathForIdentity(projectDir, fileIdentity(fileKey, fileName)),
    );
    // Issue #7 (backlog 5.9) fix — SAME migration, this time for the error log's own
    // unbound staging, giving it full parity with the other two feeds.
    const migratedErrorCount = migrateStagedChanges(unboundErrorStagingPath(slug), errorLogPathFor(projectDir));
    log(`BIND recorded: "${fileName}" → ${projectDir}${fileKey ? ` (fileKey ${fileKey})` : ' (pending fileKey)'}${migratedCount > 0 ? `, migrated ${migratedCount} staged change frame(s)` : ''}${migratedEditCount > 0 ? `, migrated ${migratedEditCount} staged edit frame(s)` : ''}${migratedErrorCount > 0 ? `, migrated ${migratedErrorCount} staged error frame(s)` : ''}`);
    // Issue #20 fix: an ALREADY-CONNECTED plugin for this file received SYNC_CONFIG at
    // HELLO time, before this binding existed — its idle timer is still running on the
    // broker's cwd default (or a stale project's). Push the newly-bound project's own
    // idle window now, so it takes effect without waiting for a reconnect.
    // `bound: true` — a plugin already connected when this bind lands now qualifies for
    // the relaunch button too, same as one that connects AFTER the bind already existed.
    if (hit) sendEvent(hit.ws, 'SYNC_CONFIG', { idleMs: readIdleMsFor(projectDir), bound: true });
    reply({ fileName, projectDir, fileKey, pendingKey: fileKey === null, migratedCount, migratedEditCount, migratedErrorCount });
  };

  const errReplyFrame = (id: string, code: ErrorCode, message: string): string =>
    JSON.stringify({ id, ok: false, error: { code, message } } satisfies ReplyErr);

  /**
   * Write-through a finished job's `queuedMs` into its durable contention counter — the
   * ONE seam every `st.jobs.finish`/`cancelQueued` call site below routes through, right
   * after the job table itself has finalized the record, so the durable counter and the
   * in-memory job table can never disagree. Path resolution mirrors the SAME
   * fileIdentity→resolveProjectDir shape DOC_CHANGE/EDIT_FEED/the error log already use:
   * a bound file's counter lives in its own project, an unbound one falls back to the
   * broker's own cwd default (there is nowhere else to durably route it before a bind
   * exists — same accepted limitation `PLUGIN_HELLO`'s own idle-window fallback states).
   */
  const recordContention = (rec: Pick<JobRecord, 'fileSlug' | 'queuedMs'>): void => {
    const bound = resolveProjectDir(rec.fileSlug, st.bindIndex);
    const path = bound ? contentionLogPathFor(bound) : contentionLogPath();
    appendContentionLog(path, rec.fileSlug, rec.queuedMs, Date.now());
  };

  /** Send every held frame, in order, to the resolved target — one call for a normal
   *  request, N in sequence for a chunked one (the frames are already the full, ordered
   *  wire payload; the broker never reassembles or re-derives them). */
  const sendFrames = (ws: WebSocket, frames: readonly string[]): void => {
    for (const frame of frames) ws.send(frame);
  };

  const sendAppProbe = (ws: WebSocket, probeId: string): void => {
    if (ws.readyState !== WebSocket.OPEN) return;
    try { sendEvent(ws, 'APP_PROBE', { probeId }); } catch { /* close path settles ownership */ }
  };

  const nextReadinessProbeId = (): string => `ap_${++readinessProbeCounter}_${Date.now()}`;
  const parseRequestedTargetFileKey = (targetFileKey: unknown): string | undefined | null =>
    targetFileKey === undefined
      ? undefined
      : exactTargetFileKey(typeof targetFileKey === 'string' ? targetFileKey : null);
  const pluginFileKey = (entry: PluginEntry<WebSocket>): string | null =>
    durableFileKey((entry.scene.fileKey as string | null | undefined) ?? null);
  const isAppReady = (entry: PluginEntry<WebSocket>): boolean =>
    appReadiness(entry, Date.now(), APP_READINESS_LEASE_MS).appReady === true;
  const selectDispatchTarget = (
    filter: RouteFilter, hits: PluginEntry<WebSocket>[],
  ): PluginEntry<WebSocket> | null => filter.source === 'none'
    ? hits.find(isAppReady) ?? hits[0] ?? null
    : hits[0] ?? null;

  type ReservationFailure = { state: 'failed'; code: ErrorCode; message: string } | { state: 'cancelled' };
  type DispatchClaim =
    | { kind: 'claimed'; job: JobRecord; targetWs: WebSocket }
    | { kind: 'wait'; targetWs: WebSocket }
    | { kind: 'failure'; failure: ReservationFailure }
    | { kind: 'noop' };
  const failedReservation = (code: ErrorCode, message: string): ReservationFailure =>
    ({ state: 'failed', code, message });
  const failedClaim = (code: ErrorCode, message: string): DispatchClaim =>
    ({ kind: 'failure', failure: failedReservation(code, message) });

  const claimDispatchReservation = (jobId: string, generation: number): DispatchClaim => {
    const reservation = st.dispatchReservations.get(jobId);
    if (!reservation || reservation.generation !== generation) return { kind: 'noop' };
    const job = st.jobs.byId(jobId);
    const q = job !== 'unknown' && job !== 'expired' ? st.queues.get(job.fileSlug) : undefined;
    if (job === 'unknown' || job === 'expired' || job.state !== 'queued' || q?.running !== jobId) return { kind: 'noop' };
    const entry = st.registry.getByInstanceId(reservation.targetInstanceId);
    if (!entry || entry.ws.readyState !== WebSocket.OPEN) {
      return failedClaim('E_NO_PLUGIN', 'Figma plugin disconnected while this job was queued');
    }
    const currentKey = pluginFileKey(entry);
    if (currentKey === null || currentKey !== reservation.targetFileKey) {
      return failedClaim('E_WRONG_FILE', `selected plugin key no longer matches targetFileKey ${JSON.stringify(reservation.targetFileKey)}`);
    }
    const admission = mutationGate.admit(reservation.targetFileKey);
    if (!admission.ok) return failedClaim(admission.error.code, admission.error.message);
    if (admission.lastTransitionRevision > reservation.admissionRevision) {
      return failedClaim(
        'E_STALE_ADMISSION',
        `queued mutation for ${JSON.stringify(reservation.targetFileKey)} became stale after gate revision ${reservation.admissionRevision}`,
      );
    }
    if (!isAppReady(entry)) return { kind: 'wait', targetWs: entry.ws };
    if (!st.jobs.transitionQueuedToRunning(jobId)) return { kind: 'noop' };
    st.dispatchReservations.delete(jobId);
    return { kind: 'claimed', job, targetWs: entry.ws };
  };

  let drainFileQueue: (fileSlug: string, finishedJobId: string) => void;

  const settleKnownNotDispatched = (
    job: JobRecord,
    state: 'failed' | 'cancelled',
    frames: string[],
  ): boolean => {
    if (!st.jobs.settleQueued(job.jobId, state, frames)) return false;
    recordContention(job);
    if (frames.length > 0 && job.from?.readyState === WebSocket.OPEN) {
      try { job.from.send(frames[0]!); } catch { /* requester vanished */ }
    }
    st.pending.delete(job.requestId);
    st.dispatchedTo.delete(job.requestId);
    return true;
  };

  const settleDispatchReservation = (jobId: string, generation: number, failure: ReservationFailure): boolean => {
    const reservation = st.dispatchReservations.get(jobId);
    if (!reservation || reservation.generation !== generation) return false;
    const job = st.jobs.byId(jobId);
    if (job === 'unknown' || job === 'expired') return false;
    const q = st.queues.get(job.fileSlug);
    if (q?.running !== jobId || job.state !== 'queued') return false;
    const frames = failure.state === 'cancelled'
      ? []
      : [errReplyFrame(job.requestId, failure.code, failure.message)];
    if (!settleKnownNotDispatched(job, failure.state, frames)) return false;
    st.dispatchReservations.delete(jobId);
    drainFileQueue(job.fileSlug, jobId);
    return true;
  };

  /** Finalize an ordinary waiting-list mutation after a gate/transport denial. */
  const settleWaitingJob = (
    job: JobRecord,
    code: ErrorCode,
    message: string,
    state: 'failed' | 'cancelled' = 'failed',
  ): boolean => {
    const frame = errReplyFrame(job.requestId, code, message);
    if (!settleKnownNotDispatched(job, state, [frame])) return false;
    const q = st.queues.get(job.fileSlug);
    if (q && q.running !== job.jobId) st.queues.set(job.fileSlug, removeFromQueue(q, job.jobId));
    return true;
  };

  const dispatchJob = (job: JobRecord, targetWs: WebSocket): void => {
    try {
      sendFrames(targetWs, job.requestFrames);
      // The requester's run budget starts here, not at send. Sent on the requester's own
      // socket, so it always precedes any reply to a cancel that socket sends afterwards.
      if (job.from) sendEvent(job.from, 'JOB_STATE', jobStateEvent(job));
    } catch (err) {
      const msg = `relay to plugin failed: ${(err as Error).message}`;
      st.jobs.finish(job.jobId, false, [errReplyFrame(job.requestId, 'E_PLUGIN_ERROR', msg)]);
      recordContention(job);
      if (job.from && job.from.readyState === WebSocket.OPEN) sendReplyErr(job.from, job.requestId, 'E_PLUGIN_ERROR', msg);
      st.pending.delete(job.requestId);
      st.dispatchedTo.delete(job.requestId);
      drainFileQueue(job.fileSlug, job.jobId);
    }
  };

  /** Claim and synchronously send one reserved FIFO head, or leave/settle it exactly once. */
  const tryDispatchPinnedJob = (jobId: string, generation: number): void => {
    const claim = claimDispatchReservation(jobId, generation);
    if (claim.kind === 'noop') return;
    if (claim.kind === 'failure') {
      settleDispatchReservation(jobId, generation, claim.failure);
      return;
    }
    if (claim.kind === 'wait') {
      const reservation = st.dispatchReservations.get(jobId);
      if (!reservation || reservation.generation !== generation) return;
      if (reservation.probeId === undefined) {
        reservation.probeId = nextReadinessProbeId();
        reservation.deadline = Date.now() + PLUGIN_WAIT_TIMEOUT_MS;
        if (!st.jobs.markDispatchReserved(jobId)) return;
        sendAppProbe(claim.targetWs, reservation.probeId);
      }
      return;
    }
    // No await may enter this sequence: map assignment is proof that the following
    // synchronous send owns this exact target.
    st.dispatchedTo.set(claim.job.requestId, claim.targetWs);
    dispatchJob(claim.job, claim.targetWs);
  };

  const reserveDispatch = (job: JobRecord): DispatchReservation | null => {
    if (job.targetFileKey === undefined || job.admissionRevision === undefined) return null;
    const reservation = {
      generation: ++dispatchGeneration,
      targetInstanceId: job.targetInstanceId,
      targetFileKey: job.targetFileKey,
      admissionRevision: job.admissionRevision,
    } satisfies DispatchReservation;
    st.dispatchReservations.set(job.jobId, reservation);
    return reservation;
  };

  const drainRequests: Array<{ fileSlug: string; finishedJobId: string }> = [];
  let drainingQueues = false;
  drainFileQueue = (fileSlug: string, finishedJobId: string): void => {
    drainRequests.push({ fileSlug, finishedJobId });
    if (drainingQueues) return;
    drainingQueues = true;
    try {
      while (drainRequests.length > 0) {
        const current = drainRequests.shift()!;
        const q = st.queues.get(current.fileSlug) ?? emptyQueue();
        const isStillQueued = (id: string): boolean => {
          const rec = st.jobs.byId(id);
          return rec !== 'unknown' && rec !== 'expired' && rec.state === 'queued';
        };
        const { q: nextQ, next } = completeSkippingStale(q, current.finishedJobId, isStillQueued);
        st.queues.set(current.fileSlug, nextQ);
        if (next === null) continue;
        const nextJob = st.jobs.byId(next);
        if (nextJob === 'unknown' || nextJob === 'expired') continue;
        const reservation = reserveDispatch(nextJob);
        if (reservation === null) {
          const frame = errReplyFrame(nextJob.requestId, 'E_FILE_KEY_UNAVAILABLE', 'queued mutation lost its raw fileKey admission identity');
          if (settleKnownNotDispatched(nextJob, 'failed', [frame])) {
            drainRequests.push({ fileSlug: nextJob.fileSlug, finishedJobId: nextJob.jobId });
          }
          continue;
        }
        tryDispatchPinnedJob(nextJob.jobId, reservation.generation);
      }
    } finally {
      drainingQueues = false;
    }
  };

  /**
   * The one admission point for every real request — a park-then-flush delivery
   * re-enters HERE too (see `flushWaiting`), per the stage-4 ruling: the flush moment
   * (plugin just connected, parked backlog releases) is the highest-risk interleaving
   * window, so it must not be exempt from the queue discipline.
   *
   * Target resolution below is MOVED from the pre-jobs `forwardToPlugin`, not rewritten —
   * parking and the `--file` ambiguity refusal behave identically to before.
   */
  const admitRequest = (
    from: WebSocket, id: string, rawText: string, cmd?: string, expectedFile?: string,
    expectedInstance?: string, targetFileKey?: unknown, _readOnly = false, projectDir?: string, activity?: string,
    parkedAdmission?: { targetFileKey: string; admissionRevision: number; admittedAt: number },
    parkedTarget?: { targetInstanceId: string; observedFileKey: string | null },
  ): void => {
    const duplicateJob = st.jobs.byRequestId(id);
    const duplicateWaiting = st.waiting.some((request) => request.id === id);
    if (duplicateJob || duplicateWaiting) {
      sendReplyErr(from, id, 'E_INVALID_ARGS',
        `duplicate request id "${id}" is already owned by another request — retry with a fresh client-generated id`);
      log(`refused duplicate request id ${id}${duplicateJob ? ` (job ${duplicateJob.jobId})` : ' (parked)'}`);
      return;
    }
    const requestedTargetFileKey = parseRequestedTargetFileKey(targetFileKey);
    if (targetFileKey !== undefined && requestedTargetFileKey === null) {
      sendReplyErr(from, id, 'E_INVALID_ARGS', 'targetFileKey must be a nonempty unpadded raw Figma fileKey');
      return;
    }
    if (requestedTargetFileKey !== undefined && (expectedFile !== undefined || expectedInstance !== undefined)) {
      sendReplyErr(from, id, 'E_INVALID_ARGS', 'targetFileKey is mutually exclusive with expectedFile and expectedInstance');
      return;
    }
    const isReadOnly = cmd !== undefined && isBrokerSafeRead(cmd);
    // Durable gate health precedes every mutation identity, routing, ownership, and frame
    // decision. A corrupt/unreadable store must not become a misleading key or route error.
    if (!isReadOnly) {
      const status = mutationGate.status();
      if (status.health.state === 'unavailable') {
        sendReplyErr(from, id, 'E_MUTATION_GATE_UNAVAILABLE',
          `mutation gate store is unavailable: ${status.health.reason ?? 'unreadable store'}`);
        return;
      }
    }
    // #35 P2: the standing runtime pin is consulted BEFORE `resolveRouteFilter` — a
    // per-request `--instance`/`--file` still bypasses it entirely (route-filter.ts's own
    // precedence), but a no-flag command with a pin set must never silently fall through
    // to the env pin or recency once its instance is gone (Law 1). Liveness is this
    // daemon's own registry check — `pinDisconnected` (pure) only composes that fact with
    // the override rule.
    const pin = targetInstancePin;
    const pinLive = pin !== null && st.registry.getByInstanceId(pin)?.ws.readyState === WebSocket.OPEN;
    if (requestedTargetFileKey === undefined && pin !== null && pinDisconnected(expectedFile, expectedInstance, pin, pinLive)) {
      sendReplyErr(from, id, 'E_TARGET_DISCONNECTED',
        `the pinned plugin (instance ${pin}) is no longer connected — re-target it with the panel's "Target this plugin" button, or clear the pin and retry`);
      return;
    }
    const filter: RouteFilter = requestedTargetFileKey === undefined
      ? resolveRouteFilter(expectedFile, currentFilter(), expectedInstance, pinLive ? pin : null)
      : { value: null, exact: true, source: 'none', kind: 'name' };
    let targetWs: WebSocket | undefined;
    if (parkedTarget !== undefined) {
      const exact = st.registry.getByInstanceId(parkedTarget.targetInstanceId);
      const currentKey = exact ? pluginFileKey(exact) : null;
      if (exact && exact.ws.readyState === WebSocket.OPEN && currentKey === parkedTarget.observedFileKey) targetWs = exact.ws;
    } else if (requestedTargetFileKey !== undefined) {
      // The caller's key is a routing assertion, never canonical evidence: only the
      // currently registered exact scene key may select a plugin. A live keyless plugin
      // or different key is unrelated — leave the request unresolved so exact-key parking
      // can wait for the asserted file without emitting a false wrong-file refusal.
      const live = st.registry.liveEntries();
      const exact = live.find((entry) => pluginFileKey(entry) === requestedTargetFileKey);
      if (exact) {
        targetWs = exact.ws;
      }
    } else if (!targetWs) {
      const hits = st.registry.matching(filter.value, { exact: filter.exact, kind: filter.kind });
      // An explicit --file that matches two open files is AMBIGUOUS: same-named files are
      // indistinguishable here (fileKey is null for a non-org plugin), and guessing by recency
      // is how a command lands in the file the caller did not name. (--instance can never hit
      // this branch: kind:'instance' matches 0 or 1 entries by construction.)
      if (filter.source === 'flag' && hits.length > 1) {
        sendReplyErr(from, id, 'E_INVALID_ARGS', formatAmbiguousFileMessage(filter.value!, hits));
        return;
      }
      const target = selectDispatchTarget(filter, hits);
      targetWs = target?.ws;
      // A plugin that predates the guard would ignore expectedFile and run anyway; refuse BEFORE
      // forwarding rather than discovering it from a reply that has already mutated a file. Only
      // meaningful for kind:'name' — `--instance` targets a specific socket directly and carries
      // no filename guard to predate.
      if (filter.source === 'flag' && filter.kind === 'name' && target && !pluginSupportsFileGuard(target)) {
        sendReplyErr(from, id, 'E_PLUGIN_STALE',
          `the plugin open in "${target.scene.fileName ?? '?'}" predates --file support — rebuild (npm run build) and reopen the panel`);
        return;
      }
    }

    if (!targetWs) {
      // No (matching) plugin. Park the request (bounded) so a just-respawned broker
      // gives the plugin's reconnect loop time to land — unless the command is exempt
      // (STATUS) or waiting is disabled. With a filter set, park until a MATCHING
      // plugin appears (same wait window). Fixes the respawn↔reconnect race AND lets
      // a pinned file connect after the command was issued.
      const parkable = !(cmd && WAIT_EXEMPT.has(cmd)) && PLUGIN_WAIT_TIMEOUT_MS > 0;
      if (!parkable) {
        sendReplyErr(
          from,
          id,
          'E_NO_PLUGIN',
          requestedTargetFileKey === undefined
            ? noPluginMessage(st.registry, filter)
            : `no live plugin matches targetFileKey ${JSON.stringify(requestedTargetFileKey)}`,
        );
        return;
      }
      // A mutation cannot claim a durable target identity from a filename, a route
      // filter, or a later plugin HELLO. Only an explicit raw target key may park it.
      if (!isReadOnly && requestedTargetFileKey === undefined) {
        sendReplyErr(from, id, 'E_FILE_KEY_UNAVAILABLE',
          'a disconnected mutation requires an exact raw targetFileKey; filename routing is not durable identity');
        return;
      }
      const parkedAt = Date.now();
      let admissionRevision: number | undefined;
      if (!isReadOnly) {
        const parkingAdmission = mutationGate.admit(requestedTargetFileKey);
        if (!parkingAdmission.ok) {
          sendReplyErr(from, id, parkingAdmission.error.code, parkingAdmission.error.message);
          return;
        }
        admissionRevision = parkingAdmission.lastTransitionRevision;
      }
      st.waiting.push({
        id, from, rawText, deadline: Date.now() + PLUGIN_WAIT_TIMEOUT_MS, filter, projectDir,
        cmd, readOnly: isReadOnly, activity,
        ...(requestedTargetFileKey !== undefined && requestedTargetFileKey !== null && {
          targetFileKey: requestedTargetFileKey, requestedTargetFileKey,
        }),
        ...(admissionRevision !== undefined && { admissionRevision, admittedAt: parkedAt }),
      });
      log(`parked ${id}${cmd ? ` (${cmd})` : ''}${requestedTargetFileKey ? ` [targetFileKey=${JSON.stringify(requestedTargetFileKey)} rev=${admissionRevision ?? 'safe-read'} at=${parkedAt}]` : filter.value ? ` [${filter.source}="${filter.value}"]` : ''} — awaiting ${requestedTargetFileKey || filter.value ? 'matching ' : ''}plugin (${st.waiting.length} queued)`);
      return;
    }

    const targetEntry = st.registry.getByWs(targetWs);
    if (!targetEntry) {
      // Defensive: the socket resolved above but is no longer a registered plugin entry
      // (should not happen synchronously) — never pin a job to an identity we cannot name.
      sendReplyErr(from, id, 'E_NO_PLUGIN', noPluginMessage(st.registry, filter));
      return;
    }

    const rawFileKey = pluginFileKey(targetEntry);
    if (requestedTargetFileKey !== undefined) {
      if (rawFileKey === null) {
        sendReplyErr(from, id, 'E_FILE_KEY_UNAVAILABLE', 'targetFileKey cannot be verified because the selected plugin has no raw fileKey');
        return;
      }
      if (rawFileKey !== requestedTargetFileKey) {
        sendReplyErr(from, id, 'E_WRONG_FILE', `selected plugin key does not match targetFileKey ${JSON.stringify(requestedTargetFileKey)}`);
        return;
      }
    }
    let admissionRevision: number | undefined;
    if (!isReadOnly) {
      const admission = mutationGate.admit(rawFileKey);
      if (!admission.ok) {
        sendReplyErr(from, id, admission.error.code, admission.error.message);
        return;
      }
      // A pause/resume of THIS target deliberately invalidates its formerly open
      // parking decision; a store-wide sequence change for another target does not.
      if (parkedAdmission !== undefined && admission.lastTransitionRevision > parkedAdmission.admissionRevision) {
        sendReplyErr(from, id, 'E_STALE_ADMISSION',
          `parked mutation for ${JSON.stringify(parkedAdmission.targetFileKey)} became stale after gate revision ${parkedAdmission.admissionRevision} (parked at ${parkedAdmission.admittedAt})`);
        return;
      }
      admissionRevision = parkedAdmission?.admissionRevision ?? admission.lastTransitionRevision;
    }

    if (!isAppReady(targetEntry)) {
      if (!isReadOnly && rawFileKey === null) {
        sendReplyErr(from, id, 'E_FILE_KEY_UNAVAILABLE', 'an app-unready mutation requires the selected plugin to expose a raw fileKey');
        return;
      }
      const probeId = nextReadinessProbeId();
      sendAppProbe(targetWs, probeId);
      const parkedAt = Date.now();
      st.waiting.push({
        id, from, rawText, deadline: parkedAt + PLUGIN_WAIT_TIMEOUT_MS, filter, projectDir,
        cmd, readOnly: isReadOnly, activity, targetInstanceId: targetEntry.instanceId,
        observedFileKey: rawFileKey, readinessProbeId: probeId, awaitingReadiness: true,
        ...(!isReadOnly && rawFileKey !== null && admissionRevision !== undefined
          ? { targetFileKey: rawFileKey, admissionRevision, admittedAt: parkedAt }
          : {}),
        ...(requestedTargetFileKey !== undefined ? { requestedTargetFileKey } : {}),
      });
      log(`parked ${id}${cmd ? ` (${cmd})` : ''} for app readiness on [${targetEntry.instanceId}]`);
      return;
    }

    recordRequestBinding(targetWs, projectDir);
    st.pending.set(id, from);

    const fileSlug = rawFileKey ?? fileIdentity(
      null,
      (targetEntry.scene.fileName as string | undefined) ?? null,
    );
    const job = st.jobs.create({
      requestId: id, cmd: cmd ?? '(unknown)', fileSlug, readOnly: isReadOnly,
      requestFrames: [rawText], from, targetInstanceId: targetEntry.instanceId,
      ...(!isReadOnly && rawFileKey !== null && admissionRevision !== undefined
        ? { targetFileKey: rawFileKey, admissionRevision }
        : {}),
      ...(activity !== undefined && { activity }),
    });
    // JOB_STATE — sent BEFORE any timeout can fire, so a CLI that gives up waiting still
    // knows its own jobId (the entire point of "timeout → poll, never re-dispatch").
    sendEvent(from, 'JOB_STATE', jobStateEvent(job));

    if (isReadOnly) {
      if (!st.jobs.transitionQueuedToRunning(job.jobId)) return;
      st.dispatchedTo.set(id, targetWs);
      dispatchJob(job, targetWs);
      return;
    }

    // Mutating: per-file FIFO. `startNow` true only when nothing is running for this file.
    const q = st.queues.get(fileSlug) ?? emptyQueue();
    const { q: nextQ, startNow } = enqueueJob(q, job.jobId);
    st.queues.set(fileSlug, nextQ);
    if (startNow) {
      const reservation = reserveDispatch(job);
      if (reservation !== null) tryDispatchPinnedJob(job.jobId, reservation.generation);
    } else {
      const pos = queuePosition(nextQ, job.jobId);
      if (pos !== undefined) {
        job.queuePosition = pos;
        // A watchdog-held head never drains on its own: say so now, so the waiting CLI
        // can give up at once instead of spending its whole queue limit.
        sendEvent(from, 'JOB_STATE', jobStateEvent(job, heldHeadOf(fileSlug)));
      }
    }
  };

  /**
   * A chunked request larger than CHUNK_LIMIT arrives as ChunkMsg frames carrying no
   * `cmd`/`readOnly`/`expectedFile` — those live inside the reassembled JSON. Buffer until
   * `last`, then reassemble with the SAME `ChunkAssembler` used elsewhere (envelope-level
   * only — the broker still never reads `params`) and admit with the REAL envelope. Never
   * invent a synthetic `CHUNKED` pseudo-command: that would misroute a filtered request
   * and put false metadata in `status`.
   */
  const logChunkRefusal = (
    code: 'E_INVALID_ARGS' | 'E_CHUNK_LOST', reason: string,
    retained: ChunkCleanup<WebSocket> | null, rejectedRawText?: string,
  ): void => {
    log(`request chunk refused: code=${code} reason=${reason} `
      + `retainedRequests=${retained?.requestCount ?? 0} retainedFrames=${retained?.frameCount ?? 0} `
      + `retainedUtf8Bytes=${retained?.utf8Bytes ?? 0} rejectedFrames=${rejectedRawText === undefined ? 0 : 1} `
      + `rejectedUtf8Bytes=${rejectedRawText === undefined ? 0 : Buffer.byteLength(rejectedRawText, 'utf8')}`);
  };

  const admitChunk = (from: WebSocket, id: string, rawText: string, candidate: WireMsg): void => {
    const existing = st.jobs.byRequestId(id);
    const parked = st.waiting.find((request) => request.id === id);
    if (existing !== undefined || parked !== undefined) {
      const owner = existing?.from ?? parked?.from;
      if (owner === from) {
        log(`ignored chunk for request id ${id} already owned by ${existing ? `job ${existing.jobId}` : 'parked request'}`);
      } else {
        sendReplyErr(from, id, 'E_INVALID_ARGS',
          `duplicate request id "${id}" is already owned by another request — retry with a fresh client-generated id`);
        log(`refused duplicate chunk request id ${id}${existing ? ` (job ${existing.jobId})` : ' (parked)'}`);
      }
      return;
    }
    const entry = st.pendingChunks.get(from)?.get(id);
    const buffered = entry?.frames ?? [];
    const validation = validateRequestChunkFrame(candidate, buffered.length);
    if (!validation.ok) {
      const retained = deleteConnectionChunk(st.pendingChunks, from, id);
      const code = validation.kind === 'sequence' ? 'E_CHUNK_LOST' : 'E_INVALID_ARGS';
      sendReplyErr(from, id, code, validation.message);
      logChunkRefusal(code, validation.kind, retained, rawText);
      return;
    }
    buffered.push(rawText);
    getConnectionChunks(st.pendingChunks, from).set(id, { frames: buffered, lastFrameAt: Date.now() });
    if (!validation.frame.last) {
      return;
    }
    const retained = deleteConnectionChunk(st.pendingChunks, from, id);
    let assembled: RequestMsg;
    try {
      const assembler = new ChunkAssembler();
      let complete: WireMsg | null = null;
      for (const frame of buffered) {
        const parsed = parseWireMsg(frame);
        if (!parsed || !isChunkMsg(parsed)) throw new Error('malformed chunk frame');
        const done = assembler.accept(parsed);
        if (done) complete = done;
      }
      if (complete === null || !isRequestMsg(complete)) throw new Error('chunked payload did not reassemble to a RequestMsg');
      assembled = complete;
      if (assembled.id !== id) throw new Error('chunked payload request id does not match its outer chunk id');
    } catch (err) {
      sendReplyErr(from, id, 'E_CHUNK_LOST', `failed to reassemble chunked request: ${(err as Error).message}`);
      logChunkRefusal('E_CHUNK_LOST', 'reassembly', retained);
      return;
    }
    admitRequest(
      from, id, JSON.stringify(assembled), assembled.cmd, assembled.expectedFile, assembled.expectedInstance,
      assembled.targetFileKey, assembled.readOnly === true, assembled.projectDir, assembled.activity,
    );
  };

  // A plugin (re)registered → try to flush parked requests. Only admit a request once a
  // target exists (matching the filter, if any); otherwise re-park it with its ORIGINAL
  // deadline so a non-matching HELLO never extends the wait window. Re-entering
  // `admitRequest` here (not a raw send) is the fix: the flush moment is the highest-risk
  // interleaving window, so two mutations parked together must still serialise correctly
  // once their plugin connects — the synchronous loop below guarantees that (the first
  // admits and dispatches/marks running, the second admits into the now-non-empty queue).
  type ReadinessSignal = { targetInstanceId: string; probeId?: string };

  const waitingTargetIsReady = (request: ParkedRequest, signal?: ReadinessSignal): boolean => {
    if (request.targetInstanceId !== undefined) {
      const pinned = st.registry.getByInstanceId(request.targetInstanceId);
      const signalMatches = request.awaitingReadiness !== true || signal === undefined
        || (signal.targetInstanceId === request.targetInstanceId
          && (signal.probeId === undefined || signal.probeId === request.readinessProbeId));
      return signalMatches
        && pinned !== null
        && pinned.ws.readyState === WebSocket.OPEN
        && pluginFileKey(pinned) === request.observedFileKey
        && isAppReady(pinned);
    }
    if (request.requestedTargetFileKey === undefined) {
      return st.registry.selectTarget(request.filter.value, {
        exact: request.filter.exact,
        kind: request.filter.kind,
      }) !== null;
    }
    return st.registry.liveEntries().some((entry) =>
      pluginFileKey(entry) === request.requestedTargetFileKey,
    );
  };

  const flushWaiting = (signal?: ReadinessSignal): void => {
    if (st.waiting.length === 0) return;
    const queued = st.waiting;
    st.waiting = [];
    let delivered = 0;
    for (const req of queued) {
      if (req.from.readyState !== WebSocket.OPEN) continue; // CLI gone — drop silently
      if (waitingTargetIsReady(req, signal)) {
        const flagValue = req.filter.source === 'flag' ? req.filter.value ?? undefined : undefined;
        admitRequest(
          req.from, req.id, req.rawText, req.cmd,
          req.filter.kind === 'name' ? flagValue : undefined,
          req.filter.kind === 'instance' ? flagValue : undefined,
          req.requestedTargetFileKey, req.readOnly === true, req.projectDir, req.activity,
          req.targetFileKey !== undefined && req.admissionRevision !== undefined && req.admittedAt !== undefined
            ? { targetFileKey: req.targetFileKey, admissionRevision: req.admissionRevision, admittedAt: req.admittedAt }
            : undefined,
          req.targetInstanceId !== undefined
            ? { targetInstanceId: req.targetInstanceId, observedFileKey: req.observedFileKey ?? null }
            : undefined,
        );
        delivered++;
      } else {
        st.waiting.push(req); // still no matching plugin — keep parked, deadline intact
      }
    }
    if (delivered > 0) log(`flushed ${delivered} parked request(s)`);
  };

  const resumeReadiness = (ws: WebSocket, msg: WireMsg): void => {
    const entry = st.registry.getByWs(ws);
    if (!entry) return;
    const probeId = isEventMsg(msg) && msg.type === 'APP_PROBE_ACK' && typeof msg.data.probeId === 'string'
      ? msg.data.probeId
      : undefined;
    for (const [jobId, reservation] of [...st.dispatchReservations]) {
      if (reservation.targetInstanceId !== entry.instanceId) continue;
      if (probeId !== undefined && reservation.probeId !== probeId) continue;
      tryDispatchPinnedJob(jobId, reservation.generation);
    }
    flushWaiting({ targetInstanceId: entry.instanceId, ...(probeId !== undefined && { probeId }) });
  };

  /**
   * `senderWs` is the socket that ACTUALLY sent this reply/chunk frame — verified
   * against the job's pinned `targetInstanceId` (backlog 2.10 audit) before anything
   * below is allowed to touch `pending`/job state. Pre-fix, this function took only
   * `(id, rawText, final)` and routed on `id` alone: any OTHER connected plugin
   * instance sending a reply carrying the SAME id was accepted and forwarded to whichever
   * CLI was waiting on that id, with no signal it came from the wrong plugin. Request ids
   * now carry a per-process random namespace and admission refuses duplicates, while this
   * sender check remains defense-in-depth. A mismatched sender is discarded outright — same shape as the
   * already-terminal-job discard below (count + log, never mutate `replyFrames` or
   * `pending`), so the REAL dispatched plugin's reply (or the watchdog timeout) is
   * still what resolves the job.
   */
  const routeFromPlugin = (id: string, rawText: string, final: boolean, senderWs: WebSocket): void => {
    const job = st.jobs.byRequestId(id);
    const senderInstanceId = st.registry.getByWs(senderWs)?.instanceId ?? null;
    if (!isReplyFromDispatchedInstance(job, senderInstanceId)) {
      senderMismatchCount += 1;
      log(`reply for job ${job?.jobId ?? '?'} (request ${id}) arrived from instance ` +
        `[${senderInstanceId ?? 'unrecognised socket'}], expected [${job?.targetInstanceId}] — ` +
        `discarded (sender mismatch #${senderMismatchCount})`);
      return; // never touch pending/job state — the real dispatched target may still answer
    }
    const client = st.pending.get(id);
    if (client && client.readyState === WebSocket.OPEN) {
      try { client.send(rawText); } catch { /* requester vanished */ }
    }
    if (job && isReplyDiscardState(job.state)) {
      // Closing round (R1+R2 unified, reviewer Q1) — this job is ALREADY terminal
      // (force-released, watchdog-timed-out, or a genuine prior finish): this frame is
      // the actual pollution site the old code had — `job.replyFrames.push(rawText)` ran
      // UNCONDITIONALLY here, mutating the array in place before `finish()`'s own guard
      // ever got a chance to see it, so a late chunk corrupted `replyFrames` regardless
      // of that guard. Never touch `replyFrames` for a terminal job, never re-run
      // finish/drain a second time — count + log only, "discarded" stays true.
      job.lateReplyCount = (job.lateReplyCount ?? 0) + 1;
      log(`late reply frame for terminal job ${job.jobId} (${job.state}) discarded, ` +
        `${Buffer.byteLength(rawText, 'utf8')} bytes (lateReplyCount=${job.lateReplyCount})`);
    } else {
      // A chunked reply arrives as MANY frames: accumulate every one, or a poll replays
      // only the last chunk (and `ok` is not even on a ChunkMsg, so it cannot be
      // classified from it alone).
      if (job) job.replyFrames.push(rawText);
      if (final && job) {
        // Finish the JOB even when no client is listening — this is the line that stops
        // a completed result from evaporating when the CLI timed out and exited
        // (`handleClose`'s CLI branch used to drop `pending` before the reply could land).
        const ok = replyOk(job.replyFrames);
        st.jobs.finish(job.jobId, ok, job.replyFrames);
        recordContention(job);
        drainFileQueue(job.fileSlug, job.jobId);
      }
    }
    if (final) {
      st.pending.delete(id);
      st.dispatchedTo.delete(id);
    }
  };

  /** `j_<counter>_<ts>` → the embedded mint timestamp, or null for a caller-supplied
   *  id that doesn't even match the shape. Used to tell "never existed" apart from
   *  "this broker restarted since it was minted" on an E_JOB_UNKNOWN (A5). */
  const jobIdMintedAt = (jobId: string): number | null => {
    const m = /^j_\d+_(\d+)$/.exec(jobId);
    return m ? Number(m[1]) : null;
  };

  /**
   * `cmd: 'JOB'` (concurrency & jobs, phase 02 §2) — BROKER-TERMINAL, same precedent as
   * PROJECT_BIND: intercepted in `handleMessage` before `admitRequest`, never reaches a
   * plugin. The one command whose `params` the broker DOES read (the jobId + mode) —
   * restated precisely, not fudged: the broker never interprets the params of a request
   * it RELAYS; a request addressed TO the broker is not a request being relayed.
   */
  const handleJobCommand = (ws: WebSocket, msg: RequestMsg): void => {
    const params = msg.params as { mode?: unknown; jobId?: unknown; file?: unknown; override?: unknown } | null;
    const mode = typeof params?.mode === 'string' ? params.mode : 'poll';
    const jobId = typeof params?.jobId === 'string' ? params.jobId : undefined;

    if (mode === 'list') {
      const rawFilter = typeof params?.file === 'string' ? params.file : undefined;
      const fileSlug = rawFilter !== undefined ? fileIdentity(null, rawFilter) : undefined;
      sendReplyOk(ws, msg.id, { jobs: st.jobs.list(fileSlug) });
      return;
    }

    if (!jobId) {
      sendReplyErr(ws, msg.id, 'E_INVALID_ARGS', 'JOB requires a jobId (except --list)');
      return;
    }

    if (mode === 'cancel') {
      const reservation = st.dispatchReservations.get(jobId);
      if (reservation) {
        const ok = settleDispatchReservation(jobId, reservation.generation, { state: 'cancelled' });
        sendReplyOk(ws, msg.id, ok ? { ok: true } : { ok: false, reason: 'job is no longer queued for dispatch' });
        return;
      }
      const result = st.jobs.cancelQueued(jobId);
      // Stage-4 fix round (BLOCKER 1) — `cancelQueued` only marks the RECORD `cancelled`;
      // it does not touch the file's own QueueState. Without this, the job stayed in
      // `waiting` and the NEXT completion on that file popped and resurrected it
      // (`markRunning` + dispatch) despite the caller being told it was cancelled.
      if (result.ok) {
        const rec = st.jobs.byId(jobId);
        if (rec !== 'unknown' && rec !== 'expired') {
          const q = st.queues.get(rec.fileSlug);
          if (q) st.queues.set(rec.fileSlug, removeFromQueue(q, jobId));
          recordContention(rec); // cancelQueued stamps queuedMs itself — this IS its finalization
        }
      }
      sendReplyOk(ws, msg.id, result);
      return;
    }

    if (mode === 'force-release') {
      const rec = st.jobs.byId(jobId);
      if (rec === 'unknown') { sendReplyOk(ws, msg.id, { ok: false, reason: `no such job '${jobId}'` }); return; }
      if (rec === 'expired') { sendReplyOk(ws, msg.id, { ok: false, reason: `job '${jobId}' already expired — nothing to release` }); return; }
      const q = st.queues.get(rec.fileSlug);
      const reservedReason = reservedForceReleaseReason(jobId, rec.state, q?.running ?? null);
      if (reservedReason !== null) {
        sendReplyOk(ws, msg.id, {
          ok: false,
          reason: reservedReason,
        });
        return;
      }
      if (!q || q.running !== jobId) {
        sendReplyOk(ws, msg.id, { ok: false, reason: `job '${jobId}' is not the one blocking "${rec.fileSlug}"'s mutation slot` });
        return;
      }
      // A healthy still-running job (the watchdog has not declared it wedged) is refused
      // unless the requester passes `--force`: freeing its slot while its script may still
      // be mid-mutation lets the NEXT queued mutation dispatch into the same file while the
      // first is still executing — genuinely concurrent writes. A watchdog-wedged job
      // (`state !== 'running'`, because the watchdog already called `finishHeld()`) is not
      // healthy and keeps unwedging with a bare `--force-release`, exactly as before.
      const now = Date.now();
      const override = params?.override === true;
      if (isHealthyRunningJob(rec, now, WATCHDOG_TIMEOUT_MS) && !override) {
        const elapsedS = Math.floor((now - (rec.startedAt ?? now)) / 1000);
        sendReplyOk(ws, msg.id, {
          ok: false,
          reason: `job '${jobId}' is still running (${elapsedS}s, watchdog fires at ${Math.floor(WATCHDOG_TIMEOUT_MS / 1000)}s) — its script may be mid-mutation. Wait for the watchdog to declare it wedged, or re-run with --force to override (its result will be discarded, unverified).`,
        });
        return;
      }
      const priorState = rec.state;
      // The audited exit from a BLOCKED slot (phase 01's watchdog leaves it held on
      // purpose): record the override on the job, finish it for reporting if it was
      // still `running` (the watchdog may not have fired yet), then advance the queue —
      // never automatic, and the message states plainly that a later reply is discarded.
      if (rec.state === 'running') {
        if (!st.jobs.finishHeld(jobId, false, [errReplyFrame(rec.requestId, 'E_TIMEOUT',
          'force-released — the script may still be running; its result (if any) is discarded and unverified')])) {
          const reason = `job '${jobId}' could not be recorded as a held terminal before release`;
          log(`invariant failure: ${reason}`);
          sendReplyErr(ws, msg.id, 'E_PLUGIN_ERROR', reason);
          return;
        }
        recordContention(rec);
      }
      // Stage-4 fix round (M4, ruling Q1) — "discarded means discarded": if the wedged
      // script DOES eventually reply, `routeFromPlugin` must not forward it to a CLI that
      // is somehow still attached (a very long --timeout). Deleting both here means its
      // `st.pending.get(id)` lookup finds nothing, and `finish()`'s own terminal guard
      // (below) keeps the late frame out of the poll result regardless.
      st.pending.delete(rec.requestId);
      st.dispatchedTo.delete(rec.requestId);
      drainFileQueue(rec.fileSlug, rec.jobId);
      // Unknown evidence becomes retention-eligible only AFTER the synchronous drain
      // removed q.running. Before this line TTL/cap/frame shedding cannot erase the live
      // slot holder; after it, the consumed recovery command is removed and normal
      // bounded retention applies.
      if (priorState === 'outcome-unknown' && !st.jobs.settleOutcomeUnknownRelease(jobId)) {
        const reason = `job '${jobId}' slot was released, but unknown-outcome retention settlement failed`;
        log(`invariant failure: ${reason}`);
        sendReplyErr(ws, msg.id, 'E_PLUGIN_ERROR', reason);
        return;
      }
      if (priorState !== 'outcome-unknown' && !st.jobs.settleHeldTerminalRelease(jobId)) {
        const reason = `job '${jobId}' slot was released, but terminal retention settlement failed`;
        log(`invariant failure: ${reason}`);
        sendReplyErr(ws, msg.id, 'E_PLUGIN_ERROR', reason);
        return;
      }
      // Audited: every force-release (allowed-wedged or `--force` override) logs WHO asked
      // and WHY, never silently — the requester's own `activity` label on this request.
      log(buildForceReleaseAuditLine(jobId, rec.cmd, rec.fileSlug, override, msg.activity, priorState));
      sendReplyOk(ws, msg.id, { ok: true });
      return;
    }

    // poll (default) — RULED: poll-once is cheap; `--wait` is the CLI composing repeated polls.
    const rec = st.jobs.byId(jobId);
    if (rec === 'unknown') {
      // The broker distinguishes THREE facts, not one generic "not found":
      // 1. this id was minted by an EARLIER broker incarnation (restarted since) —
      //    comparing the id's own embedded mint timestamp against ITS OWN startedAt (an
      //    id older than this daemon cannot be in this table, since the table was empty
      //    at boot);
      // 2. this id WAS minted by this broker's own lifetime, so it plausibly existed,
      //    but is now unknown because it aged out beyond the bounded tombstone ring
      //    (stage-4 fix round, minor 7 — "check the id" wrongly implied a typo for what
      //    is very likely a genuine job that just outlived this broker's own memory);
      // 3. the id doesn't even match the minted shape — a genuine typo/garbage id.
      const mintedAt = jobIdMintedAt(jobId);
      const restarted = mintedAt !== null && mintedAt < startedAt;
      const message = restarted
        ? `no such job '${jobId}' — this broker restarted since it was minted. Jobs are in-memory: the work may have completed — verify on canvas, do not retry.`
        : mintedAt !== null
          ? `no such job '${jobId}' — it may have aged out beyond this broker's retention ring (a bounded history of past jobs, not "unknown" as in never-existed); the work may have completed — verify on canvas.`
          : `no such job '${jobId}' — check the id`;
      sendReplyErr(ws, msg.id, 'E_JOB_UNKNOWN', message);
      return;
    }
    if (rec === 'expired') {
      sendReplyErr(ws, msg.id, 'E_JOB_EXPIRED', `job '${jobId}' finished but its result aged out of the retention window`);
      return;
    }
    const info = toJobInfo(rec);
    const finished = isFinishedState(rec.state);
    // Stage-4 fix round (minor 5) — `resultDropped` must reach the poll reply: job.ts
    // prints WHY the result is missing instead of the generic "no stored reply" line.
    // Closing round (R1+R2 unified) — `lateReplyCount` (> 0) surfaces the same way: a
    // discarded-but-COUNTED late frame the caller deserves to know about.
    sendReplyOk(ws, msg.id, finished
      ? {
          job: info,
          resultFrames: rec.replyFrames,
          ...(rec.resultDropped === true && { resultDropped: true }),
          ...(rec.lateReplyCount !== undefined && rec.lateReplyCount > 0 && { lateReplyCount: rec.lateReplyCount }),
        }
      : {
          job: info,
          ...(rec.lateReplyCount !== undefined && rec.lateReplyCount > 0 && { lateReplyCount: rec.lateReplyCount }),
        });
  };

  /** Broker-terminal durable pause/open control. It intentionally uses only the raw
   * file key supplied by the caller; a file name never becomes gate state. */
  const handleMutationGate = (ws: WebSocket, msg: RequestMsg): void => {
    const params = msg.params as { mode?: unknown; fileKey?: unknown } | null;
    const mode = typeof params?.mode === 'string' ? params.mode : null;
    const fileKey = durableFileKey(typeof params?.fileKey === 'string' ? params.fileKey : null);
    if (fileKey === null) {
      sendReplyErr(ws, msg.id, 'E_FILE_KEY_UNAVAILABLE', 'MUTATION_GATE requires a nonempty raw fileKey');
      return;
    }
    if (mode === 'status') {
      const status = mutationGate.status();
      if (status.health.state === 'unavailable') {
        sendReplyErr(ws, msg.id, 'E_MUTATION_GATE_UNAVAILABLE', `mutation gate store is unavailable: ${status.health.reason ?? 'unreadable store'}`);
        return;
      }
      const row = status.gates.find((gate) => gate.fileKey === fileKey)
        ?? { fileKey, state: 'open' as const, lastTransitionRevision: 0 };
      sendReplyOk(ws, msg.id, { ...row, mutationGateStoreHealth: status.health });
      return;
    }
    if (mode !== 'pause' && mode !== 'resume') {
      sendReplyErr(ws, msg.id, 'E_INVALID_ARGS', 'MUTATION_GATE mode must be pause, resume, or status');
      return;
    }
    const transition = mutationGate.transition(fileKey, mode === 'pause' ? 'paused' : 'open');
    if (!transition.ok) {
      sendReplyErr(ws, msg.id, transition.error.code, transition.error.message);
      return;
    }
    if (transition.state === 'paused') {
      for (const [jobId, reservation] of [...st.dispatchReservations]) {
        if (reservation.targetFileKey !== fileKey) continue;
        settleDispatchReservation(jobId, reservation.generation,
          failedReservation('E_MUTATIONS_PAUSED', `mutations are paused for fileKey ${JSON.stringify(fileKey)}`));
      }
      const q = st.queues.get(fileKey);
      for (const jobId of [...(q?.waiting ?? [])]) {
        const job = st.jobs.byId(jobId);
        if (job !== 'unknown' && job !== 'expired') {
          settleWaitingJob(job, 'E_MUTATIONS_PAUSED', `mutations are paused for fileKey ${JSON.stringify(fileKey)}`, 'cancelled');
        }
      }
    }
    sendReplyOk(ws, msg.id, {
      fileKey,
      state: transition.state,
      lastTransitionRevision: transition.lastTransitionRevision,
      sequence: transition.sequence,
      mutationGateStoreHealth: transition.health,
    });
  };

  /**
   * auto-connect slice 3 — `figma-agent cowork`. Broker-terminal (same precedent as
   * PROJECT_BIND/JOB): resolves a target plugin ONCE using the SAME selectors
   * `admitRequest` uses (exact raw key, envelope `expectedFile`/`expectedInstance`,
   * or the standing runtime pin), registers a waiter keyed to that instance's file
   * identity, and returns immediately — the actual reply is sent later, from
   * `resolveCoworkWaiters` (piggybacked on the park-sweep interval) once the wait
   * fires or expires.
   */
  const handleCowork = (ws: WebSocket, msg: RequestMsg): void => {
    const params = msg.params as { waitMs?: unknown; timeoutMs?: unknown } | null;
    const waitMs = typeof params?.waitMs === 'number' && params.waitMs > 0 ? params.waitMs : 3_000;
    // Same "CLI --timeout may raise, capped" shape as EXEC_JS_MAX_TIMEOUT_MS — a caller-
    // supplied value pins a live waiter slot for its whole duration, so it needs a
    // ceiling here (COWORK_MAX_TIMEOUT_MS), not just a floor.
    const requestedTimeoutMs = typeof params?.timeoutMs === 'number' && params.timeoutMs > 0 ? params.timeoutMs : 600_000;
    const timeoutMs = Math.min(requestedTimeoutMs, COWORK_MAX_TIMEOUT_MS);

    const requestedTargetFileKey = parseRequestedTargetFileKey(msg.targetFileKey);
    if (msg.targetFileKey !== undefined && requestedTargetFileKey === null) {
      sendReplyErr(ws, msg.id, 'E_INVALID_ARGS', 'targetFileKey must be a nonempty unpadded raw Figma fileKey');
      return;
    }
    if (requestedTargetFileKey !== undefined && (msg.expectedFile !== undefined || msg.expectedInstance !== undefined)) {
      sendReplyErr(ws, msg.id, 'E_INVALID_ARGS', 'targetFileKey is mutually exclusive with expectedFile and expectedInstance');
      return;
    }

    const pin = targetInstancePin;
    const pinLive = pin !== null && st.registry.getByInstanceId(pin)?.ws.readyState === WebSocket.OPEN;
    const filter: RouteFilter = requestedTargetFileKey === undefined
      ? resolveRouteFilter(msg.expectedFile, currentFilter(), msg.expectedInstance, pinLive ? pin : null)
      : { value: null, exact: true, source: 'none', kind: 'name' };
    const target = requestedTargetFileKey === undefined
      ? selectDispatchTarget(filter, st.registry.matching(filter.value, { exact: filter.exact, kind: filter.kind }))
      : st.registry.liveEntries().find((entry) => pluginFileKey(entry) === requestedTargetFileKey) ?? null;
    if (!target) {
      // No plugin to watch at all — cowork has nothing to wait ON, unlike an ordinary
      // command (which can park for a not-yet-connected plugin). Fails fast rather than
      // silently waiting out the full budget for a file that was never open.
      sendReplyErr(
        ws,
        msg.id,
        'E_NO_PLUGIN',
        requestedTargetFileKey === undefined
          ? noPluginMessage(st.registry, filter)
          : `no live plugin matches targetFileKey ${JSON.stringify(requestedTargetFileKey)}`,
      );
      return;
    }
    if (!isAppReady(target)) {
      sendReplyErr(ws, msg.id, 'E_APP_UNREADY',
        `the plugin open in "${target.scene.fileName ?? '?'}" is transport-connected but application-unready; focus the file and retry cowork`);
      return;
    }

    const now = Date.now();
    const fileName = (target.scene.fileName as string | undefined) ?? null;
    const fileKey = (target.scene.fileKey as string | null | undefined) ?? null;
    const entry: CoworkWaiterEntry = {
      reqId: msg.id, from: ws, fileIdentity: fileIdentity(fileKey, fileName), fileName,
      targetInstanceId: target.instanceId, startedAt: now,
      state: createCoworkWaiter(waitMs, now + timeoutMs),
      ...(requestedTimeoutMs > COWORK_MAX_TIMEOUT_MS && { timeoutCappedMs: COWORK_MAX_TIMEOUT_MS }),
    };
    st.coworkWaiters.push(entry);
    log(`cowork armed for "${fileName ?? '?'}" [${target.instanceId}] — quiet ${waitMs}ms, timeout ${timeoutMs}ms`);
  };

  /** Composes a COWORK reply — shared by the fire and expire outcomes below, which
   *  differ only in `cycles`/whether `edits` is non-empty. */
  const coworkReplyResult = (entry: CoworkWaiterEntry, now: number): Record<string, unknown> => ({
    cycles: entry.state.edits.length > 0 ? 1 : 0,
    quietMs: entry.state.quietMs,
    waitedMs: now - entry.startedAt,
    file: entry.fileName,
    edits: entry.state.edits,
    // Nothing vanishes silently — present only once non-zero, same contract as the
    // broker's other diagnostic counters (senderMismatchCount, reHelloCount, ...).
    ...(entry.state.ambiguousCount > 0 && { ambiguousCount: entry.state.ambiguousCount }),
    ...(entry.timeoutCappedMs !== undefined && { timeoutCappedMs: entry.timeoutCappedMs }),
  });

  const handleClose = (ws: WebSocket, closeCode?: number, closeReason?: Buffer): void => {
    recordPluginClose(ws, brokerCloseCause.get(ws) ?? 'peer', closeCode ?? null, closeReason);
    // Fail only the in-flight requests routed to THIS socket (a plugin, or a
    // superseded orphan) — other plugins' requests are untouched.
    for (const [id, target] of st.dispatchedTo) {
      if (target !== ws) continue;
      const client = st.pending.get(id);
      const msg = 'Figma plugin disconnected mid-request';
      // Actual-send jobs own a `dispatchedTo` route. Finish the record for polling and
      // drain only if it owns the active FIFO slot; ordinary queued jobs are handled by
      // the pinned reservation/waiting-list scans after registry removal below.
      const job = st.jobs.byRequestId(id);
      if (job) {
        if (job.retentionHeld === true) {
          if (client) sendReplyErr(client, id, 'E_NO_PLUGIN', msg);
          const q = st.queues.get(job.fileSlug);
          if (q?.running !== job.jobId) {
            log(`invariant failure: held job ${job.jobId} disconnected without owning "${job.fileSlug}"'s mutation slot`);
          } else {
            // The watchdog already recorded this job's E_TIMEOUT and contention once.
            // Close is the second, audited release path: remove the live queue owner
            // first, then make the preserved evidence retention-eligible from now.
            drainFileQueue(job.fileSlug, job.jobId);
            if (!st.jobs.settleHeldTerminalRelease(job.jobId)) {
              log(`invariant failure: held job ${job.jobId} disconnected after queue release but retention settlement failed`);
            }
          }
        } else if (job.state === 'running' && !job.readOnly) {
          const reason = 'plugin transport disconnected after dispatch';
          if (st.jobs.markOutcomeUnknown(job.jobId, reason)) {
            recordContention(job);
            if (client) {
              sendReplyErr(
                client,
                id,
                'E_OUTCOME_UNKNOWN',
                `${reason}; the canvas may or may not have changed. Inspect the canvas, then force-release the held slot.`,
                { jobId: job.jobId, ...(job.recovery !== undefined ? { recovery: job.recovery } : {}) },
              );
            }
          }
        } else {
          if (client) sendReplyErr(client, id, 'E_NO_PLUGIN', msg);
          if (job.state === 'queued') {
            st.jobs.settleQueued(job.jobId, 'failed', [errReplyFrame(id, 'E_NO_PLUGIN', msg)]);
          } else {
            st.jobs.finish(job.jobId, false, [errReplyFrame(id, 'E_NO_PLUGIN', msg)]);
          }
          recordContention(job);
          const q = st.queues.get(job.fileSlug);
          if (q && q.running === job.jobId) {
            drainFileQueue(job.fileSlug, job.jobId);
          } else if (q) {
            st.queues.set(job.fileSlug, removeFromQueue(q, job.jobId));
          }
        }
      } else if (client) {
        sendReplyErr(client, id, 'E_NO_PLUGIN', msg);
      }
      st.pending.delete(id);
      st.dispatchedTo.delete(id);
    }
    const closedChunks = deleteConnectionChunks(st.pendingChunks, ws);
    if (closedChunks.length > 0) {
      const released = summarizeChunkCleanups(closedChunks);
      log(`request chunk close cleanup: requests=${released.requestCount} frames=${released.frameCount} utf8Bytes=${released.utf8Bytes}`);
    }
    const removedId = st.registry.removeByWs(ws);
    if (removedId !== null) {
      for (const [jobId, reservation] of [...st.dispatchReservations]) {
        if (reservation.targetInstanceId !== removedId) continue;
        settleDispatchReservation(jobId, reservation.generation,
          failedReservation('E_NO_PLUGIN', 'Figma plugin disconnected while this job was queued'));
      }
      for (const q of st.queues.values()) {
        for (const jobId of [...q.waiting]) {
          const job = st.jobs.byId(jobId);
          if (job === 'unknown' || job === 'expired' || job.targetInstanceId !== removedId) continue;
          settleWaitingJob(job, 'E_NO_PLUGIN', 'Figma plugin disconnected while this job was queued');
        }
      }
      const survivingParked: ParkedRequest[] = [];
      for (const request of st.waiting) {
        if (request.targetInstanceId !== removedId) { survivingParked.push(request); continue; }
        sendReplyErr(request.from, request.id, 'E_NO_PLUGIN', 'Figma plugin disconnected while waiting for application readiness');
      }
      st.waiting = survivingParked;
      const remaining = st.registry.size();
      log(`plugin [${removedId}] disconnected (${remaining} still connected)`);
      // #35 P2: a pin must never keep pointing at a plugin that just left — Law 1 applies
      // symmetrically here (an admission refuses a dead pin outright; a disconnect clears
      // it outright), so the NEXT no-flag command falls through to the env pin/recency
      // instead of hitting E_TARGET_DISCONNECTED forever.
      if (removedId === targetInstancePin) {
        targetInstancePin = null;
        log(`target pin cleared — pinned instance [${removedId}] disconnected`);
      }
      // auto-connect slice 3 — a cowork wait watches ONE specific plugin instance
      // (resolved once, at registration); that instance disconnecting mid-wait must
      // reply an actionable refusal immediately, never silently hang to the full
      // timeout. Mirrors `dispatchedTo`'s own disconnect handling above, for the
      // broker-terminal command that never enters `dispatchedTo` at all.
      const survivingCoworkWaiters: CoworkWaiterEntry[] = [];
      for (const waiter of st.coworkWaiters) {
        if (waiter.targetInstanceId !== removedId) { survivingCoworkWaiters.push(waiter); continue; }
        sendReplyErr(waiter.from, waiter.reqId, 'E_NO_PLUGIN',
          `the plugin open in "${waiter.fileName ?? '?'}" disconnected mid-wait — reopen it (Figma backgrounding an editor tab can drop the connection), then re-run cowork`);
      }
      st.coworkWaiters = survivingCoworkWaiters;
      // Only announce PLUGIN_GONE when the LAST plugin leaves — a CLI waiting on a
      // still-connected file must not be told the bridge is gone.
      if (remaining === 0) broadcastToClients(JSON.stringify({ type: 'PLUGIN_GONE', data: {} } satisfies EventMsg));
      broadcastPeers(); // a surviving panel's peer count/target may have just changed (no-op if none left)
      schedulePluginSetPersist(); // broker-restart reconnect visibility — live set shrank
      return;
    }
    // A CLI client.
    st.cliClients.delete(ws);
    for (const [id, client] of st.pending) {
      if (client !== ws) continue;
      st.pending.delete(id);
      // Concurrency & jobs — do NOT delete `dispatchedTo` here: a live job must outlive
      // the CLI socket (the whole point of the job table). My first draft kept that
      // deletion, which orphans the job's plugin association — after which a later
      // plugin disconnect is invisible to the loop above and the job hangs `running`
      // until the watchdog blocks the slot. `routeFromPlugin` deletes it once the reply
      // actually lands, whether or not a client is still listening.
      const job = st.jobs.byRequestId(id);
      if (job) job.from = null; // the record now correctly reflects "the caller left"
    }
    st.waiting = st.waiting.filter((req) => req.from !== ws); // drop its parked requests
    // auto-connect slice 3 — the CLI that issued `cowork` gave up (Ctrl-C, its own
    // --timeout via the wire round-trip); nothing to reply to, just stop watching.
    st.coworkWaiters = st.coworkWaiters.filter((waiter) => waiter.from !== ws);
  };

  const handleMessage = (ws: WebSocket, text: string): void => {
    const msg = parseWireMsg(text);
    if (!msg) return;
    // Hidden control frame from a newer CLI build replacing this broker.
    if ((msg as { type?: string }).type === 'BROKER_SHUTDOWN_REQUEST') shutdown(0, 'BROKER_SHUTDOWN_REQUEST');
    // Any parsed frame here only exists because real JS constructed and sent it —
    // this is the APP-liveness sensor (zombie-watchdog observability), distinct from
    // the transport-only `touch` the raw WS 'pong' handler below uses.
    const isPlugin = st.registry.touchApp(ws);
    if (isPlugin) resumeReadiness(ws, msg);
    const requestChunkId = isPlugin ? null : requestChunkCandidateId(msg);
    if (requestChunkId !== null || (isPlugin && isChunkMsg(msg))) {
      // Reply-side chunks (plugin → broker) pass straight to routeFromPlugin, which now
      // accumulates every frame onto the job record itself (concurrency & jobs, backlog
      // 1.1+2.6+4.3) — no reassembly needed here.
      //
      // Request-side chunks (CLI → broker) used to pass straight through as an
      // under-classified request (no `cmd`/`expectedFile`/`projectDir` — those live
      // inside the still-unassembled JSON). `admitChunk` fixes that: it buffers frames
      // until `last`, reassembles the envelope with the same `ChunkAssembler` used
      // elsewhere (envelope-level only — the broker still never reads `params`), and
      // THEN admits the request with its real `cmd`/`readOnly`/`expectedFile`/
      // `projectDir` — never a synthetic pseudo-command that would misroute a filtered
      // request or misclassify its broker-safe-read admission.
      if (isPlugin && isChunkMsg(msg)) { st.registry.touchActive(ws); routeFromPlugin(msg.id, text, msg.last, ws); }
      else if (requestChunkId !== null) admitChunk(ws, requestChunkId, text, msg);
    } else if (isReplyMsg(msg)) {
      if (isPlugin) {
        st.registry.touchActive(ws);
        broadcastPeers();
        routeFromPlugin(msg.id, text, true, ws);
        // Error log writer (backlog 4.6): every FAILED reply the broker relays, logged
        // regardless of whether a CLI is still around to read it live.
        //
        // Issue #7 (backlog 5.9) fix: path resolved FRESH per reply, same
        // fileIdentity→resolveProjectDir shape DOC_CHANGE/EDIT_FEED already use just
        // below — never the once-cached, binding-blind default this replaces.
        if (!msg.ok) {
          const scene = st.registry.getByWs(ws)?.scene;
          const fallbackFileName = (scene?.fileName as string | undefined) ?? null;
          const fileName = msg.fileContext?.fileName ?? fallbackFileName;
          const fileKey = msg.fileContext?.fileKey ?? ((scene?.fileKey as string | null | undefined) ?? null);
          const identity = fileIdentity(fileKey, fileName);
          const bound = resolveProjectDir(identity, st.bindIndex);
          const errPath = bound
            ? errorLogPathFor(bound)
            // Staged by NAME slug specifically — same reasoning as DOC_CHANGE/EDIT_FEED's
            // own unbound staging just below.
            : unboundErrorStagingPath(safeSlug(fileName ?? ''));
          appendErrorLog(errPath, msg, fallbackFileName);
        }
      }
    } else if (isRequestMsg(msg)) {
      if (msg.cmd === 'PROJECT_BIND') handleProjectBind(ws, msg);
      else if (msg.cmd === 'JOB') handleJobCommand(ws, msg);
      else if (msg.cmd === 'MUTATION_GATE') handleMutationGate(ws, msg);
      else if (msg.cmd === 'COWORK') handleCowork(ws, msg);
      // Envelope-only: cmd + readOnly decide queueing. params are never parsed — the
      // pure-relay rule (concurrency & jobs, backlog 1.1+2.6+4.3).
      else admitRequest(
        ws, msg.id, text, msg.cmd, msg.expectedFile, msg.expectedInstance, msg.targetFileKey,
        msg.readOnly === true, msg.projectDir, msg.activity,
      );
    } else if (isEventMsg(msg)) {
      if (msg.type === 'PLUGIN_HELLO') {
        // Multi-plugin: register this instance in its OWN slot — never evict another
        // file's plugin (the connect/disconnect flapping bug). A same-instance
        // reconnect supersedes its own stale socket, which we close here.
        st.cliClients.delete(ws);
        const carriedId = typeof msg.data.instanceId === 'string' ? msg.data.instanceId : null;
        const priorEntry = carriedId !== null ? st.registry.getByInstanceId(carriedId) : null;
        const { instanceId, replaced, superseded } = st.registry.register(ws, msg.data);
        pluginSockets.set(ws, { instanceId, openedAt: (ws as TrackedWs).openedAt ?? Date.now() });
        if (superseded) {
          // The registry entry now describes the new socket; keep the old one's own view.
          const orphan = pluginSockets.get(superseded);
          if (orphan !== undefined) {
            orphan.superseded = true;
            if (priorEntry?.ws === superseded) orphan.supersededSnapshot = livenessOf(priorEntry);
          }
          if (!brokerCloseCause.has(superseded)) brokerCloseCause.set(superseded, 'broker-superseded');
          try { superseded.close(); } catch { /* already gone */ }
        }
        st.lastBusyAt = Date.now();
        log(`plugin registered [${instanceId}]${replaced ? ' (replaced — same instance re-hello)' : ''}: ${JSON.stringify(msg.data)}`);
        // Live-sync (spec 004 P4): hand this plugin the idle window so its debounce
        // timer matches the project's design/figma-sync.json.
        //
        // Issue #20 fix: resolved from THIS file's binding, same fileIdentity→
        // resolveProjectDir shape the error-log/edit-feed paths already use — never the
        // once-cached, broker-cwd-derived `idleMs` unconditionally, or a broker spawned
        // from one project's cwd hands every OTHER bound project's plugin the wrong idle
        // window. A genuinely unbound file (no PROJECT_BIND yet) still falls back to the
        // broker's own cwd default — there is nowhere else to read it from.
        const helloScene = st.registry.getByWs(ws)?.scene;
        const helloFileName = (helloScene?.fileName as string | undefined) ?? null;
        // Broker-restart reconnect visibility — a RE-HELLO (by instanceId, or by
        // fileName as the fallback key: a fresh iframe load mints a NEW instanceId
        // across a restart) clears any held awaitingReconnect entry immediately; the
        // live set changed either way, so the debounced snapshot is rescheduled too.
        st.awaitingReconnect = clearReconnected(st.awaitingReconnect, instanceId, helloFileName);
        schedulePluginSetPersist();
        const helloFileKey = (helloScene?.fileKey as string | null | undefined) ?? null;
        const helloBound = resolveProjectDir(fileIdentity(helloFileKey, helloFileName), st.bindIndex);
        // auto-connect slice 2 (fix round) — `bound` rides the SAME lookup already done
        // for `idleMs` above (no second bind-index query). The plugin's own main thread
        // has no filesystem access and cannot read design/figma-bind.json itself; this is
        // the one place that already resolves "is this file bound" at HELLO time, so it
        // is the cheapest correct place to also answer it — main.ts gates
        // `setRelaunchData` on this flag instead of writing to every unbound document.
        sendEvent(ws, 'SYNC_CONFIG', { idleMs: helloBound ? readIdleMsFor(helloBound) : idleMs, bound: Boolean(helloBound) });
        flushWaiting({ targetInstanceId: instanceId }); // HELLO is fresh app evidence
        broadcastPeers();
      } else if (msg.type === 'PLUGIN_RELAY_STATS') {
        // A plugin that could not reach any broker buffers what it captured and drops the
        // oldest frames once that buffer is full. It reports the tally right after its
        // handshake so the loss is recorded HERE too — the panel is the only other place
        // that knows, and it dies with the iframe.
        //
        // This broker keeps NO baseline per instance and computes nothing: the frame
        // already carries the delta the relay has not yet had confirmed on the wire, plus
        // the session total for context. A baseline kept here would be erased by the very
        // reconnect it exists for — the socket closes first, and `handleClose` deletes the
        // registry entry before the new HELLO arrives — so every reconnect would re-log
        // the whole session total as if it were fresh loss.
        if (isPlugin) {
          const stats = readRelayDropStats(msg.data);
          if (stats) {
            const entry = st.registry.getByWs(ws);
            const id = entry?.instanceId ?? '?';
            log(`plugin [${id}] dropped ${stats.dropped.frames} frame(s) / ${stats.dropped.chars} chars ` +
                `before the socket opened (session total ${stats.sessionTotal.frames}/${stats.sessionTotal.chars})`);
            // The log line above is for a human reading the broker log; this is the same
            // fact in a form `figma-agent status` can state as a coverage row. The SESSION
            // total REPLACES the stored one — the frame carries the whole session's tally,
            // so summing two reports would count the first report's frames twice.
            if (entry) st.tallies.recordRelayDrops(entry.instanceId, stats.sessionTotal.frames);
          }
        }
      } else if (msg.type === 'APP_PROBE_ACK') {
        // touchApp + resumeReadiness above own the correlated wake-up. The ACK is
        // broker-local control traffic and is never broadcast to CLI clients.
      } else if (msg.type === 'PING') {
        // App-level heartbeat from the plugin — answer so it knows the socket lives.
        if (isPlugin) {
          try {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({
              type: 'PONG',
              data: { t: Date.now(), ...(typeof msg.data.probeId === 'string' && { probeId: msg.data.probeId }) },
            } satisfies EventMsg));
          }
          catch { /* plugin vanished */ }
        }
      } else if (msg.type === 'FILE_INFO') {
        // page change → refresh scene + fan out; the scene update can also move the
        // routing target (recency-based), so peers must be told too.
        if (isPlugin) {
          st.registry.updateScene(ws, msg.data);
          broadcastToClients(text);
          broadcastPeers();
          promotePendingBind(ws); // registry-integrity phase 01 §2 — fill a pending fileKey on first sight
          schedulePluginSetPersist(); // broker-restart reconnect visibility — scene changed
          // The UI relay can register before main's first FILE_INFO carries its raw key.
          // A valid scene-identity update is therefore another exact-target readiness
          // transition, after the existing broadcast/promotion/persistence side effects.
          const instanceId = st.registry.getByWs(ws)?.instanceId;
          if (instanceId !== undefined) flushWaiting({ targetInstanceId: instanceId });
        }
      } else if (msg.type === 'DOC_CHANGE') {
        // Live-sync capture: append the plugin's coalesced batch to the change log.
        // Broker-side append (not CLI) because the broker is the long-lived process —
        // it catches edits even when no CLI command is running. Best-effort: a log
        // write failure must never disrupt the relay.
        //
        // Fix round (finding 1 — BLOCKER): an unbound batch used to fall into the
        // broker's own cwd-derived change log, which the bound project's reconcile
        // NEVER reads — that history was stranded forever the moment a bind eventually
        // happened. It stages instead (never a project's design/) and `handleProjectBind`
        // migrates it in, once, the moment this identity gets bound.
        if (isPlugin) {
          const entry = st.registry.getByWs(ws);
          const scene = entry?.scene;
          const data = msg.data as Record<string, unknown>;
          const fileName = (scene?.fileName as string | undefined) ?? null;
          const identity = fileIdentity(typeof data.fileKey === 'string' ? data.fileKey : null, fileName);
          const bound = resolveProjectDir(identity, st.bindIndex);
          if (bound) {
            appendDocChange(changeLogPathFor(bound), data);
          } else {
            // Staged by NAME slug specifically (not the fileKey-preferring `identity`
            // above) — a file that connects mid-way through its unbound life must not
            // split its staged history across two paths; `handleProjectBind` migrates
            // by this exact same slug.
            appendDocChange(unboundStagingPath(safeSlug(fileName ?? '')), data);
          }
        }
      } else if (msg.type === 'EDIT_FEED') {
        // Owner-edit change feed (wave 4.4 P1): same broker-side, best-effort append,
        // to its own per-file feed — see appendEditFeed.
        //
        // Backlog 5.7 fold-in — SAME binding-aware routing as DOC_CHANGE just above (this
        // branch used to go straight to `editFeedPath`'s cwd-derived default, ignoring the
        // binding index entirely — a live-traced misattribution: a Platform DS edit landed
        // in an enterprise client's tree because the broker happened to spawn there). `handleProjectBind`
        // migrates whatever staged in once this identity gets bound.
        //
        // Stage-4 fix round (minor 10) — ONE identity source for the routing decision:
        // `data.fileName` (the plugin's own `figma.root.name` at batch time) is now the
        // PRIMARY, so the path resolution and the frame's own stamped `fileName` (already
        // payload-sourced, via `appendEditFrames`' meta) agree whenever the payload
        // actually carries one.
        //
        // Closing round (N4, ruling Q3) — but `data.fileName` alone, with no fallback, is
        // a silent-loss class: a stale plugin build that doesn't yet send `fileName` in
        // this payload (documented reality — this repo's own toolchain scars) would
        // resolve `identity` to `safeSlug('')` = `'unknown'`, a bucket NO future bind can
        // ever migrate out of (nothing ever resolves an identity of exactly `'unknown'`
        // back to a real file). Falling back to the registry's own `scene.fileName`
        // (reliably known from PLUGIN_HELLO/FILE_INFO regardless of this payload) avoids
        // that permanent loss. The FRAME's own stamped `fileName` stays exactly what
        // `data` carried, undefined included — `appendEditFrames`' meta reads `data`
        // directly and is untouched by this fallback (honest provenance, per minor 9b).
        if (isPlugin) {
          const entry = st.registry.getByWs(ws);
          const scene = entry?.scene;
          const data = msg.data as Record<string, unknown>;
          countReplayedBatch(st.tallies, entry?.instanceId, data);
          const fileName = (typeof data.fileName === 'string' ? data.fileName : null) ?? ((scene?.fileName as string | undefined) ?? null);
          const fileKey = typeof data.fileKey === 'string' ? data.fileKey : null;
          const identity = fileIdentity(fileKey, fileName);
          const bound = resolveProjectDir(identity, st.bindIndex);
          const path = bound
            ? editFeedPathForIdentity(bound, identity)
            // Staged by NAME slug specifically (not the fileKey-preferring `identity`
            // above) — same reasoning as DOC_CHANGE's own unbound staging just above.
            : unboundEditStagingPath(safeSlug(fileName ?? ''));
          appendEditFeed(path, data);
          // auto-connect slice 3 — feed the SAME batch (and the SAME `identity` already
          // resolved above) to any active `cowork` waiter watching this file. Zero new
          // wire event: cowork observes exactly what the durable feed already durably
          // recorded. Ignoring `source: 'gapfill'` / agent-only batches is
          // cowork-waiter.ts's own job (`onEdits`), not re-checked here.
          //
          // A REPLAYED batch is decided by the AGE of its capture, not by the replay flag
          // alone. Its frames still carry `source: 'live'` (they were live when
          // captured), so a cowork session started AFTER an outage must not be told that
          // edits made before it even began are its own — but a supersede race can replay
          // a batch captured a fraction of a second ago, and inside the waiter's own quiet
          // window the designer demonstrably IS working. Older than that window and it is
          // history: the durable feed still records every frame, dated to capture; only
          // the "is the designer working right now" signal refuses to count it.
          if (st.coworkWaiters.length > 0) {
            const edits = Array.isArray(data.edits) ? (data.edits as EditInput[]) : [];
            const source: EditSource = data.source === 'gapfill' ? 'gapfill' : 'live';
            const editNow = Date.now();
            // `readCapturedAt` (not `captureTimestamp`) — the append above already logged
            // any refusal, and this must not double-count it. A refused stamp reads back
            // as broker-now, so it is treated exactly as the feed dated it: as arriving now.
            const replayAgeMs = readReplayed(data)
              ? Math.max(0, editNow - readCapturedAt(data, editNow).ts)
              : null;
            for (const waiter of st.coworkWaiters) {
              if (waiter.fileIdentity !== identity) continue;
              if (replayAgeMs !== null && replayAgeMs > waiter.state.quietMs) continue;
              feedCoworkWaiter(waiter.state, { edits, source }, editNow);
            }
          }
        }
      } else if (msg.type === 'SYNC_REQUEST') {
        // Live-sync commit (spec 004 P4): the panel's "Sync now" click → run the
        // deterministic kernel apply and report the result back to this plugin.
        if (isPlugin) handleSyncRequest(ws);
      } else if (msg.type === 'SET_TARGET') {
        // #35 P2: the panel's "Target this plugin" button. `data.instanceId` is validated
        // against THIS socket's own registered entry, never looked up independently — a
        // panel can only ever pin ITSELF this way, so a sender that is a registered live
        // plugin is by construction a live instance, with no separate liveness re-check
        // needed. A mismatched/stale payload (a race, or a forged frame) is refused, never
        // silently applied to the wrong instance.
        if (isPlugin) {
          const data = msg.data as { instanceId?: unknown };
          const claimed = typeof data?.instanceId === 'string' ? data.instanceId : null;
          const own = st.registry.getByWs(ws)?.instanceId ?? null;
          if (claimed !== null && claimed === own) {
            targetInstancePin = own;
            log(`target pin set → [${own}]`);
            broadcastPeers();
          } else {
            log(`SET_TARGET refused — claimed instance [${claimed ?? '?'}] does not match this socket's own [${own ?? '?'}]`);
          }
        }
      } else if (msg.type === 'CLEAR_TARGET') {
        // Explicit human un-pin — a no-op (no log, no broadcast) if nothing was pinned, so
        // clicking "Targeted ✓" twice in a row from two different panels never spams the log.
        if (isPlugin && targetInstancePin !== null) {
          log(`target pin cleared (was [${targetInstancePin}])`);
          targetInstancePin = null;
          broadcastPeers();
        }
      } else if (isPlugin) {
        broadcastToClients(text); // other plugin events fan out to CLI clients
      }
    }
  };

  // Single source for the greeting + `figma-agent status` broker block. Carries
  // the full plugins[] list + activePlugin AND a legacy single-plugin mirror
  // (pluginConnected/state/lastHeartbeatAge/pluginInfo of the ACTIVE plugin) so
  // the CLI reports connection health — and older consumers keep working — with
  // no plugin round-trip. See broker-status.ts for the compat-shim rationale.
  // Concurrency & jobs (backlog 1.1+2.6+4.3), phase 02 §3 — per-file job status for
  // `status`. `runningJobId` (the AUTHORITATIVE occupancy signal) comes from `st.queues`
  // itself, never from scanning the job table for `state === 'running'`: a watchdog-
  // timed-out job is marked `failed` for reporting while its file's slot stays blocked on
  // purpose (see `JobTable.summaryFor`'s own doc for why that distinction matters).
  const jobStatusFor = (fileSlug: string): { runningJob: JobInfo | null; queueDepth: number } => {
    const q = st.queues.get(fileSlug) ?? emptyQueue();
    const { running, queueDepth } = st.jobs.summaryFor(fileSlug, {
      slotOwnerId: q.running,
      waitingDepth: q.waiting.length,
    });
    return { runningJob: running, queueDepth };
  };

  const brokerHello = (): EventMsg => {
    // Broker-restart reconnect visibility — present only once there's something to
    // hold (same "byte-identical when the common case is empty" contract as
    // senderMismatchCount/legacyMigrationDeferred just below); expires wholesale via
    // `toAwaitingReconnectStatus` once this broker has been up AWAITING_RECONNECT_EXPIRY_MS,
    // recomputed fresh on every call rather than mutating `st.awaitingReconnect` itself.
    const awaitingReconnect = toAwaitingReconnectStatus(
      st.awaitingReconnect, Date.now() - startedAt, AWAITING_RECONNECT_EXPIRY_MS,
    );
    return {
      type: 'BROKER_HELLO',
      data: {
        ...buildBrokerHelloData(
          st.registry,
          {
            port, pid: process.pid, protocolV: PROTOCOL_VERSION, buildMtime: selfBuildMtime(),
            uptimeMs: Date.now() - startedAt, senderMismatchCount, legacyMigrationDeferred,
            disconnects: { path: disconnectLogPath, last: recentDisconnects, appendFailures: disconnectLogAppendFailures, readFailures: disconnectLogReadFailures },
          },
          currentFilter(),
          Date.now,
          jobStatusFor,
          mutationGate.status(),
          (instanceId) => st.tallies.get(instanceId),
        ),
        ...(awaitingReconnect.length > 0 && { awaitingReconnect }),
      },
    };
  };

  const onConnection = (ws: WebSocket, req: import('node:http').IncomingMessage): void => {
    const tracked = ws as TrackedWs;
    tracked.isAlive = true;
    tracked.openedAt = Date.now();
    st.cliClients.add(ws); // provisional; promoted to plugin on PLUGIN_HELLO
    st.lastBusyAt = Date.now();
    log(`connection from ${req.socket.remoteAddress ?? '?'} (clients: ${st.cliClients.size})`);
    ws.on('pong', () => { tracked.isAlive = true; st.registry.touch(ws); }); // pong from a plugin bumps its liveness
    ws.on('error', (err) => log(`ws error: ${err.message}`));
    ws.on('message', (raw) => {
      try { handleMessage(ws, rawToString(raw)); }
      catch (err) { log(`handleMessage failed: ${(err as Error).message}`); }
    });
    ws.on('close', (code, reason) => handleClose(ws, code, reason));
    try { ws.send(JSON.stringify(brokerHello())); } catch { /* ignore */ }
  };
  wss.on('connection', onConnection);
  wss6?.on('connection', onConnection);

  // Zombie-watchdog observability — last known `suspectedZombie` state per
  // instanceId, scoped to this daemon run (a closure local, same lifetime as
  // `senderMismatchCount` above) so a log line fires only on a FLIP, never once per
  // tick. Deliberately observation-only: no socket here is ever terminated for this.
  const zombieFlagged = new Map<string, boolean>();

  // Heartbeat: WS-ping on the heartbeat cadence; drop sockets that missed the
  // previous pong (broker→client liveness; browsers auto-pong at the WS layer).
  // Piggybacks the zombie-watchdog flip check onto this SAME tick — no new interval.
  heartbeatInterval = setInterval(() => {
    const allClients = [...wss!.clients, ...(wss6 ? wss6.clients : [])];
    for (const ws of allClients) {
      const tracked = ws as TrackedWs;
      if (tracked.isAlive === false) {
        log('terminating unresponsive client (missed pong)');
        if (!brokerCloseCause.has(ws)) brokerCloseCause.set(ws, 'broker-heartbeat-cull');
        tracked.terminate();
        continue;
      }
      tracked.isAlive = false;
      tracked.ping();
    }
    const now = Date.now();
    const liveIds = new Set<string>();
    for (const e of st.registry.liveEntries()) {
      liveIds.add(e.instanceId);
      const flagged = suspectedZombie(e, now);
      if (flagged !== (zombieFlagged.get(e.instanceId) ?? false)) {
        const fileName = (e.scene.fileName as string | undefined) ?? '(unnamed)';
        log(flagged
          ? `suspected zombie [${e.instanceId}] "${fileName}" — app-silence ${now - e.lastAppFrameAt}ms, same-scene streak ${e.sameSceneStreak}`
          : `zombie flag cleared [${e.instanceId}] "${fileName}"`);
      }
      zombieFlagged.set(e.instanceId, flagged);
    }
    // Drop bookkeeping for instances no longer connected (disconnect, or an
    // already-superseded entry) — this map must never grow across a long-lived
    // daemon run.
    for (const id of zombieFlagged.keys()) if (!liveIds.has(id)) zombieFlagged.delete(id);
  }, HEARTBEAT_MS);

  // Sweep parked requests: fail any that outlived their plugin-wait window, and
  // drop those whose CLI already hung up. Runs at ~4Hz relative to the window.
  // Concurrency & jobs (backlog 1.1+2.6+4.3) — the job table's own TTL/cap eviction folds
  // into this SAME interval (no new timer). An expired PARKED request never became a
  // job in the first place (it fails here, directly), so there is nothing to reconcile
  // between the two sweeps.
  const PARK_SWEEP_INTERVAL_MS = Math.min(500, Math.max(100, Math.floor(PLUGIN_WAIT_TIMEOUT_MS / 8)));
  parkSweepInterval = setInterval(() => {
    const now = Date.now();
    // Stage-4 fix round (M3) — these two MUST run every tick, unconditionally: my first
    // draft put them after `if (st.waiting.length === 0) return;`, which is true on
    // almost every tick (parking is the UNCOMMON case — a plugin is connected most of
    // the time), so the job table's TTL/cap eviction and the abandoned-chunk cleanup
    // were effectively dead code. The 10-minute TTL is a promise to `figma-agent job`'s
    // caller; a sweep that never runs breaks it silently.
    st.jobs.sweep();
    const sweptChunks = sweepAbandonedChunks(st.pendingChunks, now, PARK_SWEEP_INTERVAL_MS);
    if (sweptChunks.length > 0) {
      const released = summarizeChunkCleanups(sweptChunks);
      log(`request chunk sweep cleanup: requests=${released.requestCount} frames=${released.frameCount} utf8Bytes=${released.utf8Bytes}`);
    }
    for (const [jobId, reservation] of [...st.dispatchReservations]) {
      if (reservation.deadline === undefined || now <= reservation.deadline) continue;
      settleDispatchReservation(jobId, reservation.generation, failedReservation(
        'E_APP_UNREADY',
        `the pinned plugin stayed application-unready beyond the ${PLUGIN_WAIT_TIMEOUT_MS}ms readiness deadline`,
      ));
    }
    // auto-connect slice 3 — same "must run every tick, unconditionally" reasoning as
    // the two calls above: cowork waits are the UNCOMMON case, so gating this behind
    // `st.waiting`'s own early-return would make it effectively dead code too.
    if (st.coworkWaiters.length > 0) {
      const survivingWaiters: CoworkWaiterEntry[] = [];
      for (const waiter of st.coworkWaiters) {
        if (waiter.from.readyState !== WebSocket.OPEN) continue; // CLI gone — drop silently
        const outcome = tickCoworkWaiter(waiter.state, now);
        if (outcome === null) { survivingWaiters.push(waiter); continue; }
        sendReplyOk(waiter.from, waiter.reqId, coworkReplyResult(waiter, now));
        log(`cowork ${outcome} for "${waiter.fileName ?? '?'}" [${waiter.targetInstanceId}] — ${waiter.state.edits.length} edit(s)`);
      }
      st.coworkWaiters = survivingWaiters;
    }

    if (st.waiting.length === 0) return;
    const survivors: ParkedRequest[] = [];
    for (const req of st.waiting) {
      if (req.from.readyState !== WebSocket.OPEN) continue; // CLI gone — drop silently
      if (req.awaitingReadiness === true ? now > req.deadline : now >= req.deadline) {
        // The request's OWN filter, not the env pin — otherwise a timed-out --file
        // request blames FIGMA_AGENT_FILE (or prints the generic message) instead of
        // naming the flag the caller actually used.
        sendReplyErr(
          req.from,
          req.id,
          req.awaitingReadiness === true ? 'E_APP_UNREADY' : 'E_NO_PLUGIN',
          req.awaitingReadiness === true
            ? `the pinned plugin stayed application-unready beyond the ${PLUGIN_WAIT_TIMEOUT_MS}ms readiness deadline`
            : req.requestedTargetFileKey === undefined
              ? noPluginMessage(st.registry, req.filter)
              : `no plugin matching targetFileKey ${JSON.stringify(req.requestedTargetFileKey)} connected before the wait deadline`,
        );
      } else {
        survivors.push(req);
      }
    }
    st.waiting = survivors;
  }, PARK_SWEEP_INTERVAL_MS);

  // Watchdog: a RUNNING job with no reply within WATCHDOG_TIMEOUT_MS is marked
  // failed(E_TIMEOUT) FOR REPORTING — the file's mutation slot stays BLOCKED, on
  // purpose. Advancing it would be self-defeating: the plugin sandbox cannot interrupt a
  // running `eval`, so the script may still be executing, and dispatching the next
  // mutation would deliberately recreate the interleaving this whole wave exists to
  // prevent. The only exit is the audited `figma-agent job <id> --force-release`
  // (phase 02) — `status` (phase 02 §3) surfaces the blocked slot + the offending job's
  // age from `st.queues`, not from this job's (now `failed`) state alone.
  watchdogInterval = setInterval(() => {
    const now = Date.now();
    for (const job of st.jobs.runningJobs()) {
      if (job.startedAt === undefined || now - job.startedAt < WATCHDOG_TIMEOUT_MS) continue;
      const msg = `no reply within ${WATCHDOG_TIMEOUT_MS}ms — the script may still be running; ` +
        `this file's mutation slot stays blocked until 'figma-agent job ${job.jobId} --force-release'`;
      st.jobs.finishHeld(job.jobId, false, [errReplyFrame(job.requestId, 'E_TIMEOUT', msg)]);
      recordContention(job);
      log(`watchdog: job ${job.jobId} (${job.cmd}) timed out — slot for "${job.fileSlug}" stays blocked`);
      // Deliberately do not drain here — see the comment above. Tell every job waiting
      // behind the held slot who blocks it, so its CLI can give up now.
      if (heldHeadOf(job.fileSlug) === job.jobId) {
        for (const waitingId of st.queues.get(job.fileSlug)?.waiting ?? []) {
          const waiting = st.jobs.byId(waitingId);
          if (waiting === 'unknown' || waiting === 'expired' || waiting.state !== 'queued' || !waiting.from) continue;
          sendEvent(waiting.from, 'JOB_STATE', jobStateEvent(waiting, job.jobId));
        }
      }
    }
  }, Math.min(30_000, Math.max(1_000, Math.floor(WATCHDOG_TIMEOUT_MS / 4))));

  // Advertisement refresh (30s cadence, env-overridable like the other intervals above —
  // FIGMA_AGENT_HEARTBEAT_MS shrinks this too, since tests/broker-daemon-harness.test.ts
  // needs to observe a self-heal cycle without a real 30s wait); yield if a different
  // live broker took over. Self-heal (issue #5): re-advertising here is unconditional on
  // the file's presence — if it vanished while we're still alive, this write brings it
  // back — but `ownsAdvertisement` (false once `shutdown()` has run) stops a cleanly-
  // exited broker's own interval from resurrecting the file it just removed.
  advertiseRefreshInterval = setInterval(() => {
    if (!ownsAdvertisement) return;
    const ad = readAdvertisement(advertisePath);
    if (ad && ad.pid !== process.pid && isPidAlive(ad.pid)) { shutdown(0, `replaced by broker pid ${ad.pid}`); return; }
    writeAdvertisement(port, startedAt, advertisePath);
  }, HEARTBEAT_MS);

  // Idle shutdown: no plugin AND no CLI clients for the idle window (env-overridable).
  idleCheckInterval = setInterval(() => {
    if (st.registry.size() > 0 || st.cliClients.size > 0) st.lastBusyAt = Date.now();
    else if (Date.now() - st.lastBusyAt > IDLE_SHUTDOWN_MS) shutdown(0, `idle for ${IDLE_SHUTDOWN_MS}ms`);
  }, IDLE_CHECK_MS);

  process.on('SIGTERM', onSigterm);
  process.on('SIGINT', onSigint);
  process.on('uncaughtException', onUncaughtException);
}

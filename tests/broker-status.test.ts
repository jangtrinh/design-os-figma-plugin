// P4 — the BROKER_HELLO status payload (plugins[] + activePlugin + legacy mirror)
// and the E_NO_PLUGIN message builder. Both are pure functions of a registry, so
// they're tested with fake sockets and a fixed clock — no live broker.
import { describe, it, expect } from 'vitest';
import { PluginRegistry, WS_OPEN, type RegistrySocket } from '../cli/src/transport/plugin-registry.ts';
import { buildBrokerHelloData, noPluginMessage, type BrokerMeta } from '../cli/src/transport/broker-status.ts';
import type { RouteFilter } from '../cli/src/transport/route-filter.ts';
import type { MutationGateStatus } from '../cli/src/transport/mutation-admission-gate.ts';

const sock = (): RegistrySocket => ({ readyState: WS_OPEN });
const META: BrokerMeta = {
  port: 9410, pid: 4242, protocolV: 1, buildMtime: 111, uptimeMs: 5000,
  senderMismatchCount: 0, legacyMigrationDeferred: false,
};

/** Registry with a fixed clock so lastHeartbeatAge is deterministic. */
function seed(now = 1_000) {
  const clock = () => now;
  const reg = new PluginRegistry<RegistrySocket>(clock);
  return { reg, clock };
}

describe('buildBrokerHelloData — plugins list + activePlugin', () => {
  it('empty registry → no plugins, no active, legacy mirror disconnected', () => {
    const { reg, clock } = seed();
    const d = buildBrokerHelloData(reg, META, null, clock);
    expect(d.plugins).toEqual([]);
    expect(d.activePlugin).toBeNull();
    expect(d.pluginConnected).toBe(false);
    expect(d.pluginState).toBe('disconnected');
    expect(d.lastHeartbeatAge).toBeNull();
    expect(d.pluginInfo).toBeNull();
    expect(d).toMatchObject({ port: 9410, pid: 4242, protocolV: 1, uptimeMs: 5000 });
  });

  it('advertises readiness v1 while preserving connected transport for a stale app', () => {
    let t = 1_000;
    const reg = new PluginRegistry<RegistrySocket>(() => t);
    reg.register(sock(), { instanceId: 'legacy', fileName: 'Idle', caps: ['fileGuard'] });
    t += 25_001;
    const d = buildBrokerHelloData(reg, META, null, () => t);
    expect(d.appReadinessV).toBe(1);
    expect(d.pluginConnected).toBe(true);
    expect(d.pluginState).toBe('connected');
    expect((d.plugins as Array<Record<string, unknown>>)[0]).toMatchObject({
      state: 'connected', appReady: false, appState: 'unready', appHeartbeatMode: 'legacy', appReadinessAge: 25_001,
    });
  });

  it('two files → both listed; activePlugin + legacy mirror track the most-recent', () => {
    let t = 1_000;
    const reg = new PluginRegistry<RegistrySocket>(() => t);
    reg.register(sock(), { instanceId: 'a', fileName: 'Enterprise - Client', page: 'Home' });
    t = 1_050;
    reg.register(sock(), { instanceId: 'b', fileName: 'Design system', page: 'Buttons' });
    t = 1_060; // read 10ms after b, 60ms after a
    const d = buildBrokerHelloData(reg, META, null, () => t);
    expect((d.plugins as unknown[]).length).toBe(2);
    expect(d.activePlugin).toBe('Design system'); // b is newer
    // ── legacy mirror reflects the ACTIVE plugin (b) ──
    expect(d.pluginConnected).toBe(true);
    expect(d.pluginState).toBe('connected');
    expect(d.lastHeartbeatAge).toBe(10);
    expect(d.pluginInfo).toMatchObject({ fileName: 'Design system', page: 'Buttons' });
  });

  it('with a filter: active + mirror follow the FILTERED target, list still shows all', () => {
    let t = 1_000;
    const reg = new PluginRegistry<RegistrySocket>(() => t);
    reg.register(sock(), { instanceId: 'a', fileName: 'Enterprise - Client' });
    t = 1_050;
    reg.register(sock(), { instanceId: 'b', fileName: 'Design system' }); // most-recent overall
    const d = buildBrokerHelloData(reg, META, 'enterprise', () => t);
    expect(d.activePlugin).toBe('Enterprise - Client'); // filter pins to A even though B is newer
    expect(d.pluginConnected).toBe(true);
    expect((d.plugins as unknown[]).length).toBe(2); // list is unfiltered
  });

  it('filter matching nothing → mirror disconnected, but files still listed', () => {
    const { reg, clock } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Design system' });
    const d = buildBrokerHelloData(reg, META, 'enterprise', clock);
    expect(d.activePlugin).toBeNull();
    expect(d.pluginConnected).toBe(false); // no routable target under the filter
    expect((d.plugins as unknown[]).length).toBe(1); // …but the connected file is still visible
  });
});

describe('buildBrokerHelloData — jobStatusFor (concurrency & jobs, backlog 1.1+2.6+4.3)', () => {
  it('omitting jobStatusFor keeps plugins[] byte-identical to before this wave (no runningJob/queueDepth keys)', () => {
    const { reg, clock } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Enterprise - Client' });
    const d = buildBrokerHelloData(reg, META, null, clock);
    const [row] = d.plugins as Array<Record<string, unknown>>;
    expect('runningJob' in row).toBe(false);
    expect('queueDepth' in row).toBe(false);
  });

  it('given jobStatusFor, each row gets runningJob/queueDepth keyed by ITS OWN fileSlug', () => {
    const { reg, clock } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Enterprise - Client' });
    reg.register(sock(), { instanceId: 'b', fileName: 'Design system' });
    const jobStatusFor = (slug: string) =>
      slug.includes('enterprise')
        ? { runningJob: { jobId: 'j_1_1', state: 'running' as const, cmd: 'EXEC_JS', fileSlug: slug }, queueDepth: 2 }
        : { runningJob: null, queueDepth: 0 };
    const d = buildBrokerHelloData(reg, META, null, clock, jobStatusFor);
    const rows = d.plugins as Array<{ fileName: string | null; runningJob: unknown; queueDepth: number }>;
    const enterprise = rows.find((r) => r.fileName === 'Enterprise - Client')!;
    const ds = rows.find((r) => r.fileName === 'Design system')!;
    expect(enterprise.runningJob).toMatchObject({ jobId: 'j_1_1' });
    expect(enterprise.queueDepth).toBe(2);
    // An idle file reports null + 0 explicitly — never an omitted key.
    expect(ds.runningJob).toBeNull();
    expect(ds.queueDepth).toBe(0);
  });
});

describe('buildBrokerHelloData — persisted mutation gates', () => {
  it('keeps disconnected rows and adds a live annotation only when an exact raw file key is connected', () => {
    const { reg, clock } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Connected', fileKey: 'RawA' });
    const gates: MutationGateStatus = {
      health: { state: 'healthy', path: '/tmp/mutation-gates.json' },
      gates: [
        { fileKey: 'RawA', state: 'paused', lastTransitionRevision: 2 },
        { fileKey: 'RawB', state: 'open', lastTransitionRevision: 5 },
      ],
    };

    const data = buildBrokerHelloData(reg, META, null, clock, undefined, gates);
    expect(data.mutationGateStoreHealth).toEqual(gates.health);
    expect(data.mutationGates).toEqual([
      { fileKey: 'RawA', state: 'paused', lastTransitionRevision: 2, connected: true },
      { fileKey: 'RawB', state: 'open', lastTransitionRevision: 5 },
    ]);
  });
});

describe('buildBrokerHelloData — senderMismatchCount (issue #15, PR #14 review)', () => {
  it('zero mismatches → the key is OMITTED, keeping the payload byte-identical to before this field existed', () => {
    const { reg, clock } = seed();
    const d = buildBrokerHelloData(reg, { ...META, senderMismatchCount: 0 }, null, clock);
    expect('senderMismatchCount' in d).toBe(false);
  });

  it('a nonzero count surfaces verbatim — the same "discarded thing gets a machine-readable counter" contract as resultDropped/lateReplyCount', () => {
    const { reg, clock } = seed();
    const d = buildBrokerHelloData(reg, { ...META, senderMismatchCount: 3 }, null, clock);
    expect(d.senderMismatchCount).toBe(3);
  });
});

describe('buildBrokerHelloData — legacyMigrationDeferred (issue #7 fix round, reviewer finding 1)', () => {
  it('false → the key is OMITTED, keeping the payload byte-identical to before this field existed', () => {
    const { reg, clock } = seed();
    const d = buildBrokerHelloData(reg, { ...META, legacyMigrationDeferred: false }, null, clock);
    expect('legacyMigrationDeferred' in d).toBe(false);
  });

  it('true surfaces verbatim — same "discarded/stuck thing gets a machine-readable flag" contract as senderMismatchCount', () => {
    const { reg, clock } = seed();
    const d = buildBrokerHelloData(reg, { ...META, legacyMigrationDeferred: true }, null, clock);
    expect(d.legacyMigrationDeferred).toBe(true);
  });
});

describe('noPluginMessage', () => {
  const envFilter = (value: string): RouteFilter => ({ value, exact: false, source: 'env', kind: 'name' });
  const flagFilter = (value: string): RouteFilter => ({ value, exact: true, source: 'flag', kind: 'name' });
  const instanceFilter = (value: string): RouteFilter => ({ value, exact: true, source: 'flag', kind: 'instance' });

  it('no filter → the plain nudge', () => {
    const { reg } = seed();
    expect(noPluginMessage(reg, null)).toBe('no Figma plugin connected — open the figma-agent plugin in Figma');
  });

  it('env filter + other files connected → names FIGMA_AGENT_FILE and lists the files', () => {
    const { reg } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Design system' });
    reg.register(sock(), { instanceId: 'b', fileName: 'Marketing site' });
    const msg = noPluginMessage(reg, envFilter('enterprise'));
    expect(msg).toContain('FIGMA_AGENT_FILE="enterprise"');
    expect(msg).toContain('Design system');
    expect(msg).toContain('Marketing site');
    expect(msg).toContain('unset FIGMA_AGENT_FILE');
  });

  it('--file filter + other files connected → names --file, lists the files, suggests dropping --file', () => {
    const { reg } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Design system' });
    reg.register(sock(), { instanceId: 'b', fileName: 'Marketing site' });
    const msg = noPluginMessage(reg, flagFilter('Definitely Not A File'));
    expect(msg).toContain('--file "Definitely Not A File"');
    expect(msg).toContain('Design system');
    expect(msg).toContain('Marketing site');
    expect(msg).toContain('drop --file');
    expect(msg).not.toContain('FIGMA_AGENT_FILE');
  });

  it('filter but nothing connected → falls back to the plain nudge', () => {
    const { reg } = seed();
    expect(noPluginMessage(reg, envFilter('enterprise'))).toBe('no Figma plugin connected — open the figma-agent plugin in Figma');
  });

  it('--instance filter matching nothing → names the instanceId, points at `status`, never lists files', () => {
    const { reg } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Design system' });
    const msg = noPluginMessage(reg, instanceFilter('p_9_999'));
    expect(msg).toBe('--instance "p_9_999" matches no connected plugin — it may have disconnected; run `status` for live instanceIds.');
    expect(msg).not.toContain('Design system');
  });
});

// Broker-observed session coverage — the two facts no plugin can report about itself
// (session-tallies.ts). Same present-only-when-meaningful contract as
// senderMismatchCount: a clean instance's row is byte-identical to before the fields
// existed, so `figma-agent status` can only ever print a row for loss that happened.
describe('buildBrokerHelloData — the per-instance session tallies', () => {
  it('an instance with no tally keeps its row unchanged', () => {
    const { reg, clock } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Enterprise - Client' });
    const row = (buildBrokerHelloData(reg, META, null, clock, undefined, undefined, () => null)
      .plugins as Array<Record<string, unknown>>)[0];
    expect('relayDroppedFrames' in row).toBe(false);
    expect('replayedBatches' in row).toBe(false);
  });

  it('a zero tally is still no row — a measured zero and an absent count read the same to an agent', () => {
    const { reg, clock } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Enterprise - Client' });
    const row = (buildBrokerHelloData(
      reg, META, null, clock, undefined, undefined, () => ({ relayDroppedFrames: 0, replayedBatches: 0 }),
    ).plugins as Array<Record<string, unknown>>)[0];
    expect('relayDroppedFrames' in row).toBe(false);
    expect('replayedBatches' in row).toBe(false);
  });

  it('a real loss rides the row it belongs to, looked up by THIS instance id', () => {
    const { reg, clock } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Enterprise - Client' });
    reg.register(sock(), { instanceId: 'b', fileName: 'Design system' });
    const rows = buildBrokerHelloData(
      reg, META, null, clock, undefined, undefined,
      (id) => (id === 'a' ? { relayDroppedFrames: 12, replayedBatches: 3 } : null),
    ).plugins as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ instanceId: 'a', relayDroppedFrames: 12, replayedBatches: 3 });
    expect('relayDroppedFrames' in rows[1]).toBe(false);
  });

  it('a caller that knows nothing about tallies gets today\'s rows, unchanged', () => {
    const { reg, clock } = seed();
    reg.register(sock(), { instanceId: 'a', fileName: 'Enterprise - Client' });
    const row = (buildBrokerHelloData(reg, META, null, clock).plugins as Array<Record<string, unknown>>)[0];
    expect('relayDroppedFrames' in row).toBe(false);
  });
});

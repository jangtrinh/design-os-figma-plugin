// A reply larger than the pipe buffer (64 KB) must reach the caller whole even when the
// process exits right after writing it. On macOS stdout to a pipe is asynchronous, so
// without setBlocking(true) the tail is lost (issue #215). No network, no ports.
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SET_BLOCKING = '(process.stdout as unknown as { _handle?: { setBlocking?: (on: boolean) => void } })._handle?.setBlocking?.(true);';
const SIZE = 1024 * 1024;

describe('CLI stdout through a pipe', () => {
  it('main() makes stdout blocking before any command writes', () => {
    const src = readFileSync(fileURLToPath(new URL('../cli/src/figma-agent.ts', import.meta.url)), 'utf8');
    const body = src.slice(src.indexOf('async function main(): Promise<void> {'));
    const at = body.indexOf(SET_BLOCKING);
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(body.indexOf('process.stdout.write('));
    expect(at).toBeLessThan(body.indexOf("if (name === '__broker')"));
  });

  it('a 1 MB write followed by process.exit() arrives whole', () => {
    const child = `
      process.stdout._handle?.setBlocking?.(true);
      process.stdout.write(JSON.stringify({ ok: true, data: 'x'.repeat(${SIZE}) }) + '\\n');
      process.exit(0);
    `;
    const r = spawnSync(process.execPath, ['-e', child], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * SIZE });
    expect(r.status).toBe(0);
    const out = r.stdout.toString('utf8');
    expect(out.length).toBe(SIZE + 22);
    expect(JSON.parse(out).data.length).toBe(SIZE);
  });
});

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RESULT_TEXT_MAX } from '@agent-hub/shared';
import { buildTurnResult, imageExtension, inputOrigin, recordUserInput, stageImages, turnResultText } from './input.js';

const usage = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4 };
const base = { sessionId: 's1', failed: false, interrupted: false, durationMs: 10, lastText: 'answer', reportOn: true, usage };

describe('inputOrigin', () => {
  it('marks a <peer-message> as peer, anything else as human', () => {
    expect(inputOrigin('<peer-message from="x">hi</peer-message>')).toBe('peer');
    expect(inputOrigin('  \n<peer-message>hi')).toBe('peer');
    expect(inputOrigin('hello <peer-message>')).toBe('human');
    expect(inputOrigin('<peer-messages>')).toBe('human');
  });

  it('recordUserInput writes the user line with that origin', () => {
    const calls: unknown[][] = [];
    recordUserInput({ user: (...a) => calls.push(a) }, '<peer-message>x', 'u1', []);
    recordUserInput({ user: (...a) => calls.push(a) }, 'x', 'u2', []);
    expect(calls.map(c => [c[1], c[3]])).toEqual([
      ['u1', 'peer'],
      ['u2', 'human'],
    ]);
  });
});

describe('stageImages', () => {
  let dir = '';
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = '';
  });

  it('maps mime types to extensions', () => {
    expect(imageExtension('image/jpeg')).toBe('jpg');
    expect(imageExtension('image/png')).toBe('png');
    expect(imageExtension('weird')).toBe('png');
  });

  it('writes nothing and creates no folder for no images', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agent-hub-stage-'));
    expect(await stageImages([], join(dir, 'sub'), () => 'x')).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('writes each image under the name the provider chooses, in order', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agent-hub-stage-'));
    let n = 0;
    const files = await stageImages(
      [
        { mime: 'image/jpeg', data: Buffer.from('a') },
        { mime: 'image/png', data: Buffer.from('b') },
      ],
      join(dir, 'sub'),
      (_i, ext) => `${++n}.${ext}`,
    );
    expect(files).toEqual([join(dir, 'sub', '1.jpg'), join(dir, 'sub', '2.png')]);
    expect((await readFile(files[1]!)).toString()).toBe('b');
  });
});

describe('turn result', () => {
  it('success carries the text for the report only when the hub takes it', () => {
    expect(buildTurnResult(base)).toMatchObject({ subtype: 'success', isError: false, costUsd: 0, resultText: 'answer' });
    expect(buildTurnResult({ ...base, reportOn: false })).not.toHaveProperty('resultText');
  });

  it('a failed or interrupted turn has no text; the subtype follows', () => {
    expect(buildTurnResult({ ...base, failed: true, errorText: 'boom' })).toMatchObject({ subtype: 'error_during_execution', isError: true, errorText: 'boom' });
    expect(buildTurnResult({ ...base, failed: true })).not.toHaveProperty('resultText');
    const r = buildTurnResult({ ...base, interrupted: true });
    expect(r).toMatchObject({ subtype: 'interrupted', isError: false });
    expect(r).not.toHaveProperty('resultText');
  });

  it('cuts the text and the error, keeps the duration non-negative, passes the failure', () => {
    expect(turnResultText({ failed: false, interrupted: false, lastText: 'x'.repeat(RESULT_TEXT_MAX + 5), reportOn: true })).toHaveLength(RESULT_TEXT_MAX);
    expect(turnResultText({ failed: false, interrupted: false, lastText: '', reportOn: true })).toBeUndefined();
    const failure = { kind: 'auth_rejected' as const };
    const r = buildTurnResult({ ...base, failed: true, errorText: 'e'.repeat(5000), durationMs: -3, failure });
    expect(r.errorText).toHaveLength(4000);
    expect(r.durationMs).toBe(0);
    expect(r.failure).toEqual(failure);
  });
});

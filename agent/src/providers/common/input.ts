// What a provider does with a user message and with the end of a turn (change provider-unification, D2): one implementation.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RESULT_TEXT_MAX, type AgentMessage, type PayloadOf, type TurnFailure } from '@agent-hub/shared';

export type Image = { mime: string; data: Buffer };
export type InputOrigin = 'human' | 'peer';

/** A message the hub wraps in <peer-message …> is written by another session, not by the user. */
export function inputOrigin(text: string): InputOrigin {
  return /^<peer-message\b/.test(text.trim()) ? 'peer' : 'human';
}

/** The part of the mirror writer a user message needs. */
export interface UserMirror {
  user(text: string, uuid: string, images: Image[], origin: InputOrigin): void;
}

/** The hub confirms delivery by this uuid in the transcript: the line goes in before the turn starts. */
export function recordUserInput(mirror: UserMirror, text: string, uuid: string, images: Image[]): void {
  mirror.user(text, uuid, images, inputOrigin(text));
}

/** File extension of an image mime type. */
export function imageExtension(mime: string): string {
  const sub = mime.split('/')[1] ?? 'png';
  return sub === 'jpeg' ? 'jpg' : sub;
}

export function imageHash(i: Image): string {
  return createHash('sha256').update(i.data).digest('hex');
}

/**
 * Writes images to files in `dir` (created) and returns their paths. The provider names the file (`nameOf`, called in order)
 * and decides what to do with the paths: Codex passes them as localImage, Qwen as @path references.
 */
export async function stageImages(images: Image[], dir: string, nameOf: (image: Image, ext: string) => string): Promise<string[]> {
  if (!images.length) return [];
  await mkdir(dir, { recursive: true });
  return Promise.all(
    images.map(async i => {
      const file = join(dir, nameOf(i, imageExtension(i.mime)));
      await writeFile(file, i.data);
      return file;
    }),
  );
}

/** hub-subagents D2: the text of a successful turn goes to the report to the parent session, only when the hub takes it. */
export function turnResultText(o: { failed: boolean; interrupted: boolean; lastText: string; reportOn: boolean }): string | undefined {
  return !o.failed && !o.interrupted && o.lastText && o.reportOn ? o.lastText.slice(0, RESULT_TEXT_MAX) : undefined;
}

export interface TurnResultInput {
  sessionId: string;
  failed: boolean;
  interrupted: boolean;
  durationMs: number;
  errorText?: string;
  lastText: string;
  reportOn: boolean;
  usage: PayloadOf<AgentMessage, 'session.result'>['usage'];
  failure?: TurnFailure;
}

/** The payload of session.result: the same fields and limits for every provider. */
export function buildTurnResult(o: TurnResultInput): PayloadOf<AgentMessage, 'session.result'> {
  const resultText = turnResultText(o);
  return {
    sessionId: o.sessionId,
    subtype: o.failed ? 'error_during_execution' : o.interrupted ? 'interrupted' : 'success',
    isError: o.failed,
    durationMs: Math.max(0, o.durationMs),
    costUsd: 0,
    ...(o.errorText ? { errorText: o.errorText.slice(0, 4000) } : {}),
    ...(resultText ? { resultText } : {}),
    usage: o.usage,
    ...(o.failure ? { failure: o.failure } : {}),
  };
}

// provider-unification 4.3–4.5: the web reads what a provider can do from the machine's record, never from its name.
import { beforeEach, describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import type { Provider, RunnerView } from '../../api/types';
import { useStore } from '../../store';
import { providerRecord, runner, session, withRegistry } from '../../test/factories';
import { MachineLoginBanner } from '../chat/Chat';
import { contextLevel, effortLevels, needsMachineLogin, providerCan, providerModels, providerSubline, providerUnavailable, resolveProvider, runnerCapabilities } from './providers';

const MODELS = [{ value: 'm1', displayName: 'M1', efforts: ['low', 'high'] as never }];
const ALL: Provider[] = ['claude', 'codex', 'qwen'];
const machine = (...records: Parameters<typeof withRegistry>[1]): RunnerView => withRegistry(runner(), records);

describe('capabilities of a provider on a machine', () => {
  it.each(ALL)('%s: the record of the machine decides, the same way for every provider', provider => {
    const r = machine(providerRecord(provider, { capabilities: { effort: true, contextUsage: 'summary' } }));
    expect(providerCan(r, provider, 'effort')).toBe(true);
    expect(providerCan(r, provider, 'subscriptions')).toBe(false);
    expect(contextLevel(r, provider)).toBe('summary');
    expect(effortLevels(r, provider, MODELS, 'm1')).toEqual(['low', 'high']);
    expect(effortLevels(r, provider, MODELS, 'other')).toEqual([]);
  });

  it.each(ALL)('%s: a record without the capability gives no effort even when the model names levels', provider => {
    const r = machine(providerRecord(provider, { capabilities: {} }));
    expect(effortLevels(r, provider, MODELS, 'm1')).toEqual([]);
    expect(contextLevel(r, provider)).toBeUndefined();
  });

  it('no record: the machine-login provider keeps the capabilities of the protocol of its agent, the others have none', () => {
    const r = runner({ protocolVersion: '1.22' });
    expect(runnerCapabilities(r, 'claude')).toMatchObject({ effort: true, subscriptions: true });
    expect(runnerCapabilities(r, 'codex')).toEqual({});
    expect(runnerCapabilities(r, 'qwen')).toEqual({});
    expect(runnerCapabilities(undefined, 'claude')).toEqual({});
  });

  it('models: what the machine reported; the machine-login provider reports none yet and takes the hub list', () => {
    const hub = [{ value: 'opus', displayName: 'Opus' }];
    const r = machine(providerRecord('codex', { models: [{ value: 'gpt', displayName: 'GPT' }] }), providerRecord('qwen'));
    expect(providerModels(r, 'codex', hub)).toEqual([{ value: 'gpt', displayName: 'GPT' }]);
    expect(providerModels(r, 'claude', hub)).toEqual(hub);
    expect(providerModels(r, 'qwen', hub)).toEqual([]);
  });

  it('models: an empty list of the machine falls back to the hub list; an entry without a name shows its value', () => {
    const hub = [{ value: 'opus', displayName: 'Opus' }];
    const r = machine(providerRecord('claude', { models: [] }), providerRecord('codex', { models: [{ value: 'gpt', displayName: '' }] }), providerRecord('qwen', { models: [] }));
    expect(providerModels(r, 'claude', hub)).toEqual(hub);
    expect(providerModels(r, 'codex', hub)).toEqual([{ value: 'gpt', displayName: 'gpt' }]);
    // a provider that reports its own list and has none: nothing to offer, the hub list is not its
    expect(providerModels(r, 'qwen', hub)).toEqual([]);
  });

  it('the second line of an option: the endpoint, else the account, else the vendor', () => {
    const r = machine(providerRecord('codex', { account: { email: 'a@b.c', plan: 'pro' } }), providerRecord('qwen'));
    expect(providerSubline(r, 'qwen')).toBe('свой эндпоинт модели');
    expect(providerSubline(r, 'codex')).toBe('a@b.c · pro');
    expect(providerSubline(r, 'claude')).toBe('Anthropic');
  });
});

describe('can the provider start on the machine (the rule of the hub)', () => {
  it('machine-login: never blocked, with or without a record', () => {
    expect(providerUnavailable(runner(), 'claude')).toBeNull();
    expect(providerUnavailable(machine(providerRecord('claude', { login: 'rejected' })), 'claude')).toBeNull();
  });

  it('endpoint: needs the record and its login ok; a subscription changes nothing', () => {
    expect(providerUnavailable(runner(), 'qwen')).toMatch(/нет на машине/);
    expect(providerUnavailable(machine(providerRecord('qwen', { login: 'rejected' })), 'qwen', true)).toMatch(/эндпоинт модели не отвечает/);
    expect(providerUnavailable(machine(providerRecord('qwen')), 'qwen')).toBeNull();
  });

  it('device-code: needs the record; not signed in is fine only under a subscription of the registry', () => {
    expect(providerUnavailable(runner(), 'codex')).toMatch(/нет на машине/);
    const r = machine(providerRecord('codex', { login: 'missing' }));
    expect(providerUnavailable(r, 'codex', false)).toMatch(/нет входа в Codex/);
    expect(providerUnavailable(r, 'codex', true)).toBeNull();
    expect(providerUnavailable(machine(providerRecord('codex')), 'codex', false)).toBeNull();
  });

  it('a form starts with the wanted provider when it can start, else with the first one that can; none chosen — the first', () => {
    const none = () => false;
    const r = machine(providerRecord('qwen', { login: 'rejected' }));
    expect(resolveProvider(r, 'codex', none)).toBe('claude');
    expect(resolveProvider(r, null, none)).toBe('claude');
    expect(resolveProvider(r, 'qwen', none)).toBe('claude');
    expect(resolveProvider(machine(providerRecord('qwen')), 'qwen', none)).toBe('qwen');
  });
});

describe('«Нет входа» of the machine', () => {
  beforeEach(() => useStore.setState(useStore.getInitialState(), true));

  it('only the provider that signs in with the account of the machine can need it', () => {
    for (const provider of ALL) {
      const r = machine(providerRecord(provider, { login: 'missing' }));
      expect(needsMachineLogin(r, provider)).toBe(provider === 'claude');
    }
    expect(needsMachineLogin(machine(providerRecord('claude', { login: 'ok' })), 'claude')).toBe(false);
  });

  it.each(ALL)('the banner of a %s session names the provider; it shows for the machine-login one only', provider => {
    const r = withRegistry(runner({ id: 'vm', os: 'Ubuntu 24.04' }), [providerRecord(provider, { login: 'missing' })]);
    useStore.setState({ runners: [r] });
    const { container } = render(<MachineLoginBanner s={session({ runnerId: 'vm', provider })} />);
    if (provider === 'claude') expect(container).toHaveTextContent('Нет входа в Claude на');
    else expect(container).toBeEmptyDOMElement();
  });
});

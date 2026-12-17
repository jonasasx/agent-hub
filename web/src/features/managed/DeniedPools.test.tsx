// Change managed-open-access, spec managed-pool-access «Сотрудник без допуска видит причину»: the pools the user may not use, in the «Машины» window.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { mockFetch, resetStore } from '../../test/factories';
import { useStore } from '../../store';
import { MachinesWindow } from '../machines/MachinesWindow';
import { managedRunner } from './fixtures';

const DENIED = { pools: [{ id: 'pool-9', name: 'Корпоративные машины', hint: 'Запросите доступ у отдела ИТ' }] };

describe('«Машины» for a user without access to a pool', () => {
  beforeEach(resetStore);
  afterEach(() => vi.unstubAllGlobals());

  it('shows the pool with the text of the administrator and no action', async () => {
    mockFetch({ 'GET /api/managed/denied': () => ({ status: 200, body: DENIED }) });
    render(<MachinesWindow />);
    const list = await screen.findByRole('list', { name: 'Нет допуска' });
    const row = within(list).getByRole('listitem');
    expect(row).toHaveTextContent('Корпоративные машины');
    expect(row).toHaveTextContent('Нет допуска');
    expect(row).toHaveTextContent('Запросите доступ у отдела ИТ');
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('stands beside the machines the user has', async () => {
    mockFetch({ 'GET /api/managed/denied': () => ({ status: 200, body: DENIED }) });
    useStore.setState({ runners: [managedRunner({ phase: 'running' })] });
    render(<MachinesWindow />);
    expect(await screen.findByRole('list', { name: 'Нет допуска' })).toBeInTheDocument();
    expect(screen.getAllByRole('list')).toHaveLength(2);
  });

  it('an older hub (404) or a failed request shows nothing', async () => {
    mockFetch({ 'GET /api/managed/denied': () => ({ status: 404, body: { error: 'not_found' } }) });
    render(<MachinesWindow />);
    await vi.waitFor(() => expect(screen.getByText('Машин пока нет')).toBeInTheDocument());
    expect(screen.queryByRole('list', { name: 'Нет допуска' })).toBeNull();
  });
});

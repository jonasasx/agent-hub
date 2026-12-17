/**
 * Change managed-open-access, spec managed-pool-access «Сотрудник без допуска видит причину»: the pools the user may not use and the administrator
 * explained to him, as inactive lines in the «Машины» window — the name, «Нет допуска» and the text of the administrator. A pool without a hint is not
 * told by the hub. A hub without the list (404) or a failed request shows nothing.
 */
import { useEffect, useState } from 'react';
import type { ManagedDeniedPool } from '../../api/types';
import { useT } from '../../i18n';
import { managedApi } from './managedApi';

/** The denied pools of the user, read once when the window opens. */
export function useDeniedPools(): ManagedDeniedPool[] {
  const [pools, setPools] = useState<ManagedDeniedPool[]>([]);
  useEffect(() => {
    let live = true;
    managedApi
      .denied()
      .then(r => {
        // a hub that answers something else (a proxy page, an older shape) shows nothing
        if (live) setPools(Array.isArray(r?.pools) ? r.pools : []);
      })
      .catch(() => {
        if (live) setPools([]);
      });
    return () => {
      live = false;
    };
  }, []);
  return pools;
}

export function DeniedPools({ pools }: { pools: ManagedDeniedPool[] }) {
  const t = useT();
  if (!pools.length) return null;
  return (
    <ul className="denied-pools" aria-label={t('managed.denied.label')}>
      {pools.map(p => (
        <li key={p.id} className="denied-pool">
          <span className="denied-pool-name">{p.name}</span>
          <span className="denied-pool-label">{t('managed.denied.label')}</span>
          <span className="denied-pool-hint">{p.hint}</span>
        </li>
      ))}
    </ul>
  );
}

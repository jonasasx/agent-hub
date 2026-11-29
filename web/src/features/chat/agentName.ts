import { createContext, useContext } from 'react';
import { PROVIDER_LABELS, type Provider } from '../../api/types';
import { t } from '../../i18n';

/** provider-parity: the provider of the session whose feed is drawn — its name and mark in answers, questions, plans, permissions. Null — no session around. */
export const AgentProvider = createContext<Provider | null>(null);

/** The name of the agent in the feed: the label of the session's provider; outside a session, the generic «Агент». */
export function useAgentLabel(): string {
  const provider = useContext(AgentProvider);
  return provider ? PROVIDER_LABELS[provider] : t('newSession.provider.label');
}

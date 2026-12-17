// Managed machines (change `compute-providers`, design D1): the built-in providers plus the modules listed in MANAGED_PROVIDER_MODULES. A module that
// fails to import, exports another version of the contract, an incomplete provider or repeats an id is logged as an error and skipped; the hub goes on,
// and the pools of a missing provider get the status `provider_missing`.
// Requirement: Провайдеры управляемых машин и модули
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ManagedProviderView } from '@agent-hub/shared';
import { MANAGED_PROVIDER_CONTRACT, providerProblem, type ManagedLog, type ManagedProvider } from './provider.js';

export type ModuleImporter = (specifier: string) => Promise<unknown>;

/** A path (absolute, `./`, `../`) is imported as a file URL, anything else as a package name. */
export function moduleSpecifier(name: string): string {
  if (isAbsolute(name) || name.startsWith('./') || name.startsWith('../')) return pathToFileURL(name).href;
  return name;
}

const defaultImporter: ModuleImporter = specifier => import(specifier);

export class ManagedProviderRegistry {
  private readonly byId = new Map<string, ManagedProvider>();

  constructor(builtIn: ManagedProvider[] = []) {
    for (const p of builtIn) this.byId.set(p.id, p);
  }

  /** Loads each module in order; a failure is logged with the name of the module and the module is skipped whole. */
  async load(modules: string[], log: ManagedLog, importer: ModuleImporter = defaultImporter): Promise<void> {
    for (const name of modules) {
      try {
        const mod = (await importer(moduleSpecifier(name))) as { contract?: unknown; providers?: unknown } | null;
        if (!mod || mod.contract !== MANAGED_PROVIDER_CONTRACT) {
          throw new Error(`the module exports contract ${String(mod?.contract)}, the hub needs ${MANAGED_PROVIDER_CONTRACT}`);
        }
        if (!Array.isArray(mod.providers) || mod.providers.length === 0) throw new Error('the module exports no providers');
        const ids = new Set<string>();
        for (const p of mod.providers as unknown[]) {
          const problem = providerProblem(p);
          if (problem) throw new Error(`incomplete provider: ${problem}`);
          const id = (p as ManagedProvider).id;
          if (this.byId.has(id) || ids.has(id)) throw new Error(`the provider id ${id} is already taken`);
          ids.add(id);
        }
        for (const p of mod.providers as ManagedProvider[]) this.byId.set(p.id, p);
        log.info({ module: name, providers: [...ids] }, 'managed provider module loaded');
      } catch (err) {
        log.error({ module: name, err: (err as Error).message }, 'managed provider module failed to load');
      }
    }
  }

  get(id: string): ManagedProvider | undefined {
    return this.byId.get(id);
  }

  list(): ManagedProvider[] {
    return [...this.byId.values()];
  }

  views(): ManagedProviderView[] {
    return this.list().map(p => ({ id: p.id, label: p.label, settingsSchema: p.settingsSchema as unknown as Record<string, unknown> }));
  }
}

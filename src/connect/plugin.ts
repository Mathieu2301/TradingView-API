import { InvalidArgumentError } from '../core/errors.js';
import type { Provider } from '../core/provider.js';
import { registerFillSource, type FillSource } from '../history/import/index.js';
import type { ProviderDefinition } from './define.js';
import { registerProvider } from './registry.js';

/** What a plugin file exports (as its default export): sources of candles, of fills, or both. */
export interface TickwirePlugin {
  providers?: readonly (Provider | ProviderDefinition)[];
  /** Venue name → function returning the trader's fills. */
  fillSources?: Readonly<Record<string, FillSource>>;
}

export interface PluginRegistration {
  providers: string[];
  fillSources: string[];
}

const isPlugin = (v: object): v is TickwirePlugin => 'providers' in v || 'fillSources' in v;

/**
 * Register what a plugin offers. Accepts a `TickwirePlugin`, or a single provider or provider definition.
 * Plugins need no dependency on tickwire: a definition is a plain object.
 */
export function usePlugin(plugin: TickwirePlugin | Provider | ProviderDefinition): PluginRegistration {
  if (typeof plugin !== 'object' || plugin === null) throw new InvalidArgumentError('A plugin is an object: { providers, fillSources }, a provider, or a provider definition');
  const done: PluginRegistration = { providers: [], fillSources: [] };
  if (!isPlugin(plugin)) {
    done.providers.push(registerProvider(plugin));
    return done;
  }
  for (const p of plugin.providers ?? []) done.providers.push(registerProvider(p));
  for (const [venue, source] of Object.entries(plugin.fillSources ?? {})) {
    registerFillSource(venue, source);
    done.fillSources.push(venue.toLowerCase());
  }
  return done;
}

/**
 * Load a plugin file (an ES module, by path) and register its default export. A module that registers its
 * sources itself, with no default export, is fine too. Only files the user names are loaded.
 */
export async function loadPlugin(path: string): Promise<PluginRegistration> {
  const { pathToFileURL } = await import('node:url');
  const { resolve } = await import('node:path');
  const mod = (await import(pathToFileURL(resolve(path)).href)) as { default?: unknown };
  if (mod.default === undefined) return { providers: [], fillSources: [] };
  return usePlugin(mod.default as TickwirePlugin);
}

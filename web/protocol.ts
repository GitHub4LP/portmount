export const CONFIG_CACHE = 'proxy-toolkit-config-v2';
const strategies = ['none', 'subpath', 'tunnel', 'hybrid', 'root'] as const;
export type Strategy = typeof strategies[number];

export interface Configuration {
  strategy: Strategy;
  decodeDepth: number;
  slashExtraDecoding: boolean;
  builtin: boolean;
  wsFallback: boolean;
}

export type Command =
  | { type: 'INITIALIZE'; data: Configuration; visit?: string }
  | { type: 'CONFIGURE'; data: Configuration; reload?: boolean }
  | { type: 'GET_CONFIG' };
export type Acknowledgement = { ok: true } | { ok: false; error: string };
export type FirstDocument = { type: 'FIRST_DOCUMENT'; id: string };

export function isStrategy(value: unknown): value is Strategy {
  return strategies.some(mode => mode === value);
}

export function normalizeConfiguration(data: Partial<Configuration> = {}): Configuration {
  // Allow omitted fields but reject invalid values before replacing the active configuration.
  const { strategy = 'none', decodeDepth = 0, slashExtraDecoding = false, builtin = true, wsFallback = false } = data;
  if (!isStrategy(strategy) || !Number.isInteger(decodeDepth) || decodeDepth < 0 || decodeDepth > 8 ||
      typeof slashExtraDecoding !== 'boolean' || typeof builtin !== 'boolean' || typeof wsFallback !== 'boolean') {
    throw new TypeError('Invalid proxy configuration');
  }
  return { strategy, decodeDepth, slashExtraDecoding, builtin, wsFallback };
}

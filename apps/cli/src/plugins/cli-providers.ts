import {
  type ProviderAdmin, type ResolvedAdapter, type ProviderRegistry, type MatbotPlugin, type ProviderConfig,
  type ProviderEntry, type ToolContext, isProviderAlias,
} from '@matatbread/matbot-plugin-api';
import { getRegisteredPlugins, getSpecifierForPlugin } from '@matatbread/matbot-core';
import { readFile, writeFile }                               from 'node:fs/promises';
import { fileURLToPath }                                     from 'node:url';
import path                                                  from 'node:path';

/**
 * The CLI's provider profiles for core's `provider` tool: matbot.yaml's `providers:`, edited a block at a
 * time, with the live registry changed alongside.
 *
 * An adapter is named by whatever the model has to hand — its package name, the path matbot.yaml lists it
 * under, its resolved file URL, a differently spelled path — so all of them are resolved here, to what is
 * written: the package name when it resolves (location-independent), else a path, for a local unpublished
 * adapter whose bare name would not load and would crash startup.
 */
export function cliProviders(
  configPath:            string,
  providers:             ProviderRegistry,
  pluginNameToOrigPath?: Map<string, string>,
  nameResolves?:         (pluginName: string) => boolean,
): ProviderAdmin {
  const projectDir = path.dirname(configPath);
  const config     = path.basename(configPath);
  const asAvailable = (p: MatbotPlugin): ResolvedAdapter | undefined => {
    const module = yamlSpecifierFor(p.name, projectDir, pluginNameToOrigPath, nameResolves);
    return module === undefined ? undefined : {
      label: p.manifest?.description ? `${p.name} — ${p.manifest.description}` : p.name,
      module,
      ...(p.provider !== undefined ? { provider: p.provider } : {}),
    };
  };

  return {
    providers,
    get available() {
      return getRegisteredPlugins().filter(p => p.provider !== undefined).flatMap(p => asAvailable(p) ?? []);
    },

    async adapter(mod: string, ctx: ToolContext) {
      const loaded = findLoadedAdapter(mod, projectDir, pluginNameToOrigPath);
      if (loaded !== undefined) return asAvailable(loaded);
      // Not loaded yet — a package or path no profile has used. Loaded, not added to `plugins:`: a profile
      // names its adapter's module, which is loaded when the profile is first used.
      try {
        const justLoaded = await ctx.loadPlugin(mod);
        if (justLoaded.provider === undefined) return undefined;
        pluginNameToOrigPath?.set(justLoaded.name, mod);
        return { label: justLoaded.name, module: nameResolves?.(justLoaded.name) ? justLoaded.name : mod, provider: justLoaded.provider };
      } catch {
        return undefined;
      }
    },

    async add(cfg: ProviderConfig) {
      await addProviderToConfig(configPath, buildProviderBlock(cfg));
      providers.register(cfg);
    },

    async update(next: ProviderConfig) {
      if (!await writeProviderBlock(configPath, next)) {
        throw new Error(`Profile "${next.name}" is not defined in ${config} — it was contributed at runtime (e.g. replayed by a storage backend), so its definition lives elsewhere and cannot be edited here.`);
      }
      providers.register(next);
    },

    async remove(name: string) {
      if (!await removeProviderFromConfig(configPath, name)) {
        throw new Error(`Failed to locate "${name}" in ${config}.`);
      }
      return providers.remove(name);
    },

    async alias(name: string, target: string) {
      const next = { name, alias: target };
      if (!providers.has(name)) await addProviderToConfig(configPath, buildAliasBlock(name, target));
      else if (!await writeProviderBlock(configPath, next)) {
        throw new Error(`Alias "${name}" is not defined in ${config} — it was contributed at runtime, so its definition lives elsewhere and cannot be edited here.`);
      }
      providers.register(next);
    },

    async probe(endpoint: string) {
      try {
        await fetch(endpoint, { method: 'HEAD', signal: AbortSignal.timeout(5_000) });
        return undefined;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    },

    unstorable: unrepresentableYamlValue,

    updateNote: `the profile's block in ${config} is rewritten; comments inside it are lost`,

    description: `On this host profiles are kept in ${config}'s \`providers:\` and the key in the vault; an ` +
                 `update regenerates the profile's block, so comments inside that one block are lost.`,
  };
}

const pathLike = (s: string): boolean => s.startsWith('.') || s.startsWith('/') || path.isAbsolute(s);

// The path part of a resolved specifier, or undefined if it isn't a file: URL.
function resolvedEntryPath(name: string): string | undefined {
  const resolved = getSpecifierForPlugin(name);
  if (resolved?.startsWith('file:')) return fileURLToPath((resolved.split('?')[0]) ?? resolved);
  return undefined;
}

// Find the already-loaded provider adapter that `mod` refers to, in any of the forms
// the LLM might use: canonical name, recorded YAML specifier, resolved file URL, or a
// differently-spelled path (absolute vs relative, trailing slash).
function findLoadedAdapter(
  mod:                 string,
  projectDir:          string,
  pluginNameToOrigPath?: ReadonlyMap<string, string>,
): MatbotPlugin | undefined {
  const adapters = getRegisteredPlugins().filter(p => p.provider !== undefined);

  for (const p of adapters) {
    if (mod === p.name) return p;
    if (pluginNameToOrigPath?.get(p.name) === mod) return p;
    if (getSpecifierForPlugin(p.name) === mod) return p;
  }

  if (pathLike(mod)) {
    const target = path.resolve(projectDir, mod);
    for (const p of adapters) {
      const entry = resolvedEntryPath(p.name);
      if (entry !== undefined && (entry === target || entry.startsWith(target + path.sep))) return p;
    }
  }
  return undefined;
}

// The YAML-valid specifier to write for an already-loaded adapter. Prefer the canonical package
// name — the location-independent form, resolvable whether matbot is installed or run from a
// checkout (the host's `nameResolves` predicate confirms this, since only the host knows the CLI's
// own install can resolve a bundled adapter's name). Otherwise fall back to the human-authored yaml
// string, then a relative path derived from the resolved entry — the only forms that work for a
// local, unpublished adapter whose name resolves nowhere.
function yamlSpecifierFor(
  name:                 string,
  projectDir:           string,
  pluginNameToOrigPath?: ReadonlyMap<string, string>,
  nameResolves?:         (pluginName: string) => boolean,
): string | undefined {
  if (nameResolves?.(name)) return name;
  const orig = pluginNameToOrigPath?.get(name);
  if (orig !== undefined) return orig;
  const entry = resolvedEntryPath(name);
  if (entry !== undefined) return './' + path.relative(projectDir, entry).replace(/\\/g, '/');
  // No file: URL — the adapter resolved as a real npm package, so its name is valid.
  return getSpecifierForPlugin(name);
}

function appendYamlFields(obj: Record<string, unknown>, indent: string, lines: string[]): void {
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      lines.push(`${indent}${k}:`);
      appendYamlFields(v as Record<string, unknown>, `${indent}  `, lines);
    } else if (Array.isArray(v)) {
      lines.push(`${indent}${k}:`);
      for (const item of v) lines.push(`${indent}  - ${String(item)}`);
    } else {
      lines.push(`${indent}${k}: ${String(v)}`);
    }
  }
}

// `credentials` is written verbatim as the map it already is, rather than reconstructed from an env-var
// name and a key. `update` regenerates a whole block from the stored profile, and the credential is the
// one field it is not allowed to touch — a map in, the same map out, with nothing in between that could
// mangle a `${NAME}` reference or (a config may hold one) a literal key.
function buildProviderBlock(opts: {
  name:         string;
  module:       string;
  model:        string;
  endpoint?:    string;
  credentials?: Record<string, string>;
  parameters?:  Record<string, unknown>;
  maxRounds?:   number;
}): string {
  const lines = [
    `  ${opts.name}:`,
    `    module: ${opts.module}`,
    ...(opts.endpoint !== undefined ? [`    endpoint: ${opts.endpoint}`] : []),
    `    model: ${opts.model}`,
  ];
  if (opts.credentials !== undefined && Object.keys(opts.credentials).length > 0) {
    lines.push(`    credentials:`);
    for (const [k, v] of Object.entries(opts.credentials)) lines.push(`      ${k}: ${v}`);
  }
  if (opts.maxRounds !== undefined) {
    lines.push(`    maxRounds: ${opts.maxRounds}`);
  }
  if (opts.parameters && Object.keys(opts.parameters).length > 0) {
    lines.push(`    parameters:`);
    appendYamlFields(opts.parameters, '      ', lines);
  }
  return lines.join('\n') + '\n';
}

function buildAliasBlock(name: string, target: string): string {
  return `  ${name}:\n    alias: ${target}\n`;
}

/**
 * Why this config cannot be written to matbot.yaml and read back as itself — `undefined` when it can.
 * The `unstorableKey` idiom: return the rule, for whoever must now pick another value.
 *
 * The config parser strips `#` to end-of-line before it tokenises, quotes included, so a value carrying
 * one is not representable at all and no amount of escaping here would make it so. That matters because
 * `update` regenerates a block from values that already round-tripped once: writing the truncation would
 * change a value the caller never asked to change, and the next read would report the mangled version as
 * the truth. A refusal naming the field is the only honest answer.
 */
function unrepresentableYamlValue(cfg: ProviderEntry): string | undefined {
  const walk = (v: unknown, path: string): string | undefined => {
    if (typeof v === 'string' && v.includes('#')) {
      return `${path} contains "#", which matbot.yaml cannot represent — the config parser treats it as the start of a comment, in quotes or out`;
    }
    if (Array.isArray(v)) {
      for (const [i, item] of v.entries()) { const r = walk(item, `${path}[${i}]`); if (r !== undefined) return r; }
      return undefined;
    }
    if (typeof v === 'object' && v !== null) {
      for (const [k, item] of Object.entries(v)) { const r = walk(item, `${path}.${k}`); if (r !== undefined) return r; }
      return undefined;
    }
    return undefined;
  };
  const { name: _name, ...rest } = cfg;
  return walk(rest, 'provider');
}

/**
 * Replace a profile's block in matbot.yaml with one generated from `cfg`. `false` ⇒ the profile is not in
 * the file (a runtime-contributed profile — one a storage backend replayed from its own medium), and
 * nothing was written: there is no block to replace, and appending one would persist into matbot.yaml a
 * profile whose source of truth is somewhere else.
 *
 * Regenerating rather than editing in place means any comment or formatting inside that one block is
 * lost, and the block moves to the end of `providers:`. That is the accepted cost of not carrying a
 * round-tripping YAML editor; every other block in the file is untouched.
 */
export async function writeProviderBlock(configPath: string, cfg: ProviderEntry): Promise<boolean> {
  if (!await removeProviderFromConfig(configPath, cfg.name)) return false;
  await addProviderToConfig(configPath, isProviderAlias(cfg) ? buildAliasBlock(cfg.name, cfg.alias) : buildProviderBlock({
    name:   cfg.name,
    module: cfg.module,
    model:  cfg.model,
    ...(cfg.endpoint    !== undefined ? { endpoint:    cfg.endpoint    } : {}),
    ...(cfg.credentials !== undefined ? { credentials: cfg.credentials } : {}),
    ...(cfg.parameters  !== undefined ? { parameters:  cfg.parameters  } : {}),
    ...(cfg.maxRounds   !== undefined ? { maxRounds:   cfg.maxRounds   } : {}),
  }));
  return true;
}

async function addProviderToConfig(configPath: string, block: string): Promise<void> {
  const text = await readFile(configPath, 'utf8');
  const m    = /^providers:[ \t]*\n/m.exec(text);
  let updated: string;

  if (m) {
    // Walk to the end of the providers block (first non-indented, non-blank line after header).
    let endPos = m.index + m[0].length;
    while (endPos < text.length) {
      const nl   = text.indexOf('\n', endPos);
      const line = text.slice(endPos, nl === -1 ? text.length : nl);
      if (line.length > 0 && line[0] !== ' ' && line[0] !== '\t') break;
      endPos = nl === -1 ? text.length : nl + 1;
    }
    updated = text.slice(0, endPos) + block + text.slice(endPos);
  } else {
    const pi = text.search(/^plugins:[ \t]*$/m);
    updated  = pi !== -1
      ? `${text.slice(0, pi)}providers:\n${block}\n${text.slice(pi)}`
      : `providers:\n${block}\n${text}`;
  }

  await writeFile(configPath, updated, 'utf8');
}

/**
 * Delete `  name:` and the block indented beneath it. `false` ⇒ no such key, and nothing written.
 *
 * A line walk rather than the regex it replaces. That regex consumed every following line which did not
 * begin `  <non-space>` — a sibling key stopped it, but a TOP-LEVEL one did not, so removing the last
 * profile in `providers:` also deleted the header of whatever section came next and promoted that
 * section's children into `providers:`. Silent: the file still parsed, `default_settings:` had simply
 * ceased to exist and a settings namespace had become a provider profile. Indentation is what actually
 * delimits the block, so that is what this reads.
 *
 * Trailing blank lines are left in place: they separate the block from what follows, and the following
 * section is not this function's to reformat.
 */
async function removeProviderFromConfig(configPath: string, name: string): Promise<boolean> {
  const text  = await readFile(configPath, 'utf8');
  const lines = text.split('\n');

  const start = lines.findIndex(l => l.trimEnd() === `  ${name}:`);
  if (start === -1) return false;

  let last = start;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') continue;
    if (line.length - line.trimStart().length <= 2) break;   // a sibling (2) or a top-level key (0)
    last = i;
  }

  lines.splice(start, last - start + 1);
  await writeFile(configPath, lines.join('\n'), 'utf8');
  return true;
}

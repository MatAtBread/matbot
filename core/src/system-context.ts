import type {
  Session, SystemContextContributor, SystemContextPart, SystemContextRegistry,
} from '@matatbread/matbot-plugin-api';

interface TaggedContributor {
  fn:          SystemContextContributor;
  pluginName?: string;
}

/** The system prompt as sent: the parts joined, or null when there are none. */
export const joinSystemContext = (parts: readonly SystemContextPart[]): string | null =>
  parts.length > 0 ? parts.map(p => p.text).join('\n\n') : null;

export class SystemContextRegistryImpl implements SystemContextRegistry {
  private readonly _contributors: TaggedContributor[] = [];

  register(contributor: SystemContextContributor, pluginName?: string): void {
    this._contributors.push({ fn: contributor, ...(pluginName !== undefined ? { pluginName } : {}) });
  }

  removeByPlugin(pluginName: string): void {
    for (let i = this._contributors.length - 1; i >= 0; i--) {
      if (this._contributors[i]?.pluginName === pluginName) this._contributors.splice(i, 1);
    }
  }

  async parts(ctx: { session: Session; signal: AbortSignal }): Promise<SystemContextPart[]> {
    // Zipped, not indexed twice. Re-reading `_contributors` after the await pairs each text with
    // whatever now sits at that index: a plugin unloading mid-await (`removeByPlugin` splices) shifts
    // every survivor onto its predecessor's text and drops the last one, and since `build()` derives
    // from this, that corrupts the prompt actually sent — not merely the breakdown reported.
    const settled = await Promise.all(
      this._contributors.map(async c => ({ c, text: await c.fn(ctx) })));
    return settled.flatMap(({ c, text }) =>
      typeof text === 'string' && text.length > 0
        ? [{ text, ...(c.pluginName !== undefined ? { plugin: c.pluginName } : {}) }]
        : []);
  }

  // The joined form is derived from the attributed one, so the prompt the model receives and the
  // breakdown `about_matbot` reports cannot drift: there is one traversal, one filter and one join.
  async build(ctx: { session: Session; signal: AbortSignal }): Promise<string | null> {
    return joinSystemContext(await this.parts(ctx));
  }
}

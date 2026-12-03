import type { ISessionTitleResolver } from './interfaces.js';

/** A title resolver plus a live toggle (re-read on every call). */
export interface TitleSource {
  resolver: ISessionTitleResolver;
  enabled: () => boolean;
}

/**
 * Merges session titles/workspaces from several resolvers. Earlier sources win
 * on a shared session id; disabled sources are skipped.
 */
export class CompositeTitleResolver implements ISessionTitleResolver {
  constructor(private readonly sources: TitleSource[]) {}

  private active(): ISessionTitleResolver[] {
    return this.sources.filter(s => s.enabled()).map(s => s.resolver);
  }

  private async merge(read: (r: ISessionTitleResolver) => Promise<Map<string, string>>): Promise<Map<string, string>> {
    const merged = new Map<string, string>();
    for (const resolver of this.active()) {
      for (const [id, value] of await read(resolver)) {
        if (!merged.has(id)) merged.set(id, value);
      }
    }
    return merged;
  }

  async getTitle(sessionId: string): Promise<string | null> {
    for (const resolver of this.active()) {
      const title = await resolver.getTitle(sessionId);
      if (title) return title;
    }
    return null;
  }

  getAllTitles(): Promise<Map<string, string>> {
    return this.merge(r => r.getAllTitles());
  }

  getAllWorkspaces(): Promise<Map<string, string>> {
    return this.merge(r => r.getAllWorkspaces());
  }

  invalidateCache(): void {
    for (const s of this.sources) s.resolver.invalidateCache();
  }

  async isAvailable(): Promise<boolean> {
    for (const resolver of this.active()) {
      if (await resolver.isAvailable()) return true;
    }
    return false;
  }

  dispose(): void {
    for (const s of this.sources) s.resolver.dispose();
  }
}

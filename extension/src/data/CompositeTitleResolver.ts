import type { ISessionTitleResolver, ITurnTextProvider } from './interfaces.js';
import type { TurnText } from '../domain/models.js';

/** Merges per-turn text from several providers; disabled or failing ones are skipped. */
export class CompositeTurnTextProvider implements ITurnTextProvider {
  constructor(private readonly sources: { provider: ITurnTextProvider; enabled: () => boolean }[]) {}

  async getTurnTexts(sessionId: string): Promise<Map<number | string, TurnText>> {
    const merged = new Map<number | string, TurnText>();
    for (const source of this.sources.filter(s => s.enabled())) {
      const texts = await source.provider.getTurnTexts(sessionId).catch(() => new Map<number | string, TurnText>());
      for (const [key, text] of texts) {
        if (!merged.has(key)) merged.set(key, text);
      }
    }
    return merged;
  }
}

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

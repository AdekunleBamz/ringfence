import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A smart account whose owner proved control of a phone number. */
export type Link = {
  account: string;
  phone: string;
  phoneHash: string;
  verifiedAt: number;
};

/**
 * Which accounts are linked to which numbers. This is the only place phone
 * numbers live; the chain only sees the peppered hash. A JSON file is enough
 * for a single oracle; pass null to keep it in memory (tests).
 */
export class LinkStore {
  #file: string | null;
  #links = new Map<string, Link>();

  constructor(file: string | null) {
    this.#file = file;
    if (!file) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as Link[];
      for (const link of saved) this.#links.set(link.account, link);
    } catch {
      // No file yet.
    }
  }

  get(account: string): Link | undefined {
    return this.#links.get(account);
  }

  set(link: Link): void {
    this.#links.set(link.account, link);
    this.#save();
  }

  accountsForPhone(phone: string): Link[] {
    return [...this.#links.values()].filter((l) => l.phone === phone);
  }

  #save(): void {
    if (!this.#file) return;
    mkdirSync(dirname(this.#file), { recursive: true });
    writeFileSync(this.#file, JSON.stringify([...this.#links.values()], null, 2));
  }
}

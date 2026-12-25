import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BlobPreconditionFailedError, get, put } from "@vercel/blob";
import type { WalletState } from "./wallet.ts";

/** Thrown by save() when someone else saved the wallet since it was loaded. */
export class StoreConflict extends Error {}

/**
 * Keeps one JSON document per wallet. save() must refuse to overwrite a version
 * it was not based on, because that is what stops two approvals arriving
 * together from both spending the same money.
 */
export interface WalletStore {
  load(id: string): Promise<{ state: WalletState; version: string } | null>;
  /** version is null for a new wallet. */
  save(state: WalletState, version: string | null): Promise<void>;
}

/** For tests and running on one computer. With a folder, wallets survive a restart. */
export class LocalStore implements WalletStore {
  readonly #wallets = new Map<string, { json: string; version: number }>();
  readonly #folder: string | null;

  constructor(folder: string | null = null) {
    this.#folder = folder;
  }

  async load(id: string) {
    let saved = this.#wallets.get(id);
    if (!saved && this.#folder) {
      const json = await readFile(join(this.#folder, `${id}.json`), "utf8").catch(() => null);
      if (json) {
        // Another request may have loaded and changed it while we were reading.
        saved = this.#wallets.get(id) ?? { json, version: 1 };
        this.#wallets.set(id, saved);
      }
    }
    if (!saved) return null;
    return { state: JSON.parse(saved.json) as WalletState, version: String(saved.version) };
  }

  async save(state: WalletState, version: string | null): Promise<void> {
    const current = this.#wallets.get(state.id);
    if ((current ? String(current.version) : null) !== version) throw new StoreConflict();
    const next = { json: JSON.stringify(state), version: (current?.version ?? 0) + 1 };
    this.#wallets.set(state.id, next);
    if (this.#folder) {
      await mkdir(this.#folder, { recursive: true });
      const file = join(this.#folder, `${state.id}.json`);
      await writeFile(`${file}.${next.version}.tmp`, next.json, { mode: 0o600 });
      await rename(`${file}.${next.version}.tmp`, file);
    }
  }
}

/** Private Vercel Blob storage, used by the hosted sandbox. */
export class BlobStore implements WalletStore {
  readonly #prefix: string;

  constructor(prefix: string) {
    this.#prefix = prefix;
  }

  async load(id: string) {
    const found = await get(`${this.#prefix}/${id}.json`, { access: "private", useCache: false });
    if (!found?.stream) return null;
    const state = (await new Response(found.stream).json()) as WalletState;
    // The CDN marks the ETag weak (W/"…") when it compresses the reply, and a
    // conditional write only matches the strong form.
    return { state, version: found.blob.etag.replace(/^W\//, "") };
  }

  async save(state: WalletState, version: string | null): Promise<void> {
    try {
      await put(`${this.#prefix}/${state.id}.json`, JSON.stringify(state), {
        access: "private",
        contentType: "application/json",
        addRandomSuffix: false,
        // A new wallet must not replace an existing one.
        ...(version === null ? {} : { allowOverwrite: true, ifMatch: version }),
      });
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) throw new StoreConflict();
      throw error;
    }
  }
}

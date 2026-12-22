/**
 * Following the Workspace while the page is shown (`follow(scope)` from
 * the `ui` part's `onDidShow`, `unfollow()` from its `onDidHide`): the
 * folder and the repository's `HEAD` and refs with `std/watch`, where the
 * files are, and the core's `state` events (marks changed by another
 * front-end). Each change asks the core again for the followed scope's
 * files and, when they differ from what was last said, tells the `ui`
 * part (`review.changed`).
 *
 * Reads never run twice at once: a change during one reads once more after.
 * A change the part makes itself (`during`) is read once, when it is made.
 */
import type { Scope } from "./protocol.js";

export interface Watch {
  readonly mode: string;
  readonly reason?: string;
  close(): void;
}

export interface FollowPorts {
  /** Starts following the folder (`watchFolder`) and `HEAD` (`watchGit`). */
  readonly watch: (onSettled: () => Promise<void>) => Promise<readonly Watch[]>;
  /** Reads the scope's files again and says so when they changed. */
  readonly read: (scope: Scope) => Promise<void>;
  readonly log: { info(text: string): void; error(text: string): void };
}

export class Follower {
  readonly #ports: FollowPorts;
  #scope: Scope | undefined;
  #watches: readonly Watch[] = [];
  #starting: Promise<void> | undefined;
  #reading: Promise<void> | undefined;
  #again = false;
  #making = 0;

  constructor(ports: FollowPorts) {
    this.#ports = ports;
  }

  get following(): Scope | undefined {
    return this.#scope;
  }

  /**
   * Follows `scope` (another scope replaces it): it is read now, and once
   * more when the watches are armed, which on a large folder takes a while.
   */
  async follow(scope: Scope): Promise<void> {
    this.#scope = scope;
    if (this.#watches.length > 0) {
      await this.changed();
      return;
    }
    this.#starting ??= this.#arm().finally(() => (this.#starting = undefined));
    await Promise.all([this.changed(), this.#starting]);
    await this.changed();
  }

  /**
   * A change of the part's own, read once it is made: what the watches and
   * the core say of it meanwhile (`noticed`) is read with it.
   */
  async during<T>(change: () => Promise<T>): Promise<T> {
    this.#making += 1;
    try {
      return await change();
    } finally {
      this.#making -= 1;
      await this.changed();
    }
  }

  /** Stops following: the page is hidden. */
  unfollow(): void {
    this.#scope = undefined;
    for (const watch of this.#watches) watch.close();
    this.#watches = [];
  }

  /** Something is said to have changed (a watch, the core's event). */
  async noticed(): Promise<void> {
    if (this.#making === 0) await this.changed();
  }

  /** The followed scope is read again (once at a time). */
  async changed(): Promise<void> {
    if (this.#scope === undefined) return;
    if (this.#reading !== undefined) {
      this.#again = true;
      return this.#reading;
    }
    this.#reading = (async () => {
      try {
        do {
          this.#again = false;
          const scope = this.#scope;
          if (scope === undefined) return;
          await this.#ports.read(scope);
        } while (this.#again);
      } finally {
        this.#reading = undefined;
      }
    })();
    return this.#reading;
  }

  async #arm(): Promise<void> {
    const watches = await this.#ports.watch(() => this.noticed());
    if (this.#scope === undefined) {
      // Hidden while the watches were armed.
      for (const watch of watches) watch.close();
      return;
    }
    this.#watches = watches;
    for (const watch of watches) {
      this.#ports.log.info(
        `following with ${watch.mode}${watch.reason === undefined ? "" : ` (${watch.reason})`}`,
      );
    }
  }
}

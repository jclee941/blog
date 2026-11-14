import { State } from "./state";
import type { StoreOptions } from "./state";
import { ContentStore } from "./content";
import { JobStore } from "./jobs";
import { ReleaseStore } from "./releases";
import { backup } from "./backup";
import type { Lease } from "./schema";

export class BlogStore implements Disposable {
  private readonly state: State;
  readonly content: ContentStore;
  readonly jobs: JobStore;
  readonly releases: ReleaseStore;

  constructor(options: StoreOptions) {
    this.state = new State(options);
    this.content = new ContentStore(this.state);
    this.jobs = new JobStore(this.state);
    this.releases = new ReleaseStore(this.state, this.content);
  }

  /** Acquisition also reconciles crashes before any caller can mutate state. */
  acquire(owner: string, ttlMs = 900_000): Lease {
    const lease = this.state.acquire(owner, ttlMs);
    try {
      this.releases.recover(lease);
      this.jobs.recover(lease);
      return lease;
    } catch (error) {
      this.state.release(lease);
      throw error;
    }
  }

  heartbeat(lease: Lease, ttlMs = 900_000): void {
    this.state.heartbeat(lease, ttlMs);
  }
  release(lease: Lease): void {
    this.state.release(lease);
  }
  backup(lease: Lease): string {
    return backup(this.state, lease);
  }
  close(): void {
    this.state.db.close();
  }
  [Symbol.dispose](): void {
    this.close();
  }
}

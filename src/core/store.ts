import { State } from "./state";
import type { StoreOptions } from "./state";
import { ContentStore } from "./content";
import { JobStore } from "./jobs";
import type { Lease } from "./schema";

export class BlogStore implements Disposable {
  private readonly state: State;
  readonly content: ContentStore;
  readonly jobs: JobStore;

  constructor(options: StoreOptions) {
    this.state = new State(options);
    this.content = new ContentStore(this.state);
    this.jobs = new JobStore(this.state);
  }

  /** Acquisition also reconciles interrupted jobs before any caller can mutate state. */
  acquire(owner: string, ttlMs = 900_000): Lease {
    const lease = this.state.acquire(owner, ttlMs);
    try {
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
  close(): void {
    this.state.db.close();
  }
  [Symbol.dispose](): void {
    this.close();
  }
}

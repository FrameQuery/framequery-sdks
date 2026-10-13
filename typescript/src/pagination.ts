/** Cursor pagination for `GET /jobs` (DESIGN.md section 10). */

import { isObj, type Job, parseJob } from "./models.js";

export type FetchPage = (cursor: string | null) => Promise<Record<string, unknown>>;

/** One page of `jobs.list()`. `for await` over a page walks it and every following page. */
export class JobPage implements AsyncIterable<Job> {
  readonly data: Job[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly requestId: string | null;
  /** The decoded response body. */
  readonly body: Record<string, unknown>;

  constructor(
    body: Record<string, unknown>,
    private readonly fetchPage: FetchPage,
  ) {
    this.body = body;
    const data = Array.isArray(body.data) ? body.data.filter(isObj) : [];
    this.data = data.map((d) => parseJob(d));
    this.hasMore = body.hasMore === true;
    this.nextCursor = typeof body.nextCursor === "string" && body.nextCursor ? body.nextCursor : null;
    this.requestId = typeof body.requestId === "string" ? body.requestId : null;
  }

  /** `hasMore` and a `nextCursor` to follow. */
  hasNextPage(): boolean {
    return this.hasMore && this.nextCursor !== null;
  }

  /** The next page, or `null` on the last page. */
  async getNextPage(): Promise<JobPage | null> {
    if (!this.hasNextPage()) return null;
    return new JobPage(await this.fetchPage(this.nextCursor), this.fetchPage);
  }

  /** This page, then every following page. */
  async *iterPages(): AsyncGenerator<JobPage> {
    let page: JobPage | null = this;
    while (page) {
      yield page;
      page = await page.getNextPage();
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Job> {
    for await (const page of this.iterPages()) yield* page.data;
  }
}

/**
 * What `jobs.list()` returns: `await` it for the first {@link JobPage}, or `for await` it to walk
 * every job of every page. The first request is sent when you first await or iterate it.
 */
export class JobPagePromise implements PromiseLike<JobPage>, AsyncIterable<Job> {
  private first: Promise<JobPage> | null = null;

  constructor(
    private readonly fetchPage: FetchPage,
    private readonly cursor: string | null,
  ) {}

  private page(): Promise<JobPage> {
    this.first ??= this.fetchPage(this.cursor).then((body) => new JobPage(body, this.fetchPage));
    return this.first;
  }

  // biome-ignore lint/suspicious/noThenProperty: intentionally awaitable
  then<A = JobPage, B = never>(
    onfulfilled?: ((value: JobPage) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.page().then(onfulfilled, onrejected);
  }

  catch<B = never>(onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<JobPage | B> {
    return this.page().catch(onrejected);
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Job> {
    const page = await this.page();
    yield* page;
  }
}

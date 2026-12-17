/**
 * Shared offset-pagination traversal (anchor types/pagination.py
 * BasePage). One page of a list endpoint can advance itself: the
 * resource binds a fetch callback plus the offsets it actually sent,
 * and `nextPage()` / `iterPages()` walk the catalog uniformly while
 * each concrete page keeps its own item field (`models` / `files` /
 * `tasks`) exposed through `items`.
 *
 * Node has a single async client, so traversal is async-only:
 * `for await (const item of page)` yields this page's items only,
 * `for await (const p of page.iterPages())` crosses pages. The
 * anchor's sync/async misuse guards have no counterpart here.
 *
 * The callback and the requested offsets live in #private fields, so
 * they never appear in JSON.stringify(page) (anchor PrivateAttr /
 * model_dump parity).
 */

/** Page facts every concrete list page carries. */
export interface PageFactsInit {
  pageNo: number;
  pageSize: number;
  totalCount: number;
}

export abstract class Page<TItem> {
  pageNo: number;
  pageSize: number;
  totalCount: number;
  #fetchNext?: (pageNo: number, pageSize: number) => Promise<this>;
  #requestedNo?: number;
  #requestedSize?: number;

  constructor(facts: PageFactsInit) {
    this.pageNo = facts.pageNo;
    this.pageSize = facts.pageSize;
    this.totalCount = facts.totalCount;
  }

  /** The items on *this* page; each concrete page maps its own list. */
  abstract get items(): TItem[];

  /**
   * Attach the fetch callback traversal uses, plus the offsets the
   * resource actually requested. Traversal advances from the requested
   * offsets, not the parsed echo: a gateway that omits `page_no` would
   * otherwise re-request page 2 forever, and an omitted `page_size`
   * would silently change the window. Returns `this` for chaining.
   */
  bindPagination(
    fetchNext: (pageNo: number, pageSize: number) => Promise<this>,
    requestedNo?: number,
    requestedSize?: number,
  ): this {
    this.#fetchNext = fetchNext;
    this.#requestedNo = requestedNo;
    this.#requestedSize = requestedSize;
    return this;
  }

  get #cursorNo(): number {
    return this.#requestedNo ?? this.pageNo;
  }

  get #cursorSize(): number {
    return this.#requestedSize ?? this.pageSize;
  }

  /**
   * Pure offset arithmetic on the server total; stays meaningful on a
   * page built without a callback (parsed straight from a body).
   */
  get hasNextPage(): boolean {
    return this.#cursorNo * this.#cursorSize < this.totalCount;
  }

  /** The following page, or undefined at the end / without a callback. */
  async nextPage(): Promise<this | undefined> {
    if (!this.hasNextPage || this.#fetchNext === undefined) {
      return undefined;
    }
    return this.#fetchNext(this.#cursorNo + 1, this.#cursorSize);
  }

  /** Yield this page and every following one. */
  async *iterPages(): AsyncGenerator<this, void, undefined> {
    yield this;
    let next = await this.nextPage();
    while (next !== undefined) {
      yield next;
      next = await next.nextPage();
    }
  }

  /** Iterate this page's items only; use iterPages() to cross pages. */
  async *[Symbol.asyncIterator](): AsyncGenerator<TItem, void, undefined> {
    yield* this.items;
  }
}
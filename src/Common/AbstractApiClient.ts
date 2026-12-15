import ky, { type KyInstance, type Options } from 'ky';
import ApiHttpError from './Errors/ApiHttpError';

export type ApiClientErrorContext = {
  method?: string;
  pathOrUrl?: string;
};

/**
 * Transport options mirror php-api's ClientOptions and the Python
 * wexample_api AbstractGateway; every duration is in seconds.
 */
export type ApiClientOptions = Readonly<{
  baseUrl?: string | null;
  bearerToken?: string | null;
  defaultHeaders?: Record<string, string>;
  onError?: (error: unknown, context?: ApiClientErrorContext) => void | Promise<void>;
  /** Seconds a whole request may take; `false` waits indefinitely. Defaults to ky's 10 seconds. */
  timeout?: number | false;
  /**
   * Extra attempts after a transient failure, for idempotent methods only:
   * a retried POST or PATCH could apply twice on the remote.
   */
  retries?: number;
  /** Seconds before the first retry, doubled at each further attempt. */
  retryDelay?: number;
  /** Minimum seconds between two requests of the same client. */
  rateLimitDelay?: number;
  /**
   * Seconds a read waits for data the remote says it is computing (a 202
   * with a `Retry-After`, symfony-api's #[Computed]) — asked again each time
   * it says, until it is there. Defaults to two minutes.
   */
  computingWait?: number;
}>;

const IDEMPOTENT_METHODS = ['get', 'put', 'head', 'delete', 'options', 'trace'];

const READ_METHODS = ['GET', 'HEAD'];

const COMPUTING_WAIT_DEFAULT = 120;

// The entity a computation done elsewhere is written into (symfony-api's
// ComputedDataSubscriber): `<entity-name>/<id>`, its updates telling its end.
const COMPUTED_ENTITY_HEADER = 'X-Computed-Entity';

// What tells a computation's end: resolved once the entity named is updated
// — the loader's live updates —, the wait then over; `signal` aborted when
// the wait ends anyway, what it listens to let go.
// What a client says of its traffic: each request it sends to the network —
// a retry, a computation asked again, each its own —, as it leaves and as it
// is answered or fails.
export type RequestActivityListener = (event: {
  type: 'start' | 'end';
  method: string;
  url: string;
}) => void;

export type ComputingWatcher = (
  entity: { entityName: string; id: string },
  signal: AbortSignal
) => Promise<unknown>;

type NoExtra<T, U extends T> = U & Record<Exclude<keyof U, keyof T>, never>;
type ApiClientGetOptions = {
  path: string;
  options?: Options;
};
type ApiClientAbsoluteGetOptions = {
  url: string;
  options?: Options;
};
type ApiClientPostOptions = {
  path: string;
  options?: Options;
};
type ApiClientAbsolutePostOptions = {
  url: string;
  options?: Options;
};
type ApiClientPatchOptions = {
  path: string;
  options?: Options;
};
type ApiClientAbsolutePatchOptions = {
  url: string;
  options?: Options;
};
type ApiClientDeleteOptions = {
  path: string;
  options?: Options;
};
type ApiClientAbsoluteDeleteOptions = {
  url: string;
  options?: Options;
};
type ApiClientPostFormDataOptions = {
  path: string;
  formData: FormData;
  options?: Options;
};
type ApiClientFormDataFromJsonOptions = {
  path: string;
  data: unknown;
  files?: File[];
  fileKeyPrefix?: string;
  options?: Options;
};
type SetDefaultHeaderOptions = {
  name: string;
  value: string;
};

type ApiRequestErrorHandlingContext = {
  captureError?: boolean;
  onError?: (options: {
    error: unknown;
    context?: ApiClientErrorContext;
    requestError?: ApiClientBeforeErrorInput;
  }) => boolean | Promise<boolean>;
};

type ApiClientBeforeErrorInput = {
  name?: string;
  response?: Response;
  request?: Request;
  options?: {
    context?: ApiRequestErrorHandlingContext;
  };
};

export default abstract class AbstractApiClient {
  /** Path requested by checkConnection(), relative to the base URL. */
  static pingPath = '';

  public readonly baseUrl: string | null;
  protected readonly client: KyInstance;
  protected readonly absoluteClient: KyInstance;
  protected bearerToken: string | null;
  protected defaultHeaders: Record<string, string>;
  protected onError?: (error: unknown, context?: ApiClientErrorContext) => void | Promise<void>;
  protected readonly rateLimitDelay: number;
  protected readonly computingWait: number;

  protected computingWatcher: ComputingWatcher | null = null;

  protected activityListener: RequestActivityListener | null = null;
  private nextRequestAt = 0;

  protected constructor(options: ApiClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? null;
    this.bearerToken = options.bearerToken ?? null;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
    this.onError = options.onError;
    this.rateLimitDelay = options.rateLimitDelay ?? 0;
    this.computingWait = options.computingWait ?? COMPUTING_WAIT_DEFAULT;

    const hooks = {
      beforeRequest: [
        async (request: Request) => {
          await this.waitForRateLimit();

          const headers = request.headers;

          for (const [name, value] of Object.entries(this.defaultHeaders)) {
            headers.set(name, value);
          }

          if (this.bearerToken) {
            headers.set('Authorization', `Bearer ${this.bearerToken}`);
          }
        },
      ],
      afterResponse: [
        (request: Request, options: Options, response: Response) =>
          this.awaitComputed(request, options, response),
      ],
      beforeError: [
        (async (error: unknown) => {
          const httpError = error as ApiClientBeforeErrorInput;
          let mappedError: unknown = error;

          if (httpError?.name === 'HTTPError' && httpError.response) {
            mappedError = await ApiHttpError.fromResponse(httpError.response, {
              method: httpError.request?.method || 'GET',
              cause: error,
            });
          }

          if (!(await this.shouldCaptureError(httpError, mappedError))) {
            return mappedError as any;
          }

          await this.onError?.(mappedError, {
            method: httpError.request?.method,
            pathOrUrl: httpError.request?.url,
          });

          if (httpError?.name !== 'HTTPError' || !httpError.response) {
            return error as any;
          }

          return mappedError as any;
        }) as any,
      ],
    };

    const retryDelay = options.retryDelay ?? 1;
    const clientOptions: Options = {
      hooks,
      // Every request sent, told as it leaves and as it ends (`setActivityListener`).
      fetch: (input: RequestInfo | URL, init?: RequestInit) => this.trackedFetch(input, init),
      retry: {
        limit: options.retries ?? 0,
        methods: IDEMPOTENT_METHODS,
        delay: (attemptCount: number) => retryDelay * 1000 * 2 ** (attemptCount - 1),
        // beforeError has already turned ky's HTTPError into an ApiHttpError,
        // which ky's own status check no longer recognizes. Undefined keeps
        // ky's defaults: network failures retried, timeouts not.
        shouldRetry: ({ error }: { error: unknown }) =>
          error instanceof ApiHttpError ? error.isTransient() : undefined,
      },
    };

    if (options.timeout !== undefined) {
      clientOptions.timeout = options.timeout === false ? false : options.timeout * 1000;
    }

    this.client = this.baseUrl
      ? ky.create({ ...clientOptions, prefixUrl: this.baseUrl.replace(/\/+$/, '') })
      : ky.create(clientOptions);
    this.absoluteClient = ky.create(clientOptions);
  }

  /**
   * A read answered "being computed" (202 with a `Retry-After`): asked again
   * once the remote says, the answer then the one the caller gets — each
   * time it says so again, until `computingWait` seconds have passed. A
   * request that takes long is no longer a request that fails: the remote
   * computes behind its answer, the caller waits here rather than on an
   * open connection. A write answered 202 was accepted: nothing to wait for.
   *
   * Computed elsewhere, the answer may name the entity it is computed into
   * (`X-Computed-Entity`, symfony-api): with a `computingWatcher` — what the
   * application listens to records with —, asked again as soon as it is
   * updated, the `Retry-After` then the most it waits.
   */
  protected async awaitComputed(
    request: Request,
    options: Options,
    response: Response
  ): Promise<Response | undefined> {
    const retryAfter = response.headers.get('Retry-After');

    if (
      response.status !== 202 ||
      retryAfter === null ||
      !READ_METHODS.includes(request.method.toUpperCase())
    ) {
      return undefined;
    }

    const context = (options.context ?? {}) as { computingDeadline?: number };
    const deadline = context.computingDeadline ?? Date.now() + this.computingWait * 1000;
    const delay = Math.max(0, Number(retryAfter) || 0) * 1000;

    if (Date.now() + delay > deadline) {
      throw new ApiHttpError({
        status: response.status,
        statusText: response.statusText,
        url: request.url,
        method: request.method,
        message: `Still being computed after ${this.computingWait}s: ${request.method} ${request.url}`,
      });
    }

    await this.waitComputed(delay, response.headers.get(COMPUTED_ENTITY_HEADER));

    return this.absoluteClient(request.url, {
      method: request.method,
      headers: request.headers,
      context: { ...context, computingDeadline: deadline },
    });
  }

  /** Who is told of each request sent and of its end — an indicator of the traffic. */
  setActivityListener(listener: RequestActivityListener | null): void {
    this.activityListener = listener;
  }

  protected async trackedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = input instanceof Request ? input : null;
    const event = {
      method: (init?.method ?? request?.method ?? 'GET').toUpperCase(),
      url: request ? request.url : String(input),
    };

    this.activityListener?.({ type: 'start', ...event });

    try {
      return await globalThis.fetch(input, init);
    } finally {
      this.activityListener?.({ type: 'end', ...event });
    }
  }

  /** What tells the end of a computation done elsewhere (`X-Computed-Entity`); none, the `Retry-After` alone. */
  setComputingWatcher(watcher: ComputingWatcher | null): void {
    this.computingWatcher = watcher;
  }

  /**
   * `delay` milliseconds, or less: until the entity named (`<entity-name>/<id>`)
   * is told updated, when there is one and a watcher to listen to it. A watcher
   * failing only leaves the delay.
   */
  protected waitComputed(delay: number, entity: string | null): Promise<void> {
    const separator = entity?.lastIndexOf('/') ?? -1;
    const watcher = entity && separator > 0 ? this.computingWatcher : null;
    const ended = new AbortController();

    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay);

      watcher?.(
        { entityName: entity!.slice(0, separator), id: entity!.slice(separator + 1) },
        ended.signal
      )
        .then(() => {
          clearTimeout(timer);
          resolve();
        })
        .catch(() => {
          // Not heard: the delay is what is left.
        });
    }).finally(() => ended.abort());
  }

  protected async shouldCaptureError(
    error: ApiClientBeforeErrorInput,
    mappedError: unknown
  ): Promise<boolean> {
    const requestContext = error.options?.context;

    if (typeof requestContext?.onError === 'function') {
      const shouldCapture = await requestContext.onError({
        error: mappedError,
        context: {
          method: error.request?.method,
          pathOrUrl: error.request?.url,
        },
        requestError: error,
      });

      return shouldCapture !== false;
    }

    return requestContext?.captureError !== false;
  }

  static create<T extends AbstractApiClient, U extends ApiClientOptions>(
    this: new (
      options?: ApiClientOptions
    ) => T,
    options: NoExtra<ApiClientOptions, U> = {} as NoExtra<ApiClientOptions, U>
  ): T {
    // biome-ignore lint: keep subclass instantiation with `this`.
    return new this(options);
  }

  /**
   * Whether the remote answers pingPath without an error status. A failure
   * of any kind is the answer, not an error: callers use it for health checks.
   */
  async checkConnection(): Promise<boolean> {
    const pingPath = (this.constructor as typeof AbstractApiClient).pingPath;

    try {
      await this.get({ path: pingPath, options: { context: { captureError: false } } });
    } catch {
      return false;
    }

    return true;
  }

  /**
   * Delays the request so two requests are at least rateLimitDelay apart,
   * including concurrent ones which are queued one slot after the other.
   */
  protected async waitForRateLimit(): Promise<void> {
    if (this.rateLimitDelay <= 0) {
      return;
    }

    const now = Date.now();
    const sendAt = Math.max(now, this.nextRequestAt);
    this.nextRequestAt = sendAt + this.rateLimitDelay * 1000;

    if (sendAt > now) {
      await new Promise((resolve) => setTimeout(resolve, sendAt - now));
    }
  }

  get({ path, options }: ApiClientGetOptions) {
    return this.client.get(this.normalizePath(path), options);
  }

  getAbsolute({ url, options }: ApiClientAbsoluteGetOptions) {
    return this.absoluteClient.get(url, options);
  }

  post({ path, options }: ApiClientPostOptions) {
    return this.client.post(this.normalizePath(path), options);
  }

  postAbsolute({ url, options }: ApiClientAbsolutePostOptions) {
    return this.absoluteClient.post(url, options);
  }

  // A change to part of what the path names — symfony-api's `update/{id}`,
  // the body its update DTO. Not idempotent: never retried.
  patch({ path, options }: ApiClientPatchOptions) {
    return this.client.patch(this.normalizePath(path), options);
  }

  patchAbsolute({ url, options }: ApiClientAbsolutePatchOptions) {
    return this.absoluteClient.patch(url, options);
  }

  delete({ path, options }: ApiClientDeleteOptions) {
    return this.client.delete(this.normalizePath(path), options);
  }

  deleteAbsolute({ url, options }: ApiClientAbsoluteDeleteOptions) {
    return this.absoluteClient.delete(url, options);
  }

  postFormData({ path, formData, options }: ApiClientPostFormDataOptions) {
    return this.client.post(this.normalizePath(path), {
      ...options,
      body: formData,
    });
  }

  requestFormDataFromJson({
    path,
    data,
    files,
    fileKeyPrefix = 'upload_',
    options,
  }: ApiClientFormDataFromJsonOptions) {
    const formData = this.createFormDataWithJson(data, files, fileKeyPrefix);
    return this.postFormData({ path, formData, options });
  }

  createFormDataWithJson(
    data: unknown,
    files?: File[],
    fileKeyPrefix: string = 'upload_'
  ): FormData {
    const formData = new FormData();

    formData.append('data', JSON.stringify(data ?? {}));

    if (files?.length) {
      files.forEach((file, index) => {
        formData.append(`${fileKeyPrefix}${index}`, file);
      });
    }

    return formData;
  }

  setBearerToken(token: string | null): void {
    this.bearerToken = token;
  }

  setApiToken(token: string | null): void {
    this.setBearerToken(token);
  }

  getDefaultHeaders(): Record<string, string> {
    return { ...this.defaultHeaders };
  }

  setDefaultHeaders(headers: Record<string, string>): void {
    this.defaultHeaders = { ...headers };
  }

  setDefaultHeader(options: SetDefaultHeaderOptions): void {
    this.defaultHeaders[options.name] = options.value;
  }

  removeDefaultHeader(name: string): void {
    delete this.defaultHeaders[name];
  }

  protected normalizePath(path: string): string {
    if (!this.baseUrl) {
      return path;
    }

    return path.replace(/^\/+/, '');
  }
}

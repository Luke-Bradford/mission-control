/** fetch wrapper for the Mission Control server: same-origin, JSON both ways. */
import {
  OPERATOR_BOOTSTRAP_CAPABILITY_HEADER,
  OPERATOR_BOOTSTRAP_PATH,
  OPERATOR_HEADER,
  OPERATOR_TOKEN_REQUIRED,
} from "@mc/core";
import { demoSend, demoStream, isDemo } from "./demo/mode.ts";

/**
 * The only doors to the network: `send` for requests and `openStream` for the stream. In Demo
 * both answer from the simulator and nothing leaves the browser.
 */
function send(path: string, init: RequestInit): Promise<Response> {
  return isDemo() ? demoSend(path, init) : fetch(path, init);
}

export type StreamSource = Pick<EventSource, "readyState" | "close" | "addEventListener">;

export function openStream(path: string): StreamSource {
  return isDemo() ? demoStream(path) : new EventSource(path);
}

let operatorToken: string | undefined;
let operatorTokenLoad: Promise<void> | undefined;
let operatorSignedOut = false;
const operatorSessionListeners = new Set<() => void>();
const OPERATOR_TOKEN_STORAGE_KEY = "mission-control:operator-token";

function setOperatorSignedOut(signedOut: boolean): void {
  if (operatorSignedOut === signedOut) return;
  operatorSignedOut = signedOut;
  for (const listener of operatorSessionListeners) listener();
}

/** Whether this tab needs the operator to continue in the tab opened by the restarted hub. */
export const isOperatorSignedOut = (): boolean => operatorSignedOut;

/** Lets the shell show a recovery instruction as soon as authentication can no longer recover. */
export const subscribeOperatorSession = (listener: () => void): (() => void) => {
  operatorSessionListeners.add(listener);
  return () => operatorSessionListeners.delete(listener);
};

/** Records a terminal operator-token refusal. Exported so every protected request shares one state. */
export const markOperatorSignedOut = (): void => setOperatorSignedOut(true);

function storedOperatorToken(): string | undefined {
  try {
    const token = globalThis.localStorage.getItem(OPERATOR_TOKEN_STORAGE_KEY);
    return token === null || token === "" ? undefined : token;
  } catch {
    return undefined;
  }
}

function rememberOperatorToken(token: string): void {
  try {
    globalThis.localStorage.setItem(OPERATOR_TOKEN_STORAGE_KEY, token);
  } catch {
    // Private browsing or browser policy may deny storage; the current page still works.
  }
}

/** Takes the one-time page capability out of the URL before any other code can copy that URL. */
function takeBootstrapCapability(): string | undefined {
  const browser = globalThis as typeof globalThis & {
    history: { replaceState(data: unknown, unused: string, url?: string | URL | null): void };
    location: { href: string };
  };
  const url = new URL(browser.location.href);
  const capability = url.searchParams.get("bootstrap");
  if (capability === null) return undefined;
  url.searchParams.delete("bootstrap");
  browser.history.replaceState(null, "", url.pathname + url.search + url.hash);
  return capability;
}

/** Share the page-load bootstrap with early writes; an unavailable bootstrap is harmless. */
export function loadOperatorToken(recovering = false): Promise<void> {
  if (isDemo()) return Promise.resolve();
  if (operatorTokenLoad) return operatorTokenLoad;
  const capability = takeBootstrapCapability();
  if (capability === undefined) {
    operatorToken ??= storedOperatorToken();
    if (operatorToken !== undefined) return Promise.resolve();
  }
  operatorTokenLoad = request<{ token?: unknown } | null>(OPERATOR_BOOTSTRAP_PATH, {
    ...(capability === undefined
      ? {}
      : { headers: { [OPERATOR_BOOTSTRAP_CAPABILITY_HEADER]: capability } }),
  })
    .then((body) => {
      if (typeof body?.token === "string") {
        operatorToken = body.token;
        rememberOperatorToken(body.token);
        setOperatorSignedOut(false);
      }
    })
    .catch(() => {
      // A preview or an older hub may not provide the bootstrap route.
      if (recovering) markOperatorSignedOut();
    })
    .finally(() => {
      operatorTokenLoad = undefined;
    });
  return operatorTokenLoad;
}

export function forgetOperatorToken(): void {
  operatorToken = undefined;
  setOperatorSignedOut(false);
  try {
    globalThis.localStorage.removeItem(OPERATOR_TOKEN_STORAGE_KEY);
  } catch {
    // Storage may be unavailable; in-memory access is still cleared.
  }
}

/** Drops the token this request sent without erasing a newer token another tab has stored. */
function forgetRefusedOperatorToken(refusedToken: string | undefined): void {
  if (operatorToken !== refusedToken) return;
  operatorToken = undefined;
  setOperatorSignedOut(false);
  if (refusedToken === undefined) return;
  try {
    if (globalThis.localStorage.getItem(OPERATOR_TOKEN_STORAGE_KEY) === refusedToken)
      globalThis.localStorage.removeItem(OPERATOR_TOKEN_STORAGE_KEY);
  } catch {
    // Storage may be unavailable; in-memory access is still cleared.
  }
}

export class ApiError extends Error {
  readonly status: number;
  /** The parsed JSON body of the failed response, when it had one. */
  readonly body?: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** The `note` a failed response carried beside its `error`, when it is a non-empty string. */
export function errorNote(error: Error): string | null {
  if (!(error instanceof ApiError)) return null;
  const note = (error.body as { note?: unknown } | null | undefined)?.note;
  return typeof note === "string" && note !== "" ? note : null;
}

async function errorOf(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return new ApiError(
      res.status,
      typeof body.error === "string" ? body.error : `HTTP ${res.status}`,
      body,
    );
  } catch {
    // not JSON
  }
  return new ApiError(res.status, `HTTP ${res.status}`);
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  const res = await send(path, { credentials: "same-origin", ...init });
  if (!res.ok) throw await errorOf(res);
  return (await res.json()) as T;
}

export const apiGet = <T>(path: string): Promise<T> =>
  request<T>(path, { headers: { accept: "application/json" } });

/** Explicit protected JSON reads; public GETs keep their existing bootstrap-free path. */
export async function apiOperatorGet<T>(path: string): Promise<T> {
  if (!path.startsWith("/api/") || path.includes("\\"))
    throw new Error("Invalid private API path.");
  await loadOperatorToken();
  const read = (token: string | undefined) =>
    request<T>(path, {
      headers: {
        accept: "application/json",
        ...(token ? { [OPERATOR_HEADER]: token } : {}),
      },
    });
  const token = operatorToken;
  try {
    return await read(token);
  } catch (error) {
    if (
      !(error instanceof ApiError) ||
      error.status !== 401 ||
      (error.body as { error?: unknown } | undefined)?.error !== OPERATOR_TOKEN_REQUIRED
    )
      throw error;
    forgetRefusedOperatorToken(token);
    await loadOperatorToken(true);
    return read(operatorToken);
  }
}

/** Review images require the same operator token as their metadata's private retrieval route. */
export async function apiReviewImage(id: string): Promise<Blob> {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Invalid review image.");
  return operatorPng(`/api/qa/review-shots/${id}`);
}

/** Retained screenshots keep the original review image's operator authentication. */
export async function apiQaReportImage(id: string): Promise<Blob> {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid QA report image.");
  return operatorPng(`/api/qa-report-assets/${id}`);
}

/** A picture on an operator route, as a PNG blob; only paths `pictureRoute` accepted come here. */
export const apiOperatorPicture = (path: string): Promise<Blob> => operatorPng(path);

/** Retained question pictures may be PNG, JPEG or WebP; every other operator image is a PNG. */
const RASTER_TYPE = /^image\/(?:png|jpeg|webp)/;
const PNG_TYPE = /^image\/png/;

async function operatorPng(path: string): Promise<Blob> {
  await loadOperatorToken();
  const read = (token: string | undefined) =>
    send(path, {
      credentials: "same-origin",
      headers: token ? { [OPERATOR_HEADER]: token } : {},
    });
  const token = operatorToken;
  let response = await read(token);
  if (response.status === 401) {
    forgetRefusedOperatorToken(token);
    await loadOperatorToken(true);
    response = await read(operatorToken);
  }
  if (!response.ok) throw await errorOf(response);
  const type = response.headers.get("content-type") ?? "";
  if (!(path.startsWith("/api/attention-material-assets/") ? RASTER_TYPE : PNG_TYPE).test(type))
    throw new Error("The review image is not a PNG.");
  return response.blob();
}

/** POSTs always send a JSON body (`{}` when there is nothing to say): the server requires both. */
export async function apiPost<T>(path: string, body: unknown = {}): Promise<T> {
  return apiWrite<T>("POST", path, body);
}

export async function apiPut<T>(path: string, body: unknown): Promise<T> {
  return apiWrite<T>("PUT", path, body);
}

/** DELETE has no body or content type, as required by the server's CSRF hooks. */
export async function apiDelete<T>(path: string): Promise<T> {
  return apiWrite<T>("DELETE", path);
}

async function apiWrite<T>(
  method: "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  if (operatorTokenLoad) await operatorTokenLoad;
  const jsonBody = method === "DELETE" ? undefined : JSON.stringify(body);
  const write = (token: string | undefined) =>
    request<T>(path, {
      method,
      headers: {
        ...(method === "DELETE" ? {} : { "content-type": "application/json" }),
        accept: "application/json",
        ...(token === undefined ? {} : { [OPERATOR_HEADER]: token }),
      },
      ...(method === "DELETE" ? {} : { body: jsonBody }),
    });
  const token = operatorToken;
  try {
    return await write(token);
  } catch (error) {
    // request parsed the error body once; preserve it for callers if this is not recoverable.
    if (
      !(error instanceof ApiError) ||
      error.status !== 401 ||
      (error.body as { error?: unknown } | undefined)?.error !== OPERATOR_TOKEN_REQUIRED
    )
      throw error;
    forgetRefusedOperatorToken(token);
    await loadOperatorToken(true);
    return write(operatorToken); // Only one retry, including when the bootstrap failed.
  }
}

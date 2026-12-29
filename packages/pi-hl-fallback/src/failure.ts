import {
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
} from "@earendil-works/pi-ai";

const REASONS = [
  "quota exhausted",
  "authentication failed",
  "model not found",
  "rate limit",
  "overloaded",
  "server or network error",
] as const;
export type Reason = (typeof REASONS)[number];
export const isReason = (value: unknown): value is Reason =>
  REASONS.some((reason) => reason === value);

/** Failures that a new attempt a minute later would not fix. */
const LASTING = new Set<Reason>(["quota exhausted", "authentication failed", "model not found"]);
export const isLasting = (reason: Reason) => LASTING.has(reason);

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
}

/** Subscription windows last up to a month. A later reset is a mistake, not a date to trust. */
export const MAX_RESET_MS = 35 * 86_400_000;

// Providers report these only as text when the failure arrives inside a stream or a WebSocket.
const QUOTA =
  /insufficient_quota|quota exceeded|usage limit|out of extra usage|(?:hour|daily|weekly|monthly)(?: \w+)? limit reached|allowance reached|reached (?:your monthly|today's) .*?(?:allowance|limit)|credit balance is too low|out of budget|billing_error|UsageLimitError|key limit exceeded|"code"\s*:\s*"?1308(?!\d)/i;
// A moderation refusal quotes the refused prompt: it must neither switch nor be read for reasons.
const MODERATED = /"flagged_input"/;
// Claude's output broke a tool's schema. Pi asks the same model again, with strict mode off for the
// tools that only prefer it. A tool that requires strict mode keeps it, so it can fail again.
const SCHEMA_BROKEN = /\(schema_enforcement_failed\)/;
const OAUTH_FAILED = /OAuth (?:refresh|auth derivation) failed/i;
// Only the provider's own error code: any other 404 is more likely a wrong base URL.
const MODEL_NOT_FOUND =
  /"(?:code|type)"\s*:\s*"model_not_found"|"type"\s*:\s*"not_found_error"\s*,\s*"message"\s*:\s*"model:/;
const TEXT_REASONS: [Reason, RegExp][] = [
  [
    "authentication failed",
    /(?:invalid|incorrect)[ _](?:x-)?api.?key|authentication_error|unauthorized|token (?:(?:is|has) )?(?:been )?(?:expired|revoked)/i,
  ],
  ["rate limit", /rate.?limit|too many requests|throttl/i],
  [
    "overloaded",
    /overloaded|service.?unavailable|at capacity|server_busy|currently busy|high demand/i,
  ],
];
// A bare number is a status only where the text presents it as one.
const STATUS_IN_TEXT =
  /(?:^\s*(?:[\w ]{0,30}error: )?|\bError Code |\bHTTP(?:\/[\d.]+)?(?: error)?[ :]+|\bstatus(?:[ _]?code)?[ :=]+|\berror \(|"(?:code|status(?:_?code)?)"\s*:\s*"?|(?=\b(?:401 unauthorized|403 forbidden)))(400|401|403|404|413|422|429|503|529)\b/i;
// A 403 also refuses on policy, permission or region: only bad credentials justify another model.
const BAD_CREDENTIALS =
  /authentication_error|(?:invalid|incorrect|expired|revoked)[ _](?:x-)?(?:api[ _-]?key|(?:(?:oauth|access|refresh|bearer)[ _])?token|credentials?)|(?:api[ _-]?key|token|credentials?) (?:(?:is|was|has) )?(?:been )?(?:invalid|not valid|incorrect|expired|revoked)|security token included in the request is (?:expired|invalid)/i;
const STATUS_REASONS: Record<number, Reason> = {
  401: "authentication failed",
  402: "quota exhausted",
  429: "rate limit",
  503: "overloaded",
  529: "overloaded",
};
// Pi's Codex provider reads the reset date itself and leaves only this rounded delay.
const CODEX_DELAY = /ChatGPT usage limit.*Try again in ~(\d+) min/;
// Google sends a short default delay when it does not know the reset time of a spent allowance.
const ALLOWANCE = /reached (?:your monthly|today's) .*?(?:allowance|limit)|allowance reached/i;
const MIN_ALLOWANCE_RESET_MS = 300_000;
/** Statuses whose reset headers say when to come back. */
const BUSY = new Set([429, 503, 529]);
/** The request itself is wrong: every model would refuse it. */
const REFUSED = new Set([400, 404, 413, 422]);

// A stream can fail after a successful response: the status is then only in the text.
function errorStatus(http: number, text: string): number {
  return http >= 400 ? http : Number(STATUS_IN_TEXT.exec(text)?.[1] ?? 0);
}

function header(response: HttpResponse | undefined, name: string): string | undefined {
  const entries = Object.entries(response?.headers ?? {});
  return entries.find(([key]) => key.toLowerCase() === name)?.[1];
}

/** Claude's subscription window refused, which a plain 429 does not say. */
const windowRefused = (response: HttpResponse | undefined) =>
  header(response, "anthropic-ratelimit-unified-status") === "rejected";

function statusReason(status: number, text: string): Reason | undefined {
  if (status === 403) return BAD_CREDENTIALS.test(text) ? "authentication failed" : undefined;
  return STATUS_REASONS[status] ?? TEXT_REASONS.find(([, pattern]) => pattern.test(text))?.[0];
}

function lastingReason(response: HttpResponse | undefined, text: string): Reason | undefined {
  if (QUOTA.test(text)) return "quota exhausted";
  // Pi reports a refused token refresh with the token endpoint's status, often 400.
  if (OAUTH_FAILED.test(text)) return "authentication failed";
  if (response?.status === 429 && windowRefused(response)) return "quota exhausted";
  return MODEL_NOT_FOUND.test(text) ? "model not found" : undefined;
}

function briefReason(
  message: AssistantMessage,
  response: HttpResponse | undefined,
  text: string,
): Reason | undefined {
  const status = errorStatus(response?.status ?? 0, text);
  if (REFUSED.has(status)) return undefined;
  const reason = statusReason(status, text);
  if (reason || status === 403) return reason;
  return isRetryableAssistantError(message) ? "server or network error" : undefined;
}

/** Why another model should take over, or undefined when switching would not help. */
export function classify(
  message: AssistantMessage,
  response: HttpResponse | undefined,
  contextWindow: number,
): Reason | undefined {
  if (message.stopReason !== "error" || isContextOverflow(message, contextWindow)) return undefined;
  const text = message.errorMessage ?? "";
  if (MODERATED.test(text) || SCHEMA_BROKEN.test(text)) return undefined;
  return lastingReason(response, text) ?? briefReason(message, response, text);
}

function retryAfter(response: HttpResponse, now: number): number | undefined {
  const milliseconds = Number(header(response, "retry-after-ms"));
  if (milliseconds > 0) return now + milliseconds;
  const value = header(response, "retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(value);
}

/** The unified reset dates the subscription window: it applies only when that window refused. */
function unifiedReset(response: HttpResponse): number {
  if (!windowRefused(response)) return 0;
  return Number(header(response, "anthropic-ratelimit-unified-reset")) * 1000;
}

function headerReset(
  response: HttpResponse | undefined,
  now: number,
  text: string,
): number | undefined {
  if (!response || !BUSY.has(response.status)) return undefined;
  const unified = unifiedReset(response);
  if (unified > now) return unified;
  const until = retryAfter(response, now);
  const isDefault = until !== undefined && until < now + MIN_ALLOWANCE_RESET_MS;
  return isDefault && ALLOWANCE.test(text) ? undefined : until;
}

function codexReset(text: string, now: number): number | undefined {
  const minutes = CODEX_DELAY.exec(text)?.[1];
  // Half a minute covers what the rounding may have removed.
  return minutes ? now + Number(minutes) * 60_000 + 30_000 : undefined;
}

/** When the provider says it will accept requests again, in epoch milliseconds. */
export function resetTime(
  response: HttpResponse | undefined,
  now: number,
  text = "",
): number | undefined {
  const until = headerReset(response, now, text) ?? codexReset(text, now);
  return until !== undefined && until > now && until <= now + MAX_RESET_MS ? until : undefined;
}

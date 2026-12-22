import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";

import { classify, resetTime } from "../src/failure.ts";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const RESET = "anthropic-ratelimit-unified-reset";
const STATUS = "anthropic-ratelimit-unified-status";
const later = String(NOW / 1000 + 14_400);

it.each([
  ["retry-after seconds", { "Retry-After": "30" }, NOW + 30_000],
  ["retry-after-ms", { "retry-after-ms": "1500", "retry-after": "30" }, NOW + 1500],
  ["an HTTP date", { "retry-after": "Tue, 01 Jan 2030 01:00:00 GMT" }, NOW + 3_600_000],
  [
    "a refused window",
    { [STATUS]: "rejected", [RESET]: later, "retry-after": "30" },
    NOW + 14_400_000,
  ],
  ["an open window", { [STATUS]: "allowed", [RESET]: later, "retry-after": "30" }, NOW + 30_000],
  ["a past date", { "retry-after": "Mon, 31 Dec 2029 23:00:00 GMT" }, undefined],
  ["no header", {}, undefined],
])("reads the reset time from %s", (_name, headers, expected) => {
  expect(resetTime({ status: 429, headers }, NOW)).toBe(expected);
});

// The exact text of Pi's Codex provider, which keeps no header and rounds to the minute.
it.each([
  ["~5 min", undefined, NOW + 330_000],
  ["~0 min", undefined, NOW + 30_000],
  ["~60000 min", undefined, undefined],
  ["~5 min", { status: 429, headers: { "retry-after": "30" } }, NOW + 30_000],
])("reads the reset time from a Codex refusal of %s", (delay, response, expected) => {
  const text = `You have hit your ChatGPT usage limit (plus plan). Try again in ${delay}.`;
  expect(resetTime(response, NOW, text)).toBe(expected);
});

const ALLOWANCE = "You've reached your monthly Google AI Ultra allowance in third-party apps.";

// Google sends a short default delay when it has no reset time for a spent allowance.
it.each([
  [ALLOWANCE, "30", undefined],
  ["You've reached today's usage limit.", "299", undefined],
  ["429 Quota used. Monthly Google AI Ultra allowance reached.", "30", undefined],
  [ALLOWANCE, "300", NOW + 300_000],
  ["429 Too many requests per minute", "30", NOW + 30_000],
])("reads the reset time of Google's %s after %s s", (text, seconds, expected) => {
  const response = { status: 429, headers: { "retry-after": seconds } };
  expect(resetTime(response, NOW, text)).toBe(expected);
});

it.each([
  [429, { [STATUS]: "rejected" }, "429 rate_limit_error", "quota exhausted"],
  [429, { [STATUS]: "allowed" }, "429 rate_limit_error", "rate limit"],
  [400, {}, "400 invalid_request_error: You're out of extra usage.", "quota exhausted"],
])("classifies status %s with %j", (status, headers, errorMessage, reason) => {
  const message = fauxAssistantMessage([], {
    stopReason: "error",
    errorMessage,
  });
  expect(classify(message, { status, headers }, 0)).toBe(reason);
});

it.each([
  ["Claude weekly Opus limit reached · resets Monday", "quota exhausted"],
  ["The servers are currently busy", "overloaded"],
  ["The model is experiencing high demand", "overloaded"],
  ["OAuth auth derivation failed for openai-codex", "authentication failed"],
  ["401 invalid api key", "authentication failed"],
  ["Request failed: HTTP 401", "authentication failed"],
  ["Mistral API error (401): denied", "authentication failed"],
  ["unexpected status 429", "rate limit"],
  ["503 upstream connect error", "overloaded"],
  ['{"error":{"code":529,"message":"busy"}}', "overloaded"],
  ["403 API key expired", "authentication failed"],
  ["Tool schema rejected: field code 401 is not allowed", undefined],
  ["Tool schema rejected: field code 429 is not allowed", "server or network error"],
  ["Invalid value 503 for max_items", "server or network error"],
  ["Line 529 of the schema is not valid", undefined],
  ["Error Code 429: slow down", "rate limit"],
  ["Error Code 503: try later", "overloaded"],
  ["Error Code 403: unauthorized by organization policy", undefined],
  ["HTTP error 403: unauthorized by policy", undefined],
  ["Request failed: 403 Forbidden: unauthorized by organization policy", undefined],
  ['{"statusCode":503,"message":"upstream failed"}', "overloaded"],
  ['{"status_code":429}', "rate limit"],
  ['{"status":"503"}', "overloaded"],
  [
    "403 ExpiredTokenException: The security token included in the request is expired",
    "authentication failed",
  ],
  [
    "403 UnrecognizedClientException: The security token included in the request is invalid.",
    "authentication failed",
  ],
  ['403: {"message":"Key limit exceeded (total limit)","code":403}', "quota exhausted"],
  ["invalid_api_key: Incorrect API key provided", "authentication failed"],
  ["Request rejected: 401 Incorrect API key provided", "authentication failed"],
  ["Provided authentication token is expired.", "authentication failed"],
  ["Unexpected invalid token in JSON", undefined],
  [
    '403: {"message":"Flagged","metadata":{"flagged_input":"why do I get invalid api key"}}',
    undefined,
  ],
  ['403: {"message":"Flagged","metadata":{"flagged_input":"usage limit reached"}}', undefined],
])("classifies %s", (errorMessage, reason) => {
  const message = fauxAssistantMessage([], {
    stopReason: "error",
    errorMessage,
  });
  expect(classify(message, undefined, 0)).toBe(reason);
});

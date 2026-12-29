import {
  createChallenge as stampCreateChallenge,
  verifyChallengeDetailed as stampVerifyChallengeDetailed,
  MAX_DIFFICULTY
} from "@djpardis/stamp/server";

type Env = {
  DB: D1Database;
  FORM_CONFIG: string;
  TURNSTILE_SECRET_KEY?: string;
  STAMP_SECRET?: string;
  IP_HASH_SECRET?: string;
  RESEND_API_KEY?: string;
  NOTIFICATION_TO?: string;
  EMAIL_FROM?: string;
  NOTIFICATION_TIME_ZONE?: string;
};

type RateLimitConfig = {
  maxRequests: number;
  windowSeconds: number;
};

type FormConfig = {
  allowedOrigins: string[];
  requiredFields?: string[];
  emailFields?: string[];
  dateFields?: string[];
  minLength?: Record<string, number>;
  maxLinks?: number;
  honeypotFields?: string[];
  blockedPhrases?: string[];
  quarantinePhrases?: string[];
  quarantineOnZeroInteraction?: boolean;
  turnstile?: boolean;
  turnstileAction?: string;
  turnstileHostnames?: string[];
  challengeDifficulty?: number;
  challengeTtlMs?: number;
  minFillMs?: number;
  rateLimit?: RateLimitConfig;
  requireBusinessEmail?: boolean;
  blockedEmailDomains?: string[];
  notification?: EmailNotificationConfig;
};

type FormsConfig = Record<string, FormConfig>;

type EmailNotificationConfig = {
  enabled?: boolean;
  subject?: string;
  subjectField?: string;
  subjectPrefix?: string;
  fallbackSubject?: string;
  formLabel?: string;
  omitFields?: string[];
  replyToField?: string;
};

type InteractionSignals = {
  keydowns?: number;
  pastes?: number;
  focusedFields?: number;
};

type NetworkSignals = {
  asn?: number;
  asOrganization?: string;
  country?: string;
  colo?: string;
};

type ParsedSubmission = {
  fields: Record<string, string>;
  turnstileToken?: string;
  challengeSolution?: unknown;
  interaction?: InteractionSignals;
};

type SpamCheckResult =
  | {
      ok: true;
      status: "accepted" | "quarantined";
      quarantineReasons: string[];
      checks: Record<string, unknown>;
    }
  | { ok: false; reason: string };

const STAMP_DOMAIN = "form-pow-v1";
const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMED_CHALLENGE_TTL_MS = 30 * 60 * 1000;
const MIN_CHALLENGE_TTL_MS = 10 * 1000;
const MAX_CHALLENGE_TTL_MS = 60 * 60 * 1000;

const DEFAULT_HONEYPOT_FIELDS = ["website", "url", "company"];

// Free and personal email providers blocked when a form sets
// `requireBusinessEmail`. Operators can add more through `blockedEmailDomains`.
const FREE_EMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "outlook.fr", "outlook.de",
  "outlook.es", "outlook.com.br", "hotmail.com", "hotmail.co.uk", "hotmail.fr",
  "hotmail.de", "hotmail.es", "hotmail.it", "live.com", "live.co.uk", "live.ca",
  "live.fr", "live.de", "msn.com", "icloud.com", "me.com", "mac.com",
  "aol.com", "aim.com",
  "yahoo.com", "yahoo.co.uk", "yahoo.ca", "yahoo.fr", "yahoo.de", "yahoo.es",
  "yahoo.it", "yahoo.com.br", "yahoo.co.in", "yahoo.co.jp", "ymail.com", "rocketmail.com",
  "proton.me", "protonmail.com", "protonmail.ch", "pm.me", "tutanota.com",
  "tuta.io", "hushmail.com", "hey.com", "fastmail.com", "zoho.com", "mail.com",
  "gmx.com", "gmx.net", "gmx.de", "gmx.us",
  "web.de", "t-online.de", "freenet.de", "orange.fr", "free.fr", "laposte.net",
  "sfr.fr", "wanadoo.fr",
  "yandex.com", "yandex.ru", "mail.ru", "inbox.ru", "list.ru", "bk.ru", "rambler.ru",
  "qq.com", "163.com", "126.com", "sina.com", "sina.cn", "foxmail.com", "yeah.net",
  "aliyun.com", "naver.com", "daum.net", "hanmail.net", "rediffmail.com",
  "bol.com.br", "uol.com.br", "terra.com.br", "ig.com.br",
  "comcast.net", "verizon.net", "att.net", "sbcglobal.net", "cox.net",
  "btinternet.com", "ntlworld.com", "blueyonder.co.uk", "virginmedia.com",
  "mailinator.com", "guerrillamail.com", "10minutemail.com", "trashmail.com",
  "yopmail.com", "temp-mail.org", "getnada.com", "dispostable.com"
]);
const MAX_NOTIFICATION_ATTEMPTS = 96;
const NOTIFICATION_RETRY_BATCH_SIZE = 20;
const MAX_NOTIFICATION_ERROR_LENGTH = 500;

const RESERVED_FIELDS = new Set([
  "_subject",
  "cf-turnstile-response",
  "turnstileToken",
  "challenge",
  "stamp",
  "interaction",
  "started_at",
  "submit"
]);

class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      if (error instanceof ConfigError) {
        return json({ error: error.message }, 500);
      }

      console.error(error);
      return json({ error: "Internal server error" }, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    try {
      await retryFailedNotifications(env);
    } catch (error) {
      console.error("Scheduled notification retry failed", error);
    }
  }
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return corsResponse(request, env);
  }

  if (request.method === "GET" && url.pathname === "/") {
    return json({ ok: true, service: "form" });
  }

  if (request.method === "GET") {
    const challengeFormId = getChallengeFormId(url);
    if (!challengeFormId) {
      return json({ error: "Not found" }, 404);
    }
    return handleChallengeRequest(request, env, challengeFormId);
  }

  if (request.method !== "POST") {
    return json({ error: "Not found" }, 404);
  }

  const formId = getFormId(url);
  if (!formId) {
    return json({ error: "Missing form id" }, 404);
  }

  const forms = parseFormConfig(env.FORM_CONFIG);
  const config = forms[formId];
  if (!config) {
    return json({ error: "Unknown form" }, 404);
  }

  const originCheck = checkOrigin(request, config);
  if (!originCheck.ok) {
    return json({ error: originCheck.reason }, 403, corsHeaders(request, config));
  }

  const ipHash = await hashIp(request, env);
  if (config.rateLimit) {
    const rateCheck = await checkRateLimit(request, env, formId, ipHash, config.rateLimit);
    if (!rateCheck.ok) {
      const headers = corsHeaders(request, config);
      headers.set("retry-after", String(rateCheck.retryAfterSec));
      return json(
        { error: "Too many submissions. Please try again later." },
        429,
        headers
      );
    }
  }

  const submission = await parseSubmission(request);
  const validation = validateSubmission(submission, config);
  if (!validation.ok) {
    return json({ error: validation.reason }, 400, corsHeaders(request, config));
  }

  const spamCheck = await checkSpam(request, env, formId, config, submission);
  if (!spamCheck.ok) {
    console.warn("Submission rejected by spam check", {
      formId,
      reason: spamCheck.reason
    });
    return spamAcceptedResponse(request, config);
  }

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const userAgent = request.headers.get("user-agent");
  const initialNotificationStatus =
    spamCheck.status === "accepted" && shouldAttemptNotification(env, config)
      ? "pending"
      : "skipped";

  await env.DB.prepare(
    `INSERT INTO submissions
      (id, form_id, submitted_at, origin, ip_hash, user_agent, payload, checks, status, notification_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      formId,
      now,
      request.headers.get("origin"),
      ipHash,
      userAgent,
      JSON.stringify(submission.fields),
      JSON.stringify(spamCheck.checks),
      spamCheck.status,
      initialNotificationStatus
    )
    .run();

  if (spamCheck.status === "quarantined") {
    console.warn("Submission quarantined", {
      formId,
      id,
      reasons: spamCheck.quarantineReasons
    });
    return spamAcceptedResponse(request, config);
  }

  await sendNotificationEmail(env, formId, config, submission, id, now);

  return acceptedResponse(request, config, id);
}

function getFormId(url: URL): string | undefined {
  const parts = url.pathname.split("/").filter(Boolean);

  if (parts.length === 1) {
    return parts[0];
  }

  if (parts.length === 2 && parts[0] === "submit") {
    return parts[1];
  }

  return undefined;
}

function getChallengeFormId(url: URL): string | undefined {
  const parts = url.pathname.split("/").filter(Boolean);

  if (parts.length === 2 && parts[0] === "challenge") {
    return parts[1];
  }

  return undefined;
}

function resolveStampSecret(env: Env): string {
  return env.STAMP_SECRET?.trim() || env.IP_HASH_SECRET?.trim() || "";
}

function resolveChallengeTtlMs(config: FormConfig): number {
  if (config.challengeTtlMs !== undefined) {
    return config.challengeTtlMs;
  }
  return (config.minFillMs ?? 0) > 0
    ? DEFAULT_TIMED_CHALLENGE_TTL_MS
    : DEFAULT_CHALLENGE_TTL_MS;
}

async function handleChallengeRequest(
  request: Request,
  env: Env,
  formId: string
): Promise<Response> {
  const forms = parseFormConfig(env.FORM_CONFIG);
  const config = forms[formId];
  if (!config) {
    return json({ error: "Unknown form" }, 404);
  }

  const originCheck = checkOrigin(request, config);
  if (!originCheck.ok) {
    return json({ error: originCheck.reason }, 403, corsHeaders(request, config));
  }

  const difficulty = config.challengeDifficulty ?? 0;
  if (difficulty <= 0) {
    return json({ required: false }, 200, corsHeaders(request, config));
  }

  const secret = resolveStampSecret(env);
  if (!secret) {
    throw new ConfigError("Missing STAMP_SECRET for form challenge");
  }

  const ttlMs = resolveChallengeTtlMs(config);
  const challenge = await stampCreateChallenge({
    secret,
    difficulty,
    ttlMs,
    includeIssuedAt: (config.minFillMs ?? 0) > 0,
    domain: STAMP_DOMAIN
  });

  return json(challenge, 200, corsHeaders(request, config));
}

function parseFormConfig(raw: string): FormsConfig {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError("FORM_CONFIG must be valid JSON");
  }

  if (!isRecord(parsed)) {
    throw new ConfigError("FORM_CONFIG must be a JSON object");
  }

  const forms: FormsConfig = {};

  for (const [formId, value] of Object.entries(parsed)) {
    if (!isRecord(value)) {
      throw new ConfigError(`Form "${formId}" must be a JSON object`);
    }

    forms[formId] = validateFormConfig(formId, value);
  }

  return forms;
}

function validateFormConfig(
  formId: string,
  config: Record<string, unknown>
): FormConfig {
  const challengeDifficulty = optionalChallengeDifficulty(
    config,
    formId,
    "challengeDifficulty"
  );
  const challengeTtlMs = optionalChallengeTtlMs(
    config,
    formId,
    "challengeTtlMs"
  );
  const minFillMs = optionalNonNegativeInteger(config, formId, "minFillMs");

  if (minFillMs !== undefined && minFillMs > 0) {
    if (!(challengeDifficulty && challengeDifficulty > 0)) {
      throw new ConfigError(
        `Form "${formId}" minFillMs requires challengeDifficulty > 0`
      );
    }

    const effectiveTtlMs = challengeTtlMs ?? DEFAULT_TIMED_CHALLENGE_TTL_MS;
    if (minFillMs >= effectiveTtlMs) {
      throw new ConfigError(
        `Form "${formId}" minFillMs must be less than challengeTtlMs`
      );
    }
  }

  return {
    allowedOrigins: requiredStringArray(config, formId, "allowedOrigins"),
    requiredFields: optionalStringArray(config, formId, "requiredFields"),
    emailFields: optionalStringArray(config, formId, "emailFields"),
    dateFields: optionalStringArray(config, formId, "dateFields"),
    minLength: optionalStringToIntMap(config, formId, "minLength"),
    maxLinks: optionalNonNegativeInteger(config, formId, "maxLinks"),
    honeypotFields: optionalStringArray(config, formId, "honeypotFields"),
    blockedPhrases: optionalStringArray(config, formId, "blockedPhrases"),
    quarantinePhrases: optionalStringArray(config, formId, "quarantinePhrases"),
    quarantineOnZeroInteraction: optionalBoolean(
      config,
      formId,
      "quarantineOnZeroInteraction"
    ),
    turnstile: optionalBoolean(config, formId, "turnstile"),
    turnstileAction: optionalString(config, formId, "turnstileAction"),
    turnstileHostnames: optionalStringArray(config, formId, "turnstileHostnames"),
    challengeDifficulty,
    challengeTtlMs,
    minFillMs,
    rateLimit: optionalRateLimit(config, formId),
    requireBusinessEmail: optionalBoolean(config, formId, "requireBusinessEmail"),
    blockedEmailDomains: optionalStringArray(config, formId, "blockedEmailDomains"),
    notification: optionalNotification(config, formId)
  };
}

function optionalChallengeDifficulty(
  config: Record<string, unknown>,
  formId: string,
  key: string
): number | undefined {
  const value = optionalNonNegativeInteger(config, formId, key);

  if (value !== undefined && value > MAX_DIFFICULTY) {
    throw new ConfigError(
      `Form "${formId}" ${key} must be between 0 and ${MAX_DIFFICULTY}`
    );
  }

  return value;
}

function optionalChallengeTtlMs(
  config: Record<string, unknown>,
  formId: string,
  key: string
): number | undefined {
  const value = optionalNonNegativeInteger(config, formId, key);

  if (
    value !== undefined &&
    (value < MIN_CHALLENGE_TTL_MS || value > MAX_CHALLENGE_TTL_MS)
  ) {
    throw new ConfigError(
      `Form "${formId}" ${key} must be between ${MIN_CHALLENGE_TTL_MS} and ${MAX_CHALLENGE_TTL_MS}`
    );
  }

  return value;
}

function optionalRateLimit(
  config: Record<string, unknown>,
  formId: string
): RateLimitConfig | undefined {
  const value = config.rateLimit;

  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new ConfigError(`Form "${formId}" rateLimit must be a JSON object`);
  }

  const maxRequests = value.maxRequests;
  const windowSeconds = value.windowSeconds;

  if (
    typeof maxRequests !== "number" ||
    !Number.isInteger(maxRequests) ||
    maxRequests < 1
  ) {
    throw new ConfigError(
      `Form "${formId}" rateLimit.maxRequests must be a positive integer`
    );
  }

  if (
    typeof windowSeconds !== "number" ||
    !Number.isInteger(windowSeconds) ||
    windowSeconds < 10 ||
    windowSeconds > 86_400
  ) {
    throw new ConfigError(
      `Form "${formId}" rateLimit.windowSeconds must be an integer between 10 and 86400`
    );
  }

  return { maxRequests, windowSeconds };
}

function optionalNotification(
  config: Record<string, unknown>,
  formId: string
): EmailNotificationConfig | undefined {
  const value = config.notification;

  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new ConfigError(`Form "${formId}" notification must be a JSON object`);
  }

  return {
    enabled: optionalBoolean(value, formId, "enabled"),
    subject: optionalString(value, formId, "subject"),
    subjectField: optionalString(value, formId, "subjectField"),
    subjectPrefix: optionalString(value, formId, "subjectPrefix"),
    fallbackSubject: optionalString(value, formId, "fallbackSubject"),
    formLabel: optionalString(value, formId, "formLabel"),
    omitFields: optionalStringArray(value, formId, "omitFields"),
    replyToField: optionalString(value, formId, "replyToField")
  };
}

function requiredStringArray(
  config: Record<string, unknown>,
  formId: string,
  key: string
): string[] {
  const value = optionalStringArray(config, formId, key);

  if (!value || value.length === 0) {
    throw new ConfigError(`Form "${formId}" ${key} must be a non-empty array`);
  }

  return value;
}

function optionalStringArray(
  config: Record<string, unknown>,
  formId: string,
  key: string
): string[] | undefined {
  const value = config[key];

  if (value === undefined) {
    return undefined;
  }

  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.trim() === "")
  ) {
    throw new ConfigError(`Form "${formId}" ${key} must be an array of strings`);
  }

  return value;
}

function optionalNonNegativeInteger(
  config: Record<string, unknown>,
  formId: string,
  key: string
): number | undefined {
  const value = config[key];

  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ConfigError(`Form "${formId}" ${key} must be a non-negative integer`);
  }

  return value;
}

function optionalBoolean(
  config: Record<string, unknown>,
  formId: string,
  key: string
): boolean | undefined {
  const value = config[key];

  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "boolean") {
    throw new ConfigError(`Form "${formId}" ${key} must be a boolean`);
  }

  return value;
}

function optionalString(
  config: Record<string, unknown>,
  formId: string,
  key: string
): string | undefined {
  const value = config[key];

  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(`Form "${formId}" ${key} must be a string`);
  }

  return value;
}

function optionalStringToIntMap(
  config: Record<string, unknown>,
  formId: string,
  key: string
): Record<string, number> | undefined {
  const value = config[key];

  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new ConfigError(`Form "${formId}" ${key} must be an object`);
  }

  const result: Record<string, number> = {};

  for (const [field, min] of Object.entries(value)) {
    if (typeof min !== "number" || !Number.isInteger(min) || min < 1) {
      throw new ConfigError(`Form "${formId}" ${key}.${field} must be a positive integer`);
    }
    result[field] = min;
  }

  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function parseSubmission(request: Request): Promise<ParsedSubmission> {
  const contentType = request.headers.get("content-type") ?? "";

  if (contentType.includes("application/json")) {
    const body = (await request.json()) as Record<string, unknown>;
    return normalizeFields(body);
  }

  if (
    contentType.includes("application/x-www-form-urlencoded") ||
    contentType.includes("multipart/form-data")
  ) {
    const formData = await request.formData();
    const body: Record<string, unknown> = {};

    for (const [key, value] of formData.entries()) {
      body[key] = String(value);
    }

    return normalizeFields(body);
  }

  throw new Error("Unsupported content type");
}

function parseInteractionSignals(raw: unknown): InteractionSignals | undefined {
  let obj: unknown = raw;

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }

  if (!isRecord(obj)) return undefined;

  const result: InteractionSignals = {};
  for (const key of ["keydowns", "pastes", "focusedFields"] as const) {
    const value = obj[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      result[key] = value;
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

function normalizeFields(body: Record<string, unknown>): ParsedSubmission {
  const fields: Record<string, string> = {};
  let turnstileToken: string | undefined;
  let challengeSolution: unknown;
  let interaction: InteractionSignals | undefined;

  for (const [key, value] of Object.entries(body)) {
    if (key === "challenge" || key === "stamp") {
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed) {
          try {
            challengeSolution = JSON.parse(trimmed);
          } catch {
            challengeSolution = undefined;
          }
        }
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        challengeSolution = value;
      }
      continue;
    }

    if (key === "interaction") {
      interaction = parseInteractionSignals(value);
      continue;
    }

    const stringValue = String(value ?? "").trim();

    if (key === "cf-turnstile-response" || key === "turnstileToken") {
      turnstileToken = stringValue;
      continue;
    }

    if (!RESERVED_FIELDS.has(key)) {
      fields[key] = stringValue;
    }
  }

  return { fields, turnstileToken, challengeSolution, interaction };
}

function validateSubmission(
  submission: ParsedSubmission,
  config: FormConfig
): { ok: true } | { ok: false; reason: string } {
  const requiredFields = config.requiredFields ?? [];

  for (const field of requiredFields) {
    if (!submission.fields[field]) {
      return { ok: false, reason: `Missing required field: ${field}` };
    }
  }

  for (const field of config.dateFields ?? []) {
    const value = submission.fields[field];

    if (value && !isTodayOrFutureDate(value)) {
      return {
        ok: false,
        reason: `Date field must be today or later: ${field}`
      };
    }
  }

  const blockedEmailDomains = buildBlockedEmailDomains(config);

  for (const field of config.emailFields ?? []) {
    const value = submission.fields[field];

    if (!value) {
      continue;
    }

    if (!isValidEmail(value)) {
      return {
        ok: false,
        reason: `Email field must be valid: ${field}`
      };
    }

    if (blockedEmailDomains.size > 0 && isBlockedEmailDomain(value, blockedEmailDomains)) {
      return {
        ok: false,
        reason: "Please use your work email address."
      };
    }
  }

  for (const [field, min] of Object.entries(config.minLength ?? {})) {
    const value = submission.fields[field] ?? "";

    if (value.length < min) {
      return {
        ok: false,
        reason: `Field too short: ${field} (minimum ${min} characters)`
      };
    }
  }

  return { ok: true };
}

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function buildBlockedEmailDomains(config: FormConfig): Set<string> {
  const blocked = new Set<string>();

  if (config.requireBusinessEmail) {
    for (const domain of FREE_EMAIL_DOMAINS) {
      blocked.add(domain);
    }
  }

  for (const domain of config.blockedEmailDomains ?? []) {
    blocked.add(domain.trim().toLowerCase());
  }

  return blocked;
}

function isBlockedEmailDomain(value: string, blocked: Set<string>): boolean {
  const at = value.lastIndexOf("@");
  if (at === -1) {
    return false;
  }

  return blocked.has(value.slice(at + 1).trim().toLowerCase());
}

function isTodayOrFutureDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  const isValidCalendarDate =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;

  if (!isValidCalendarDate) {
    return false;
  }

  return value >= new Date().toISOString().slice(0, 10);
}

function extractNetworkSignals(request: Request): NetworkSignals | undefined {
  const cf = (request as Request & { cf?: Record<string, unknown> }).cf;
  if (!isRecord(cf)) return undefined;

  const network: NetworkSignals = {};
  if (typeof cf.asn === "number" && Number.isInteger(cf.asn)) {
    network.asn = cf.asn;
  }
  if (typeof cf.asOrganization === "string" && cf.asOrganization.trim() !== "") {
    network.asOrganization = cf.asOrganization;
  }
  if (typeof cf.country === "string" && cf.country.trim() !== "") {
    network.country = cf.country;
  }
  if (typeof cf.colo === "string" && cf.colo.trim() !== "") {
    network.colo = cf.colo;
  }

  return Object.keys(network).length > 0 ? network : undefined;
}

async function checkRateLimit(
  request: Request,
  env: Env,
  formId: string,
  ipHash: string | null,
  rateLimit: RateLimitConfig
): Promise<{ ok: true } | { ok: false; retryAfterSec: number }> {
  const now = Date.now();
  const windowMs = rateLimit.windowSeconds * 1000;
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const network = extractNetworkSignals(request);
  const subject = ipHash ?? `anon:${network?.colo ?? "na"}`;
  const bucketKey = `rl:${formId}:${subject}:${windowStart}`;
  const expiresAt = windowStart + windowMs * 2;

  await env.DB.prepare("DELETE FROM rate_limits WHERE expires_at < ?")
    .bind(now)
    .run();

  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket_key, hit_count, expires_at)
     VALUES (?, 1, ?)
     ON CONFLICT(bucket_key) DO UPDATE SET hit_count = hit_count + 1
     RETURNING hit_count`
  )
    .bind(bucketKey, expiresAt)
    .first<{ hit_count: number }>();

  const count = row?.hit_count ?? 0;
  if (count > rateLimit.maxRequests) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((windowStart + windowMs - now) / 1000)
    );
    return { ok: false, retryAfterSec };
  }

  return { ok: true };
}

async function checkSpam(
  request: Request,
  env: Env,
  _formId: string,
  config: FormConfig,
  submission: ParsedSubmission
): Promise<SpamCheckResult> {
  const honeypotFields = config.honeypotFields ?? DEFAULT_HONEYPOT_FIELDS;
  const filledHoneypot = honeypotFields.find((field) => submission.fields[field]);
  if (filledHoneypot) {
    return { ok: false, reason: "honeypot" };
  }

  if (countLinks(submission.fields) > (config.maxLinks ?? 3)) {
    return { ok: false, reason: "max_links" };
  }

  if (containsBlockedPhrase(submission.fields, config.blockedPhrases ?? [])) {
    return { ok: false, reason: "blocked_phrase" };
  }

  const quarantineReasons: string[] = [];
  const requiredDifficulty = config.challengeDifficulty ?? 0;
  let challengeStatus: "verified" | "too_fast" | "disabled" = "disabled";
  let fillMs: number | undefined;

  if (requiredDifficulty > 0) {
    const secret = resolveStampSecret(env);
    if (!secret) {
      return { ok: false, reason: "challenge_unconfigured" };
    }

    const ttlMs = resolveChallengeTtlMs(config);
    const challengeResult = await stampVerifyChallengeDetailed({
      secret,
      requiredDifficulty,
      solution: submission.challengeSolution,
      domain: STAMP_DOMAIN,
      maxFutureTtlMs: ttlMs + 60_000,
      minAgeMs: config.minFillMs,
      consumeSalt: async (salt, expiresAt) => {
        await env.DB.prepare("DELETE FROM stamp_nonces WHERE expires_at < ?")
          .bind(Date.now())
          .run();
        const result = await env.DB.prepare(
          "INSERT OR IGNORE INTO stamp_nonces (salt, expires_at) VALUES (?, ?)"
        )
          .bind(salt, expiresAt + 60_000)
          .run();
        return (result.meta?.changes ?? 0) > 0;
      }
    });

    if (challengeResult.ok) {
      challengeStatus = "verified";
      fillMs = challengeResult.ageMs;
    } else if (challengeResult.reason === "too_young") {
      challengeStatus = "too_fast";
      fillMs = challengeResult.ageMs;
      quarantineReasons.push("too_fast");
    } else {
      return { ok: false, reason: `challenge_${challengeResult.reason}` };
    }
  }

  const turnstileRequired = config.turnstile ?? false;
  let verifiedTurnstile:
    | { success: boolean; action?: string; hostname?: string }
    | undefined;
  if (turnstileRequired) {
    if (!submission.turnstileToken || !env.TURNSTILE_SECRET_KEY) {
      return { ok: false, reason: "turnstile_missing" };
    }

    const turnstile = await verifyTurnstile(
      env.TURNSTILE_SECRET_KEY,
      submission.turnstileToken,
      request.headers.get("CF-Connecting-IP") ?? undefined,
      config.turnstileAction,
      config.turnstileHostnames ?? []
    );

    if (!turnstile.success) {
      return { ok: false, reason: "turnstile_failed" };
    }

    verifiedTurnstile = turnstile;
  }

  if (containsBlockedPhrase(submission.fields, config.quarantinePhrases ?? [])) {
    quarantineReasons.push("quarantine_phrase");
  }

  if (
    config.quarantineOnZeroInteraction === true &&
    submission.interaction !== undefined &&
    (submission.interaction.keydowns ?? 0) === 0 &&
    (submission.interaction.pastes ?? 0) === 0
  ) {
    quarantineReasons.push("zero_interaction");
  }

  const network = extractNetworkSignals(request);
  const status = quarantineReasons.length > 0 ? "quarantined" : "accepted";

  return {
    ok: true,
    status,
    quarantineReasons,
    checks: {
      honeypot: "clear",
      linkCount: countLinks(submission.fields),
      challenge: challengeStatus,
      ...(fillMs !== undefined ? { fillMs } : {}),
      ...(submission.interaction ? { interaction: submission.interaction } : {}),
      ...(network ? { network } : {}),
      ...(quarantineReasons.length > 0 ? { quarantineReasons } : {}),
      turnstile: turnstileRequired ? "verified" : "disabled",
      turnstileAction: verifiedTurnstile?.action,
      turnstileHostname: verifiedTurnstile?.hostname
    }
  };
}

async function verifyTurnstile(
  secret: string,
  response: string,
  remoteip?: string,
  expectedAction?: string,
  expectedHostnames: string[] = []
): Promise<{ success: boolean; action?: string; hostname?: string }> {
  const body = new FormData();
  body.append("secret", secret);
  body.append("response", response);

  if (remoteip) {
    body.append("remoteip", remoteip);
  }

  const turnstileResponse = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    { method: "POST", body }
  );

  if (!turnstileResponse.ok) {
    return { success: false };
  }

  const result = (await turnstileResponse.json()) as {
    success?: boolean;
    action?: string;
    hostname?: string;
  };

  if (result.success !== true) {
    return { success: false };
  }

  if (expectedAction && result.action !== expectedAction) {
    return { success: false };
  }

  if (expectedHostnames.length > 0 && !expectedHostnames.includes(result.hostname ?? "")) {
    return { success: false };
  }

  return {
    success: true,
    action: result.action,
    hostname: result.hostname
  };
}

function countLinks(fields: Record<string, string>): number {
  return Object.values(fields).reduce((count, value) => {
    return count + (value.match(/https?:\/\//gi)?.length ?? 0);
  }, 0);
}

function containsBlockedPhrase(
  fields: Record<string, string>,
  blockedPhrases: string[]
): boolean {
  if (blockedPhrases.length === 0) return false;
  const haystack = Object.values(fields).join(" ").toLowerCase();
  return blockedPhrases.some((phrase) => haystack.includes(phrase.toLowerCase()));
}

function shouldAttemptNotification(env: Env, config: FormConfig): boolean {
  if (config.notification?.enabled === false) {
    return false;
  }

  return Boolean(env.RESEND_API_KEY && env.NOTIFICATION_TO && env.EMAIL_FROM);
}

async function sendNotificationEmail(
  env: Env,
  formId: string,
  config: FormConfig,
  submission: ParsedSubmission,
  submissionId: string,
  submittedAt: string
): Promise<"sent" | "failed" | "skipped"> {
  if (config.notification?.enabled === false) {
    return "skipped";
  }

  if (!env.RESEND_API_KEY || !env.NOTIFICATION_TO || !env.EMAIL_FROM) {
    console.warn("Notification email skipped", {
      hasResendApiKey: Boolean(env.RESEND_API_KEY),
      hasNotificationTo: Boolean(env.NOTIFICATION_TO),
      hasEmailFrom: Boolean(env.EMAIL_FROM)
    });
    return "skipped";
  }

  const replyToField = config.notification?.replyToField ?? "email";
  const replyTo = submission.fields[replyToField];
  const subject = resolveNotificationSubject(formId, config, submission);
  const text = formatEmailBody(
    formId,
    submissionId,
    submittedAt,
    submission.fields,
    env.NOTIFICATION_TIME_ZONE,
    config.notification
  );
  const html = formatEmailHtml(
    formId,
    submissionId,
    submittedAt,
    submission.fields,
    env.NOTIFICATION_TIME_ZONE,
    config.notification
  );

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        from: env.EMAIL_FROM,
        to: [env.NOTIFICATION_TO],
        subject,
        text,
        html,
        reply_to: replyTo || undefined
      })
    });

    const responseText = await response.text();
    if (!response.ok) {
      const errorMessage = `HTTP ${response.status}: ${responseText}`.slice(
        0,
        MAX_NOTIFICATION_ERROR_LENGTH
      );
      console.error("Notification email failed", responseText);
      await recordNotificationFailure(env, submissionId, errorMessage);
      return "failed";
    }

    console.log("Notification email accepted", responseText);
    await recordNotificationSent(env, submissionId);
    return "sent";
  } catch (error) {
    const message = (
      error instanceof Error ? error.message : String(error)
    ).slice(0, MAX_NOTIFICATION_ERROR_LENGTH);
    console.error("Notification email failed", error);
    await recordNotificationFailure(env, submissionId, message);
    return "failed";
  }
}

async function recordNotificationSent(
  env: Env,
  submissionId: string
): Promise<void> {
  try {
    await env.DB.prepare(
      `UPDATE submissions
       SET notification_status = 'sent',
           notification_attempts = notification_attempts + 1,
           notification_error = NULL,
           notified_at = ?
       WHERE id = ?`
    )
      .bind(new Date().toISOString(), submissionId)
      .run();
  } catch (error) {
    console.error("Failed to record notification sent status", error);
  }
}

async function recordNotificationFailure(
  env: Env,
  submissionId: string,
  errorMessage: string
): Promise<void> {
  try {
    await env.DB.prepare(
      `UPDATE submissions
       SET notification_status = 'failed',
           notification_attempts = notification_attempts + 1,
           notification_error = ?
       WHERE id = ?`
    )
      .bind(errorMessage, submissionId)
      .run();
  } catch (error) {
    console.error("Failed to record notification failure status", error);
  }
}

async function recordNotificationSkipped(
  env: Env,
  submissionId: string
): Promise<void> {
  try {
    await env.DB.prepare(
      `UPDATE submissions
       SET notification_status = 'skipped'
       WHERE id = ?`
    )
      .bind(submissionId)
      .run();
  } catch (error) {
    console.error("Failed to record notification skipped status", error);
  }
}

type PendingNotificationRow = {
  id: string;
  form_id: string;
  submitted_at: string;
  payload: string;
};

async function retryFailedNotifications(env: Env): Promise<void> {
  if (!env.RESEND_API_KEY || !env.NOTIFICATION_TO || !env.EMAIL_FROM) {
    return;
  }

  const forms = parseFormConfig(env.FORM_CONFIG);
  const { results } = await env.DB.prepare(
    `SELECT id, form_id, submitted_at, payload
     FROM submissions
     WHERE status = 'accepted'
       AND notification_status IN ('pending', 'failed')
       AND notification_attempts < ?
     ORDER BY submitted_at ASC
     LIMIT ?`
  )
    .bind(MAX_NOTIFICATION_ATTEMPTS, NOTIFICATION_RETRY_BATCH_SIZE)
    .all<PendingNotificationRow>();

  for (const row of results ?? []) {
    const config = forms[row.form_id];
    if (!config || config.notification?.enabled === false) {
      await recordNotificationSkipped(env, row.id);
      continue;
    }

    let fields: Record<string, string>;
    try {
      const parsed: unknown = JSON.parse(row.payload);
      if (!isRecord(parsed)) {
        throw new Error("Stored payload is not a JSON object");
      }
      fields = Object.fromEntries(
        Object.entries(parsed).map(([k, v]) => [k, typeof v === "string" ? v : String(v ?? "")])
      );
    } catch (error) {
      const message = (
        error instanceof Error ? error.message : "Invalid stored payload JSON"
      ).slice(0, MAX_NOTIFICATION_ERROR_LENGTH);
      await env.DB.prepare(
        `UPDATE submissions
         SET notification_status = 'failed',
             notification_attempts = ?,
             notification_error = ?
         WHERE id = ?`
      )
        .bind(MAX_NOTIFICATION_ATTEMPTS, message, row.id)
        .run();
      continue;
    }

    await sendNotificationEmail(
      env,
      row.form_id,
      config,
      { fields },
      row.id,
      row.submitted_at
    );
  }
}

function resolveNotificationSubject(
  formId: string,
  config: FormConfig,
  submission: ParsedSubmission
): string {
  const subjectField = config.notification?.subjectField;
  const submittedSubject = subjectField ? submission.fields[subjectField]?.trim() : "";

  if (submittedSubject) {
    return `${config.notification?.subjectPrefix ?? ""}${submittedSubject}`;
  }

  return (
    config.notification?.fallbackSubject ||
    config.notification?.subject ||
    `New ${formId} submission`
  );
}

function formatEmailBody(
  formId: string,
  submissionId: string,
  submittedAt: string,
  fields: Record<string, string>,
  timeZone?: string,
  notification?: EmailNotificationConfig
): string {
  const omitFields = new Set(notification?.omitFields ?? []);
  const entries = Object.entries(fields).filter(
    ([key, value]) => !omitFields.has(key) && value.trim() !== ""
  );

  const parts: string[] = [];
  let prevMultiline = false;
  for (const [key, rawValue] of entries) {
    const value = rawValue.trim();
    const isMultiline = value.includes("\n");
    const formatted = isMultiline
      ? `${formatLabel(key)}:\n${value}`
      : `${formatLabel(key)}: ${value}`;
    if (parts.length > 0) {
      parts.push(isMultiline || prevMultiline ? "\n\n" : "\n");
    }
    parts.push(formatted);
    prevMultiline = isMultiline;
  }

  const formLabel = notification?.formLabel?.trim() || formatLabel(formId);
  const metaLines = [
    `Form: ${formLabel}`,
    `Submitted at: ${formatSubmittedAt(submittedAt, timeZone)}`,
    `Submission ID: ${submissionId}`
  ];

  if (parts.length === 0) {
    return metaLines.join("\n");
  }

  return [parts.join(""), "", "---", ...metaLines].join("\n");
}

const FREEFORM_FIELD_NAMES = new Set([
  "message",
  "notes",
  "note",
  "needs",
  "background",
  "comments",
  "comment",
  "details",
  "description"
]);

function formatEmailHtml(
  formId: string,
  submissionId: string,
  submittedAt: string,
  fields: Record<string, string>,
  timeZone?: string,
  notification?: EmailNotificationConfig
): string {
  const omitFields = new Set(notification?.omitFields ?? []);
  const entries = Object.entries(fields)
    .filter(([key, value]) => !omitFields.has(key) && value.trim() !== "")
    .map(([key, value]) => [key, value.trim()] as const);

  const formLabel = notification?.formLabel?.trim() || formatLabel(formId);
  const timestamp = formatSubmittedAt(submittedAt, timeZone);

  const nameEntry = entries.find(([key]) => {
    const normalized = key.toLowerCase().replace(/[-_\s]+/g, "_");
    return normalized === "full_name" || normalized === "name";
  });
  const replyToKey = notification?.replyToField ?? "email";
  const emailEntry =
    entries.find(([key]) => key === replyToKey) ??
    entries.find(([key]) => key.toLowerCase() === "email");

  const headerKeys = new Set<string>();
  if (nameEntry) headerKeys.add(nameEntry[0]);
  if (emailEntry) headerKeys.add(emailEntry[0]);

  const shortRows: Array<readonly [string, string]> = [];
  const longBlocks: Array<readonly [string, string]> = [];

  for (const [key, value] of entries) {
    if (headerKeys.has(key)) continue;
    const normalizedKey = key.toLowerCase().replace(/[-_\s]+/g, "_");
    const isLong =
      value.includes("\n") ||
      value.length > 100 ||
      FREEFORM_FIELD_NAMES.has(normalizedKey);
    if (isLong) {
      longBlocks.push([key, value]);
    } else {
      shortRows.push([key, value]);
    }
  }

  const headline = nameEntry?.[1] || emailEntry?.[1] || formLabel;
  const sublineHtml =
    emailEntry && emailEntry[1] !== headline
      ? `<div style="margin-top:4px;font-size:14px;color:#52525b;">${renderHtmlValue(emailEntry[1])}</div>`
      : emailEntry
        ? `<div style="margin-top:4px;font-size:13px;color:#71717a;">Reply directly to respond</div>`
        : "";

  const shortRowsHtml =
    shortRows.length > 0
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin-top:16px;border-top:1px solid #e4e4e7;">
${shortRows
  .map(
    ([key, value]) => `        <tr>
          <td style="padding:10px 14px 10px 0;width:34%;vertical-align:top;font-size:13px;font-weight:600;color:#52525b;border-bottom:1px solid #f4f4f5;">${escapeHtml(formatLabel(key))}</td>
          <td style="padding:10px 0;vertical-align:top;font-size:14px;color:#18181b;border-bottom:1px solid #f4f4f5;word-break:break-word;">${renderHtmlValue(value)}</td>
        </tr>`
  )
  .join("\n")}
      </table>`
      : "";

  const longBlocksHtml = longBlocks
    .map(
      ([key, value]) => `      <div style="margin-top:18px;">
        <div style="font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:#71717a;margin-bottom:6px;">${escapeHtml(formatLabel(key))}</div>
        <div style="background:#fafafa;border:1px solid #e4e4e7;padding:14px 16px;font-size:14px;line-height:1.6;color:#18181b;word-break:break-word;">${renderHtmlValue(value)}</div>
      </div>`
    )
    .join("\n");

  const replyActionHtml =
    emailEntry && isValidEmail(emailEntry[1])
      ? `<div style="margin-top:20px;">
        <a href="mailto:${escapeHtml(emailEntry[1])}" style="display:inline-block;padding:8px 14px;background:#18181b;color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;">Reply to ${escapeHtml(nameEntry?.[1] || emailEntry[1])}</a>
      </div>`
      : "";

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:20px 12px;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;-webkit-font-smoothing:antialiased;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;">
      <tr>
        <td style="padding:22px 24px 18px 24px;border-bottom:1px solid #e4e4e7;">
          <div style="font-size:11px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#71717a;">${escapeHtml(formLabel)} &middot; ${escapeHtml(timestamp)}</div>
          <div style="margin-top:6px;font-size:20px;font-weight:700;line-height:1.25;color:#18181b;">${escapeHtml(headline)}</div>
          ${sublineHtml}
        </td>
      </tr>
      <tr>
        <td style="padding:6px 24px 22px 24px;">
          ${shortRowsHtml}
          ${longBlocksHtml}
          ${replyActionHtml}
        </td>
      </tr>
      <tr>
        <td style="padding:12px 24px;background:#fafafa;border-top:1px solid #e4e4e7;font-size:11px;color:#71717a;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">
          Form: ${escapeHtml(formLabel)} &middot; ID: ${escapeHtml(submissionId)}
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderHtmlValue(value: string): string {
  if (isValidEmail(value)) {
    const escaped = escapeHtml(value);
    return `<a href="mailto:${escaped}" style="color:#18181b;text-decoration:underline;">${escaped}</a>`;
  }

  const parts: string[] = [];
  const tokenPattern = /(https?:\/\/[^\s<>"']+|[^\s<>"'@]+@[^\s<>"'@]+\.[^\s<>"'@]+)/g;
  let lastIndex = 0;

  for (const match of value.matchAll(tokenPattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      parts.push(escapeHtml(value.slice(lastIndex, index)));
    }

    const raw = match[0];
    const trailingMatch = raw.match(/[.,;:!?)]+$/);
    const token = trailingMatch ? raw.slice(0, -trailingMatch[0].length) : raw;
    const trailing = trailingMatch ? trailingMatch[0] : "";

    if (/^https?:\/\//i.test(token)) {
      const escaped = escapeHtml(token);
      parts.push(
        `<a href="${escaped}" target="_blank" rel="noopener noreferrer" style="color:#18181b;text-decoration:underline;">${escaped}</a>`
      );
    } else if (isValidEmail(token)) {
      const escaped = escapeHtml(token);
      parts.push(
        `<a href="mailto:${escaped}" style="color:#18181b;text-decoration:underline;">${escaped}</a>`
      );
    } else {
      parts.push(escapeHtml(token));
    }

    if (trailing) {
      parts.push(escapeHtml(trailing));
    }
    lastIndex = index + raw.length;
  }

  if (lastIndex < value.length) {
    parts.push(escapeHtml(value.slice(lastIndex)));
  }

  return parts.join("").replace(/\r?\n/g, "<br>");
}

function formatLabel(value: string): string {
  const normalized = value.replace(/[-_]+/g, " ").trim();
  if (!normalized) return value;

  return normalized
    .split(" ")
    .map((word, index) => {
      return index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
    })
    .join(" ");
}

function formatSubmittedAt(submittedAt: string, timeZone?: string): string {
  if (!timeZone) {
    return submittedAt;
  }

  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short"
    }).format(new Date(submittedAt));
  } catch {
    return submittedAt;
  }
}

function checkOrigin(
  request: Request,
  config: FormConfig
): { ok: true } | { ok: false; reason: string } {
  const origin = request.headers.get("origin");

  if (!origin) {
    return { ok: false, reason: "Missing origin" };
  }

  if (isOriginAllowed(origin, config.allowedOrigins)) {
    return { ok: true };
  }

  return { ok: false, reason: "Origin not allowed" };
}

async function hashIp(request: Request, env: Env): Promise<string | null> {
  const secret = env.IP_HASH_SECRET;
  const ip = request.headers.get("CF-Connecting-IP");

  if (!secret || !ip) {
    return null;
  }

  const data = new TextEncoder().encode(`${secret}:${ip}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function acceptedResponse(
  request: Request,
  config: FormConfig,
  id: string
): Response {
  return json({ ok: true, id }, 202, corsHeaders(request, config));
}

function spamAcceptedResponse(
  request: Request,
  config: FormConfig
): Response {
  return json({ ok: true }, 202, corsHeaders(request, config));
}

function corsResponse(request: Request, env: Env): Response {
  const origin = request.headers.get("origin");
  const headers = new Headers({
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400"
  });

  if (origin) {
    const forms = parseFormConfig(env.FORM_CONFIG);
    const allowedOrigins = new Set(
      Object.values(forms).flatMap((form) => form.allowedOrigins)
    );

    if (isOriginAllowed(origin, [...allowedOrigins])) {
      headers.set("access-control-allow-origin", origin);
    }
  }

  return new Response(null, { status: 204, headers });
}

function isOriginAllowed(origin: string, allowedOrigins: string[]): boolean {
  if (allowedOrigins.includes(origin)) return true;
  if (
    allowedOrigins.includes("localhost") &&
    /^http:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/.test(origin)
  ) return true;
  return false;
}

function corsHeaders(request: Request, config: FormConfig): Headers {
  const headers = new Headers();
  const origin = request.headers.get("origin");

  if (origin && isOriginAllowed(origin, config.allowedOrigins)) {
    headers.set("access-control-allow-origin", origin);
  }

  return headers;
}

function json(body: unknown, status = 200, headers = new Headers()): Response {
  headers.set("cache-control", "no-store");

  return Response.json(body, {
    status,
    headers
  });
}

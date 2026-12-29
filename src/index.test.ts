import { afterEach, describe, expect, it, vi } from "vitest";
import { solveChallenge } from "@djpardis/stamp/client";
import worker from "./index";

type WorkerEnv = Parameters<typeof worker.fetch>[1];

type MockSubmissionRow = {
  id: string;
  form_id: string;
  submitted_at: string;
  payload: string;
  status: string;
  notification_status: string;
  notification_attempts: number;
  notification_error: string | null;
  notified_at: string | null;
};

class MockD1 {
  inserts: unknown[][] = [];
  submissions = new Map<string, MockSubmissionRow>();
  nonces = new Map<string, number>();
  rateLimits = new Map<string, { count: number; expiresAt: number }>();

  prepare(sql: string) {
    return {
      bind: (...values: unknown[]) => ({
        run: async () => {
          if (sql.includes("DELETE FROM stamp_nonces")) {
            const cutoff = Number(values[0] ?? 0);
            for (const [salt, expiresAt] of this.nonces.entries()) {
              if (expiresAt < cutoff) this.nonces.delete(salt);
            }
            return { meta: { changes: 0 } };
          }
          if (sql.includes("DELETE FROM rate_limits")) {
            const cutoff = Number(values[0] ?? 0);
            for (const [key, entry] of this.rateLimits.entries()) {
              if (entry.expiresAt < cutoff) this.rateLimits.delete(key);
            }
            return { meta: { changes: 0 } };
          }
          if (sql.includes("INSERT OR IGNORE INTO stamp_nonces")) {
            const salt = String(values[0]);
            const expiresAt = Number(values[1]);
            if (this.nonces.has(salt)) {
              return { meta: { changes: 0 } };
            }
            this.nonces.set(salt, expiresAt);
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO submissions")) {
            this.inserts.push(values);
            const id = String(values[0]);
            this.submissions.set(id, {
              id,
              form_id: String(values[1]),
              submitted_at: String(values[2]),
              payload: String(values[6]),
              status: String(values[8]),
              notification_status: String(values[9] ?? "legacy"),
              notification_attempts: 0,
              notification_error: null,
              notified_at: null
            });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("SET notification_status = 'sent'")) {
            const notifiedAt = String(values[0]);
            const id = String(values[1]);
            const row = this.submissions.get(id);
            if (row) {
              row.notification_status = "sent";
              row.notification_attempts += 1;
              row.notification_error = null;
              row.notified_at = notifiedAt;
            }
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.includes("SET notification_status = 'failed'") && sql.includes("notification_attempts = ?")) {
            const attempts = Number(values[0]);
            const errorMessage = String(values[1]);
            const id = String(values[2]);
            const row = this.submissions.get(id);
            if (row) {
              row.notification_status = "failed";
              row.notification_attempts = attempts;
              row.notification_error = errorMessage;
            }
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.includes("SET notification_status = 'failed'")) {
            const errorMessage = String(values[0]);
            const id = String(values[1]);
            const row = this.submissions.get(id);
            if (row) {
              row.notification_status = "failed";
              row.notification_attempts += 1;
              row.notification_error = errorMessage;
            }
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.includes("SET notification_status = 'skipped'")) {
            const id = String(values[0]);
            const row = this.submissions.get(id);
            if (row) {
              row.notification_status = "skipped";
            }
            return { meta: { changes: row ? 1 : 0 } };
          }
          this.inserts.push(values);
          return { meta: { changes: 1 } };
        },
        first: async () => {
          if (sql.includes("INSERT INTO rate_limits")) {
            const key = String(values[0]);
            const expiresAt = Number(values[1]);
            const existing = this.rateLimits.get(key);
            const count = (existing?.count ?? 0) + 1;
            this.rateLimits.set(key, { count, expiresAt });
            return { hit_count: count };
          }
          return null;
        },
        all: async () => {
          if (sql.includes("FROM submissions") && sql.includes("notification_status IN ('pending', 'failed')")) {
            const maxAttempts = Number(values[0]);
            const limit = Number(values[1]);
            const results = Array.from(this.submissions.values())
              .filter(
                (row) =>
                  row.status === "accepted" &&
                  (row.notification_status === "pending" ||
                    row.notification_status === "failed") &&
                  row.notification_attempts < maxAttempts
              )
              .sort((a, b) => a.submitted_at.localeCompare(b.submitted_at))
              .slice(0, limit)
              .map(({ id, form_id, submitted_at, payload }) => ({
                id,
                form_id,
                submitted_at,
                payload
              }));
            return { results };
          }
          return { results: [] };
        }
      })
    };
  }
}

function makeEnv(config = baseConfig()) {
  const db = new MockD1();
  const env = {
    DB: db as unknown as D1Database,
    FORM_CONFIG: JSON.stringify(config)
  } satisfies WorkerEnv;

  return { db, env };
}

function baseConfig() {
  return {
    contact: {
      allowedOrigins: ["https://site.test"],
      requiredFields: ["email", "message"],
      emailFields: ["email"],
      dateFields: [] as string[],
      minLength: undefined as Record<string, number> | undefined,
      maxLinks: 2,
      turnstile: false,
      turnstileAction: undefined as string | undefined,
      turnstileHostnames: undefined as string[] | undefined,
      challengeDifficulty: undefined as number | undefined,
      challengeTtlMs: undefined as number | undefined,
      minFillMs: undefined as number | undefined,
      quarantinePhrases: undefined as string[] | undefined,
      quarantineOnZeroInteraction: undefined as boolean | undefined,
      rateLimit: undefined as
        | { maxRequests: number; windowSeconds: number }
        | undefined,
      requireBusinessEmail: undefined as boolean | undefined,
      blockedEmailDomains: undefined as string[] | undefined,
      blockedPhrases: undefined as string[] | undefined,
      notification: undefined as
        | {
            enabled?: boolean;
            subject?: string;
            subjectField?: string;
            subjectPrefix?: string;
            fallbackSubject?: string;
            formLabel?: string;
            omitFields?: string[];
            replyToField?: string;
          }
        | undefined
    }
  };
}

function post(body: Record<string, unknown>, headers: HeadersInit = {}) {
  return new Request("https://worker.test/submit/contact", {
    method: "POST",
    headers: {
      origin: "https://site.test",
      "content-type": "application/json",
      ...headers
    },
    body: JSON.stringify(body)
  });
}

function testEmail() {
  return ["sender", "example.test"].join("@");
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function yesterday() {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

describe("form Worker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stores accepted submissions and returns JSON for embedded forms", async () => {
    const { db, env } = makeEnv();

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      env
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ ok: true });
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://site.test"
    );
    expect(db.inserts).toHaveLength(1);
  });

  it("does not require Turnstile when config omits it", async () => {
    const config = JSON.parse(JSON.stringify(baseConfig()));
    delete config.contact.turnstile;
    const { db, env } = makeEnv(config);

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      env
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
    const checks = JSON.parse(String(db.inserts[0]?.[7]));
    expect(checks).toMatchObject({ turnstile: "disabled" });
  });

  it("does not store honeypot spam", async () => {
    const { db, env } = makeEnv();

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello",
        website: "filled"
      }),
      env
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(db.inserts).toHaveLength(0);
  });

  it("does not store submissions above the link limit", async () => {
    const { db, env } = makeEnv();

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "https://one.test https://two.test https://three.test",
        website: ""
      }),
      env
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(0);
  });

  it("does not store submissions that contain a blocked phrase", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        blockedPhrases: ["opt out", "unsubscribe"]
      }
    });

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Respond with stop to opt out.",
        website: ""
      }),
      env
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(db.inserts).toHaveLength(0);
  });

  it("stores submissions that do not match any blocked phrase", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        blockedPhrases: ["opt out", "unsubscribe"]
      }
    });

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello, I have a question about your product.",
        website: ""
      }),
      env
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
  });

  it("stores Turnstile action and hostname checks when they match", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        turnstile: true,
        turnstileAction: "contact",
        turnstileHostnames: ["site.test"]
      }
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        success: true,
        action: "contact",
        hostname: "site.test"
      })
    );

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello",
        turnstileToken: "token",
        website: ""
      }),
      { ...env, TURNSTILE_SECRET_KEY: "turnstile_secret" }
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
    const checks = JSON.parse(String(db.inserts[0]?.[7]));
    expect(checks).toMatchObject({
      turnstile: "verified",
      turnstileAction: "contact",
      turnstileHostname: "site.test"
    });
  });

  it("does not store submissions with a Turnstile action mismatch", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        turnstile: true,
        turnstileAction: "contact"
      }
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        success: true,
        action: "signup",
        hostname: "site.test"
      })
    );

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello",
        turnstileToken: "token",
        website: ""
      }),
      { ...env, TURNSTILE_SECRET_KEY: "turnstile_secret" }
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(db.inserts).toHaveLength(0);
  });

  it("does not store submissions with a Turnstile hostname mismatch", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        turnstile: true,
        turnstileHostnames: ["site.test"]
      }
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        success: true,
        action: "contact",
        hostname: "other.test"
      })
    );

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello",
        turnstileToken: "token",
        website: ""
      }),
      { ...env, TURNSTILE_SECRET_KEY: "turnstile_secret" }
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(db.inserts).toHaveLength(0);
  });

  it("rejects submissions that are too short for a minLength field", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        minLength: { message: 20 }
      }
    });

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hi", website: "" }),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Field too short: message (minimum 20 characters)"
    });
    expect(db.inserts).toHaveLength(0);
  });

  it("rejects disallowed origins", async () => {
    const { db, env } = makeEnv();

    const response = await worker.fetch(
      post(
        { email: testEmail(), message: "Hello", website: "" },
        { origin: "https://other.test" }
      ),
      env
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Origin not allowed"
    });
    expect(db.inserts).toHaveLength(0);
  });

  it("allows local preview origins when localhost is allowed", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        allowedOrigins: ["localhost"]
      }
    });

    for (const origin of [
      "http://localhost:4000",
      "http://127.0.0.1:4020",
      "http://0.0.0.0:4020"
    ]) {
      const response = await worker.fetch(
        post(
          { email: testEmail(), message: "Hello", website: "" },
          { origin }
        ),
        env
      );

      expect(response.status).toBe(202);
      expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    }

    expect(db.inserts).toHaveLength(3);
  });

  it("returns clear errors for invalid form config", async () => {
    const db = new MockD1();
    const env = {
      DB: db as unknown as D1Database,
      FORM_CONFIG: JSON.stringify({ contact: { allowedOrigins: [] } })
    } satisfies WorkerEnv;

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      env
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: 'Form "contact" allowedOrigins must be a non-empty array'
    });
    expect(db.inserts).toHaveLength(0);
  });

  it("rejects invalid email field values", async () => {
    const { db, env } = makeEnv();

    const response = await worker.fetch(
      post({ email: "not-an-email", message: "Hello", website: "" }),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Email field must be valid: email"
    });
    expect(db.inserts).toHaveLength(0);
  });

  it("rejects free email providers when business email is required", async () => {
    const { db, env } = makeEnv({
      contact: { ...baseConfig().contact, requireBusinessEmail: true }
    });

    const response = await worker.fetch(
      post({ email: "person@gmail.com", message: "Hello", website: "" }),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Please use your work email address."
    });
    expect(db.inserts).toHaveLength(0);
  });

  it("accepts work email addresses when business email is required", async () => {
    const { db, env } = makeEnv({
      contact: { ...baseConfig().contact, requireBusinessEmail: true }
    });

    const response = await worker.fetch(
      post({ email: ["sender", "acme.co"].join("@"), message: "Hello", website: "" }),
      env
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
  });

  it("rejects custom blocked email domains", async () => {
    const { db, env } = makeEnv({
      contact: { ...baseConfig().contact, blockedEmailDomains: ["example.test"] }
    });

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Please use your work email address."
    });
    expect(db.inserts).toHaveLength(0);
  });

  it("stores submissions with date fields set to today or later", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        requiredFields: ["email", "message", "eventDate"],
        dateFields: ["eventDate"]
      }
    });

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello",
        eventDate: today(),
        website: ""
      }),
      env
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
  });

  it("rejects date fields in the past", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        requiredFields: ["email", "message", "eventDate"],
        dateFields: ["eventDate"]
      }
    });

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello",
        eventDate: yesterday(),
        website: ""
      }),
      env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Date field must be today or later: eventDate"
    });
    expect(db.inserts).toHaveLength(0);
  });

  it("rejects invalid date field values", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        requiredFields: ["email", "message", "eventDate"],
        dateFields: ["eventDate"]
      }
    });

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello",
        eventDate: "2026-02-31",
        website: ""
      }),
      env
    );

    expect(response.status).toBe(400);
    expect(db.inserts).toHaveLength(0);
  });

  it("sends notifications after storing accepted submissions", async () => {
    const { db, env } = makeEnv();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      {
        ...env,
        RESEND_API_KEY: "re_test_key",
        NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
        EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
      }
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const request = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(request.body));
    expect(body.text).not.toContain("Website:");
    expect(body.text).not.toContain("(blank)");
    expect(body.html).toContain("<!doctype html>");
    expect(body.html).not.toContain("Website");
  });

  it("preserves field-name capitalization in notification labels", async () => {
    const { db, env } = makeEnv();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const response = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello",
        ID_number: "12345",
        CRM_tool: "Example CRM",
        URL: "https://example.com"
      }),
      {
        ...env,
        RESEND_API_KEY: "re_test_key",
        NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
        EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
      }
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const request = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(request.body));
    expect(body.text).toContain("ID number: 12345");
    expect(body.text).toContain("CRM tool: Example CRM");
    expect(body.text).toContain("URL: https://example.com");
  });

  it("places fields before metadata, formats multiline values as blocks, and honors formLabel and omitFields", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        notification: {
          formLabel: "Partner application",
          omitFields: ["internal_tag"]
        }
      }
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const response = await worker.fetch(
      post({
        full_name: "Alex",
        email: testEmail(),
        message: "Line one\nLine two",
        internal_tag: "hidden-from-email",
        website: ""
      }),
      {
        ...env,
        RESEND_API_KEY: "re_test_key",
        NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
        EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
      }
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
    expect(JSON.stringify(db.inserts[0])).toContain("hidden-from-email");
    expect(fetchSpy).toHaveBeenCalledOnce();
    const request = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(request.body));
    expect(body.text).toContain("Full name: Alex\nEmail:");
    expect(body.text).toContain("\n\nMessage:\nLine one\nLine two\n\n---\nForm: Partner application\n");
    expect(body.text).not.toContain("Internal tag");
    expect(body.text).not.toContain("hidden-from-email");
  });

  it("uses a form-specific notification subject", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        notification: {
          subject: "Form-specific notification subject"
        }
      }
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      {
        ...env,
        RESEND_API_KEY: "re_test_key",
        NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
        EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
      }
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const request = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(request.body))).toMatchObject({
      subject: "Form-specific notification subject"
    });
  });

  it("builds notification subjects from a submitted subject field", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        notification: {
          subjectField: "subject",
          subjectPrefix: "example.com - ",
          fallbackSubject: "New message"
        }
      }
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const response = await worker.fetch(
      post({
        email: testEmail(),
        subject: "Coffee",
        message: "Hello",
        website: ""
      }),
      {
        ...env,
        RESEND_API_KEY: "re_test_key",
        NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
        EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
      }
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const request = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(request.body))).toMatchObject({
      subject: "example.com - Coffee"
    });
  });

  it("uses a fallback notification subject when the submitted subject is empty", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        notification: {
          subjectField: "subject",
          subjectPrefix: "example.com - ",
          fallbackSubject: "New message"
        }
      }
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const response = await worker.fetch(
      post({
        email: testEmail(),
        subject: "  ",
        message: "Hello",
        website: ""
      }),
      {
        ...env,
        RESEND_API_KEY: "re_test_key",
        NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
        EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
      }
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const request = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(request.body))).toMatchObject({
      subject: "New message"
    });
  });

  it("formats notification timestamps in a configured time zone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T19:11:49.660Z"));
    const { db, env } = makeEnv();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      {
        ...env,
        RESEND_API_KEY: "re_test_key",
        NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
        EMAIL_FROM: "PRIVATE_VERIFIED_SENDER",
        NOTIFICATION_TIME_ZONE: "America/Los_Angeles"
      }
    );

    expect(response.status).toBe(202);
    expect(db.inserts).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const request = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(request.body));
    expect(body.text).toContain("Submitted at: Jun 1, 2026, 12:11 PM PDT");
  });

  it("returns required: false from GET /challenge/:formId when challengeDifficulty is unset", async () => {
    const { env } = makeEnv();

    const response = await worker.fetch(
      new Request("https://worker.test/challenge/contact", {
        method: "GET",
        headers: { origin: "https://site.test" }
      }),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ required: false });
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://site.test"
    );
  });

  it("rejects GET /challenge/:formId from disallowed or missing origins", async () => {
    const { env } = makeEnv({
      contact: { ...baseConfig().contact, challengeDifficulty: 8 }
    });

    const missingOrigin = await worker.fetch(
      new Request("https://worker.test/challenge/contact"),
      { ...env, STAMP_SECRET: "stamp-secret" }
    );
    expect(missingOrigin.status).toBe(403);

    const wrongOrigin = await worker.fetch(
      new Request("https://worker.test/challenge/contact", {
        headers: { origin: "https://evil.test" }
      }),
      { ...env, STAMP_SECRET: "stamp-secret" }
    );
    expect(wrongOrigin.status).toBe(403);
  });

  it("issues, verifies, and enforces single-use proof-of-work challenges for JSON and FormData", async () => {
    const { db, env } = makeEnv({
      contact: { ...baseConfig().contact, challengeDifficulty: 8 }
    });
    const fullEnv = { ...env, STAMP_SECRET: "stamp-test-secret" };

    // Missing challenge is treated as spam (202 without id or insert).
    const withoutChallenge = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      fullEnv
    );
    expect(withoutChallenge.status).toBe(202);
    await expect(withoutChallenge.json()).resolves.toEqual({ ok: true });
    expect(db.inserts).toHaveLength(0);

    // Fetch and solve a challenge, then submit via JSON.
    const challengeRes = await worker.fetch(
      new Request("https://worker.test/challenge/contact", {
        headers: { origin: "https://site.test" }
      }),
      fullEnv
    );
    expect(challengeRes.status).toBe(200);
    const challenge = (await challengeRes.json()) as {
      required: true;
      salt: string;
      difficulty: number;
      expires_at: number;
      signature: string;
    };
    expect(challenge.required).toBe(true);
    expect(challenge.difficulty).toBe(8);

    const nonce = await solveChallenge(challenge.salt, challenge.difficulty);
    const solution = {
      salt: challenge.salt,
      difficulty: challenge.difficulty,
      expires_at: challenge.expires_at,
      signature: challenge.signature,
      nonce
    };

    const accepted = await worker.fetch(
      post({
        email: testEmail(),
        message: "Hello with PoW",
        website: "",
        challenge: solution
      }),
      fullEnv
    );
    expect(accepted.status).toBe(202);
    const acceptedBody = (await accepted.json()) as { ok: boolean; id?: string };
    expect(acceptedBody.ok).toBe(true);
    expect(acceptedBody.id).toBeTruthy();
    expect(db.inserts).toHaveLength(1);
    // Challenge field must not leak into stored fields payload.
    expect(JSON.parse(String(db.inserts[0]?.[6]))).not.toHaveProperty("challenge");
    expect(JSON.parse(String(db.inserts[0]?.[7]))).toMatchObject({
      challenge: "verified"
    });

    // Replaying the same solved challenge is rejected.
    const replay = await worker.fetch(
      post({
        email: testEmail(),
        message: "Replay attempt",
        website: "",
        challenge: solution
      }),
      fullEnv
    );
    expect(replay.status).toBe(202);
    await expect(replay.json()).resolves.toEqual({ ok: true });
    expect(db.inserts).toHaveLength(1);

    // FormData submission with JSON-encoded challenge string also succeeds.
    const secondChallenge = (await (
      await worker.fetch(
        new Request("https://worker.test/challenge/contact", {
          headers: { origin: "https://site.test" }
        }),
        fullEnv
      )
    ).json()) as typeof challenge;
    const secondNonce = await solveChallenge(
      secondChallenge.salt,
      secondChallenge.difficulty
    );
    const formData = new FormData();
    formData.append("email", testEmail());
    formData.append("message", "Hello from FormData");
    formData.append("website", "");
    formData.append(
      "challenge",
      JSON.stringify({
        salt: secondChallenge.salt,
        difficulty: secondChallenge.difficulty,
        expires_at: secondChallenge.expires_at,
        signature: secondChallenge.signature,
        nonce: secondNonce
      })
    );

    const formAccepted = await worker.fetch(
      new Request("https://worker.test/submit/contact", {
        method: "POST",
        headers: { origin: "https://site.test" },
        body: formData
      }),
      fullEnv
    );
    expect(formAccepted.status).toBe(202);
    const formAcceptedBody = (await formAccepted.json()) as {
      ok: boolean;
      id?: string;
    };
    expect(formAcceptedBody.id).toBeTruthy();
    expect(db.inserts).toHaveLength(2);
    expect(JSON.parse(String(db.inserts[1]?.[6]))).not.toHaveProperty("challenge");
  });

  it("rejects out-of-range challengeDifficulty in FORM_CONFIG", async () => {
    const { env } = makeEnv({
      contact: { ...baseConfig().contact, challengeDifficulty: 30 }
    });

    const response = await worker.fetch(
      new Request("https://worker.test/challenge/contact", {
        headers: { origin: "https://site.test" }
      }),
      env
    );
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("challengeDifficulty")
    });
  });

  it("quarantines submissions faster than minFillMs without sending email and accepts slower ones", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T18:00:00.000Z"));

    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        challengeDifficulty: 8,
        challengeTtlMs: 900_000,
        minFillMs: 4_000
      }
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const fullEnv = {
      ...env,
      STAMP_SECRET: "stamp-test-secret",
      RESEND_API_KEY: "re_test_key",
      NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
      EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
    };

    const ch1 = (await (
      await worker.fetch(
        new Request("https://worker.test/challenge/contact", {
          headers: { origin: "https://site.test" }
        }),
        fullEnv
      )
    ).json()) as {
      required: true;
      salt: string;
      difficulty: number;
      issued_at: number;
      expires_at: number;
      signature: string;
    };
    expect(ch1.issued_at).toBe(Date.now());
    const nonce1 = await solveChallenge(ch1.salt, ch1.difficulty);

    // Submit after only 1 second: quarantined in D1, no email sent, generic 202 without id.
    vi.advanceTimersByTime(1_000);
    const fastRes = await worker.fetch(
      post({
        email: testEmail(),
        message: "Fast headless submit",
        website: "",
        challenge: { ...ch1, nonce: nonce1 }
      }),
      fullEnv
    );
    expect(fastRes.status).toBe(202);
    await expect(fastRes.json()).resolves.toEqual({ ok: true });
    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0]?.[8]).toBe("quarantined");
    expect(JSON.parse(String(db.inserts[0]?.[7]))).toMatchObject({
      challenge: "too_fast",
      fillMs: 1_000,
      quarantineReasons: ["too_fast"]
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Waiting and replaying the same salt is dropped because the salt was consumed.
    vi.advanceTimersByTime(5_000);
    const replayRes = await worker.fetch(
      post({
        email: testEmail(),
        message: "Replayed after wait",
        website: "",
        challenge: { ...ch1, nonce: nonce1 }
      }),
      fullEnv
    );
    expect(replayRes.status).toBe(202);
    await expect(replayRes.json()).resolves.toEqual({ ok: true });
    expect(db.inserts).toHaveLength(1);

    // Fresh challenge submitted after minFillMs is accepted and emails normally.
    const ch2 = (await (
      await worker.fetch(
        new Request("https://worker.test/challenge/contact", {
          headers: { origin: "https://site.test" }
        }),
        fullEnv
      )
    ).json()) as typeof ch1;
    const nonce2 = await solveChallenge(ch2.salt, ch2.difficulty);

    vi.advanceTimersByTime(6_500);
    const okRes = await worker.fetch(
      post({
        email: testEmail(),
        message: "Legitimate human submit",
        website: "",
        challenge: { ...ch2, nonce: nonce2 }
      }),
      fullEnv
    );
    expect(okRes.status).toBe(202);
    const okBody = (await okRes.json()) as { ok: boolean; id?: string };
    expect(okBody.id).toBeTruthy();
    expect(db.inserts).toHaveLength(2);
    expect(db.inserts[1]?.[8]).toBe("accepted");
    expect(JSON.parse(String(db.inserts[1]?.[7]))).toMatchObject({
      challenge: "verified",
      fillMs: 6_500
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("quarantines zero-interaction submissions and quarantinePhrases while keeping them in D1", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        quarantineOnZeroInteraction: true,
        quarantinePhrases: ["form outreach", "cold email"]
      }
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{}", { status: 200 })
    );
    const fullEnv = {
      ...env,
      RESEND_API_KEY: "re_test_key",
      NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
      EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
    };

    // Zero keydowns + zero pastes + outreach phrase -> quarantined, interaction stripped from payload.
    const qRes = await worker.fetch(
      post({
        email: testEmail(),
        message: "We built a form outreach system like cold email.",
        website: "",
        interaction: { keydowns: 0, pastes: 0, focusedFields: 2 }
      }),
      fullEnv
    );
    expect(qRes.status).toBe(202);
    await expect(qRes.json()).resolves.toEqual({ ok: true });
    expect(db.inserts).toHaveLength(1);
    expect(db.inserts[0]?.[8]).toBe("quarantined");
    expect(JSON.parse(String(db.inserts[0]?.[6]))).not.toHaveProperty("interaction");
    expect(JSON.parse(String(db.inserts[0]?.[7]))).toMatchObject({
      interaction: { keydowns: 0, pastes: 0, focusedFields: 2 },
      quarantineReasons: ["quarantine_phrase", "zero_interaction"]
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Pasting a clean message passes zero-interaction check.
    const pasteRes = await worker.fetch(
      post({
        email: testEmail(),
        message: "Interested in SFTP replacement for nightly CSV drops.",
        website: "",
        interaction: { keydowns: 0, pastes: 1, focusedFields: 2 }
      }),
      fullEnv
    );
    expect(pasteRes.status).toBe(202);
    const pasteBody = (await pasteRes.json()) as { ok: boolean; id?: string };
    expect(pasteBody.id).toBeTruthy();
    expect(db.inserts[1]?.[8]).toBe("accepted");
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("records request.cf network metadata in checks", async () => {
    const { db, env } = makeEnv();
    const req = post({ email: testEmail(), message: "Hello", website: "" });
    Object.defineProperty(req, "cf", {
      value: {
        asn: 16509,
        asOrganization: "Amazon.com, Inc.",
        country: "US",
        colo: "SEA"
      }
    });

    const response = await worker.fetch(req, env);
    expect(response.status).toBe(202);
    expect(JSON.parse(String(db.inserts[0]?.[7]))).toMatchObject({
      network: {
        asn: 16509,
        asOrganization: "Amazon.com, Inc.",
        country: "US",
        colo: "SEA"
      }
    });
  });

  it("enforces per-IP rateLimit with 429 and Retry-After", async () => {
    const { db, env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        rateLimit: { maxRequests: 2, windowSeconds: 60 }
      }
    });
    const fullEnv = { ...env, IP_HASH_SECRET: "rate-limit-secret" };

    const headers = { "CF-Connecting-IP": "203.0.113.10" };
    const r1 = await worker.fetch(post({ email: testEmail(), message: "One", website: "" }, headers), fullEnv);
    const r2 = await worker.fetch(post({ email: testEmail(), message: "Two", website: "" }, headers), fullEnv);
    const r3 = await worker.fetch(post({ email: testEmail(), message: "Three", website: "" }, headers), fullEnv);

    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(r3.headers.get("access-control-allow-origin")).toBe("https://site.test");
    expect(db.inserts).toHaveLength(2);
  });

  it("rejects minFillMs without challengeDifficulty in FORM_CONFIG", async () => {
    const { env } = makeEnv({
      contact: { ...baseConfig().contact, minFillMs: 3000 }
    });

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      env
    );
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("minFillMs requires challengeDifficulty > 0")
    });
  });

  it("records notification_status = sent in D1 when Resend accepts", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ id: "email-ok-1" }), { status: 200 }));

    const { db, env } = makeEnv();
    const response = await worker.fetch(
      post({ email: testEmail(), message: "Hello", website: "" }),
      {
        ...env,
        RESEND_API_KEY: "resend-key",
        NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
        EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
      }
    );

    expect(response.status).toBe(202);
    const body = (await response.json()) as { id: string };
    const row = db.submissions.get(body.id);
    expect(row).toMatchObject({
      status: "accepted",
      notification_status: "sent",
      notification_attempts: 1,
      notification_error: null
    });
    expect(row?.notified_at).toBeTruthy();
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("records notification_status = failed and retries via scheduled handler", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ statusCode: 401, message: "API key is invalid" }), {
          status: 401
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "email-retry-ok" }), { status: 200 })
      );

    const { db, env } = makeEnv();
    const fullEnv = {
      ...env,
      RESEND_API_KEY: "resend-key",
      NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
      EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
    };

    const response = await worker.fetch(
      post({ email: testEmail(), message: "Please follow up", website: "" }),
      fullEnv
    );
    expect(response.status).toBe(202);
    const body = (await response.json()) as { id: string };

    expect(db.submissions.get(body.id)).toMatchObject({
      status: "accepted",
      notification_status: "failed",
      notification_attempts: 1,
      notified_at: null
    });
    expect(db.submissions.get(body.id)?.notification_error).toContain("HTTP 401");

    await worker.scheduled({} as ScheduledController, fullEnv);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(db.submissions.get(body.id)).toMatchObject({
      notification_status: "sent",
      notification_attempts: 2,
      notification_error: null
    });
    expect(db.submissions.get(body.id)?.notified_at).toBeTruthy();
  });

  it("ignores legacy, quarantined, skipped, and exhausted rows in scheduled retries", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ id: "email-ok" }), { status: 200 }));

    const { db, env } = makeEnv();
    db.submissions.set("legacy-row", {
      id: "legacy-row",
      form_id: "contact",
      submitted_at: "2026-01-01T00:00:00.000Z",
      payload: JSON.stringify({ email: testEmail(), message: "Old" }),
      status: "accepted",
      notification_status: "legacy",
      notification_attempts: 0,
      notification_error: null,
      notified_at: null
    });
    db.submissions.set("quarantined-row", {
      id: "quarantined-row",
      form_id: "contact",
      submitted_at: "2026-01-02T00:00:00.000Z",
      payload: JSON.stringify({ email: testEmail(), message: "Spam" }),
      status: "quarantined",
      notification_status: "failed",
      notification_attempts: 0,
      notification_error: null,
      notified_at: null
    });
    db.submissions.set("exhausted-row", {
      id: "exhausted-row",
      form_id: "contact",
      submitted_at: "2026-01-03T00:00:00.000Z",
      payload: JSON.stringify({ email: testEmail(), message: "Too many" }),
      status: "accepted",
      notification_status: "failed",
      notification_attempts: 96,
      notification_error: "HTTP 401",
      notified_at: null
    });

    await worker.scheduled({} as ScheduledController, {
      ...env,
      RESEND_API_KEY: "resend-key",
      NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
      EMAIL_FROM: "PRIVATE_VERIFIED_SENDER"
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends structured, escaped HTML alongside plain text to Resend", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ id: "email-html-1" }), { status: 200 }));

    const { env } = makeEnv({
      contact: {
        ...baseConfig().contact,
        requiredFields: ["full_name", "email", "site", "notes"],
        emailFields: ["email"],
        notification: {
          formLabel: "Collab application",
          omitFields: ["request_type"],
          replyToField: "email"
        }
      }
    });

    const response = await worker.fetch(
      post({
        full_name: "Ada <Admin>",
        email: testEmail(),
        site: "https://example.org/mixes",
        notes: "Line one\n<script>alert(1)</script>",
        request_type: "hidden-flag",
        website: ""
      }),
      {
        ...env,
        RESEND_API_KEY: "resend-key",
        NOTIFICATION_TO: "PRIVATE_DESTINATION_ADDRESS",
        EMAIL_FROM: "PRIVATE_VERIFIED_SENDER",
        NOTIFICATION_TIME_ZONE: "America/Los_Angeles"
      }
    );

    expect(response.status).toBe(202);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const requestInit = fetchSpy.mock.calls[0]?.[1] as { body?: string };
    const payload = JSON.parse(requestInit.body ?? "{}") as {
      text: string;
      html: string;
    };

    expect(payload.text).toContain("Full name: Ada <Admin>");
    expect(payload.html).toContain("<!doctype html>");
    expect(payload.html).toContain("Collab application");
    expect(payload.html).toContain("Ada &lt;Admin&gt;");
    expect(payload.html).toContain('href="https://example.org/mixes"');
    expect(payload.html).toContain("Line one<br>&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(payload.html).not.toContain("<script>");
    expect(payload.html).not.toContain("hidden-flag");
  });
});

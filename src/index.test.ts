import { afterEach, describe, expect, it, vi } from "vitest";
import { solveChallenge } from "@djpardis/stamp/client";
import worker from "./index";

type WorkerEnv = Parameters<typeof worker.fetch>[1];

class MockD1 {
  inserts: unknown[][] = [];
  nonces = new Map<string, number>();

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
          if (sql.includes("INSERT OR IGNORE INTO stamp_nonces")) {
            const salt = String(values[0]);
            const expiresAt = Number(values[1]);
            if (this.nonces.has(salt)) {
              return { meta: { changes: 0 } };
            }
            this.nonces.set(salt, expiresAt);
            return { meta: { changes: 1 } };
          }
          this.inserts.push(values);
          return { meta: { changes: 1 } };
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
    expect(body.html).toBeUndefined();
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
    expect(body.text).toContain("ID number:\n12345");
    expect(body.text).toContain("CRM tool:\nExample CRM");
    expect(body.text).toContain("URL:\nhttps://example.com");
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
});

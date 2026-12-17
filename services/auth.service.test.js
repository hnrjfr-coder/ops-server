import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { findUserByAuthIdentity } from "../lib/auth-profile.js";
import {
  assertAccountIsNotDeactivated,
  loginUser,
  resolveRegistrationSupervisor,
  resetUserPassword,
} from "./auth.service.js";

async function assertLoginRejected(action, expected, expectedReason) {
  const originalWarn = console.warn;
  const logEntries = [];
  console.warn = (line) => logEntries.push(JSON.parse(line));
  try {
    await assert.rejects(action(), expected);
  } finally {
    console.warn = originalWarn;
  }
  if (expectedReason) {
    assert.ok(
      logEntries.some(
        ({ event, reason }) => event === "auth.login_failed" && reason === expectedReason,
      ),
    );
  }
}

function supabaseWithError(error) {
  return {
    auth: {
      signInWithPassword: async () => ({ data: null, error }),
    },
  };
}

test("auth profile lookup falls back to the normalized email when the auth ID is mismatched", async () => {
  const profile = { id: "legacy-profile-id", email: "employee@example.com" };
  const lookups = [];
  const userRepository = {
    async findUnique({ where }) {
      lookups.push(where);
      return where.id ? null : profile;
    },
  };

  const result = await findUserByAuthIdentity({
    id: "supabase-auth-id",
    email: " Employee@Example.com ",
  }, userRepository);

  assert.equal(result, profile);
  assert.deepEqual(lookups, [
    { id: "supabase-auth-id" },
    { email: "employee@example.com" },
  ]);
});

test("registration resolves the selected funder to its sole active supervisor", () => {
  assert.equal(resolveRegistrationSupervisor([{ id: "supervisor-1" }]), "supervisor-1");
});

test("registration rejects a funder without an active supervisor", () => {
  assert.throws(
    () => resolveRegistrationSupervisor([]),
    { statusCode: 400, message: "The selected funder has no active supervisor and cannot be selected." },
  );
});

test("registration rejects a funder with multiple active supervisors", () => {
  assert.throws(
    () => resolveRegistrationSupervisor([{ id: "supervisor-1" }, { id: "supervisor-2" }]),
    { statusCode: 400, message: "The selected funder has multiple active supervisors. Contact an administrator to resolve the assignment." },
  );
});

test("employee registration must resolve to the funder's single active supervisor", () => {
  assert.equal(resolveRegistrationSupervisor([{ id: "supervisor-1" }]), "supervisor-1");
});

test("deactivated accounts cannot authenticate while pending employees retain their approval flow", () => {
  assert.throws(
    () => assertAccountIsNotDeactivated({ id: "employee-1", status: "DEACTIVATED" }),
    {
      statusCode: 403,
      message: "Your account has been deactivated. Please contact your administrator.",
    },
  );
  assert.doesNotThrow(() => assertAccountIsNotDeactivated({ id: "employee-2", status: "ACTIVE" }));
  assert.doesNotThrow(() => assertAccountIsNotDeactivated({ id: "employee-3", status: "PENDING_ADMIN_APPROVAL" }));
});

test("phone identifiers are rejected with an email-specific 400 error", async () => {
  await assertLoginRejected(
    () => loginUser({ email: "+234 803 123 4567", password: "password1" }),
    {
      statusCode: 400,
      message: "Please sign in using your registered email address, not your phone number.",
    },
  );
});

test("malformed email identifiers are rejected before authentication", async () => {
  await assertLoginRejected(
    () => loginUser({ email: "not-an-email", password: "password1" }),
    {
      statusCode: 400,
      message: "Please enter a valid email address.",
    },
  );
});

test("Supabase login failures map unverified email, invalid credentials, and rate limits", async () => {
  const login = (providerError) =>
    loginUser(
      { email: "person@example.com", password: "password1" },
      { supabaseAdmin: supabaseWithError(providerError) },
    );

  await assertLoginRejected(
    () => login({ code: "email_not_confirmed", status: 400 }),
    {
      statusCode: 403,
      message: "Your email address has not been verified yet. Please check your inbox or contact an admin.",
    },
    "email_not_confirmed",
  );
  await assertLoginRejected(
    () => login({ code: "invalid_credentials", status: 400 }),
    {
      statusCode: 401,
      message: "Incorrect email or password. Double-check for typos or Caps Lock and try again.",
    },
    "invalid_credentials",
  );
  await assertLoginRejected(
    () => login({ code: "over_request_rate_limit", status: 400 }),
    {
      statusCode: 429,
      message: "Too many failed sign-in attempts. Please wait a few minutes before trying again.",
    },
    "rate_limited",
  );
});

test("local login distinguishes unknown users, missing password hashes, and wrong passwords", async () => {
  const passwordHash = await bcrypt.hash("correct-password", 4);
  const login = (user, password = "password1") =>
    loginUser(
      { email: "person@example.com", password },
      {
        supabaseAdmin: null,
        userRepository: { findUnique: async () => user },
      },
    );
  const invalidCredentials = {
    statusCode: 401,
    message: "Incorrect email or password. Double-check for typos or Caps Lock and try again.",
  };

  await assertLoginRejected(() => login(null), invalidCredentials, "local_user_not_found");
  await assertLoginRejected(
    () => login({ passwordHash: null }),
    {
      statusCode: 403,
      message: "Password sign-in is not configured for this account. Please contact your administrator.",
    },
    "local_password_hash_missing",
  );
  await assertLoginRejected(
    () => login({ passwordHash }),
    invalidCredentials,
    "local_password_mismatch",
  );
});

test("password reset updates a user with a recovery access token without returning it", async () => {
  const calls = [];
  const result = await resetUserPassword(
    { access_token: "recovery-access-token", password: "new-password" },
    {
      supabaseUrl: "https://project.supabase.co/",
      publishableKey: "publishable-key",
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return { ok: true, status: 200, json: async () => ({ id: "user-1" }) };
      },
    },
  );

  assert.deepEqual(result, { message: "Your password has been updated." });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://project.supabase.co/auth/v1/user");
  assert.equal(calls[0].options.method, "PUT");
  assert.equal(calls[0].options.headers.apikey, "publishable-key");
  assert.equal(calls[0].options.headers.Authorization, "Bearer recovery-access-token");
  assert.equal(calls[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].options.body), { password: "new-password" });
});

test("password reset verifies token hashes and exchanges PKCE codes before updating", async () => {
  for (const [recoveryInput, exchangeUrl, exchangeBody] of [
    [
      { token_hash: "recovery-hash" },
      "https://project.supabase.co/auth/v1/verify",
      { token_hash: "recovery-hash", type: "recovery" },
    ],
    [
      { code: "pkce-code", code_verifier: "pkce-verifier" },
      "https://project.supabase.co/auth/v1/token?grant_type=pkce",
      { auth_code: "pkce-code", code_verifier: "pkce-verifier" },
    ],
  ]) {
    const calls = [];
    await resetUserPassword(
      { ...recoveryInput, password: "new-password" },
      {
        supabaseUrl: "https://project.supabase.co",
        publishableKey: "publishable-key",
        fetchImpl: async (url, options) => {
          calls.push({ url, options });
          return {
            ok: true,
            status: 200,
            json: async () =>
              url === exchangeUrl
                ? { access_token: "verified-recovery-token" }
                : { id: "user-1" },
          };
        },
      },
    );

    assert.equal(calls[0].url, exchangeUrl);
    assert.deepEqual(JSON.parse(calls[0].options.body), exchangeBody);
    assert.equal(calls[1].url, "https://project.supabase.co/auth/v1/user");
    assert.equal(calls[1].options.method, "PUT");
    assert.equal(calls[1].options.headers.apikey, "publishable-key");
    assert.equal(calls[1].options.headers.Authorization, "Bearer verified-recovery-token");
    assert.equal(calls[1].options.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(calls[1].options.body), { password: "new-password" });
  }
});

test("password reset rejects missing token material and expired links with safe errors", async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return {
      ok: false,
      status: 400,
      json: async () => ({ code: "otp_expired", message: "sensitive provider detail" }),
    };
  };
  const options = {
    supabaseUrl: "https://project.supabase.co",
    publishableKey: "publishable-key",
    fetchImpl,
  };

  await assert.rejects(
    resetUserPassword({ password: "new-password" }, options),
    {
      statusCode: 400,
      message: "The recovery link is missing a valid token. Request a new password reset email.",
    },
  );
  await assert.rejects(
    resetUserPassword({ token_hash: "expired-hash", password: "new-password" }, options),
    {
      statusCode: 400,
      message: "This recovery link is invalid or has expired. Request a new password reset email.",
    },
  );
  assert.equal(fetchCalls, 1);
});

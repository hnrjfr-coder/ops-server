import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { findUserByAuthIdentity } from "../lib/auth-profile.js";
import {
  assertAccountIsNotDeactivated,
  loginUser,
  resolveRegistrationSupervisor,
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

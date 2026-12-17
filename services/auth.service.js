import bcrypt from "bcryptjs";
import { prisma } from "../lib/prisma.js";
import { getSupabaseAdmin } from "../lib/supabase.js";
import { findUserByAuthIdentity } from "../lib/auth-profile.js";
import { accountTypes, isValidRegistrationOption } from "../config/registration-options.js";

const publicUser = (user) => {
  const { passwordHash: _passwordHash, ...safeUser } = user;
  return safeUser;
};

function logLoginFailure(reason, details = {}) {
  console.warn(
    JSON.stringify({
      event: "auth.login_failed",
      reason,
      ...details,
    }),
  );
}

function logPasswordResetFailure(reason, details = {}) {
  console.warn(
    JSON.stringify({
      event: "auth.password_reset_failed",
      reason,
      ...details,
    }),
  );
}

const phoneIdentifierPattern = /^(?=.*\d)\+?[\d\s().-]+$/;
const validEmailPattern = /^\S+@\S+\.\S+$/;
const invalidCredentialsMessage =
  "Incorrect email or password. Double-check for typos or Caps Lock and try again.";
const rateLimitedMessage =
  "Too many failed sign-in attempts. Please wait a few minutes before trying again.";

function createLoginError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function getSupabaseLoginFailure(error) {
  const code = String(error.code || "").toLowerCase();
  const status = Number(error.status);

  if (status === 429 || code === "over_request_rate_limit") {
    return {
      reason: "rate_limited",
      statusCode: 429,
      message: rateLimitedMessage,
    };
  }
  if (code === "email_not_confirmed") {
    return {
      reason: "email_not_confirmed",
      statusCode: 403,
      message: "Your email address has not been verified yet. Please check your inbox or contact an admin.",
    };
  }
  if (code === "invalid_credentials") {
    return {
      reason: "invalid_credentials",
      statusCode: 401,
      message: invalidCredentialsMessage,
    };
  }
  if (status >= 500) {
    return {
      reason: "supabase_auth_unavailable",
      statusCode: 503,
      message: "Sign-in is temporarily unavailable. Please try again shortly.",
    };
  }
  return {
    reason: "supabase_auth_rejected",
    statusCode: 401,
    message: invalidCredentialsMessage,
  };
}

function passwordResetError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function readSupabaseResponse(response) {
  const payload = await response.json().catch(() => ({}));
  if (response.ok) return payload;

  const providerCode = String(payload.code || payload.error_code || "").toLowerCase();
  const reason =
    response.status === 429 || providerCode.includes("rate_limit")
      ? "rate_limited"
      : response.status === 400 || response.status === 401
        ? "invalid_or_expired_recovery_token"
        : "supabase_auth_error";
  logPasswordResetFailure(reason, {
    providerCode: providerCode || null,
    providerStatus: response.status,
  });
  if (response.status === 429 || providerCode.includes("rate_limit")) {
    throw passwordResetError(
      "Too many attempts. Please wait a few minutes before requesting another password update.",
      429,
    );
  }
  if (response.status === 400 || response.status === 401) {
    throw passwordResetError(
      "This recovery link is invalid or has expired. Request a new password reset email.",
      400,
    );
  }
  throw passwordResetError(
    "Password updates are temporarily unavailable. Please try again later.",
    503,
  );
}

const accountSetupFields = [
  "fundingBankName",
  "fundingAccountHolderName",
  "fundingAccountNumber",
  "payoutBankName",
  "payoutAccountHolderName",
  "payoutAccountNumber",
];

const isValidAccountSetupValue = (field, value) => {
  const text = String(value ?? "").trim();
  if (field.endsWith("AccountNumber")) return /^\d{10}$/.test(text);
  if (field.endsWith("AccountHolderName")) return /^[\p{L}][\p{L}\s.'-]{1,99}$/u.test(text);
  return /^[\p{L}\p{N}][\p{L}\p{N}\s&.'()-]{1,99}$/u.test(text);
};

const accountSetupInput = (input) =>
  Object.fromEntries(accountSetupFields.map((field) => [field, String(input[field] ?? "").trim()]));

export function getInitialAccountStatus(accountType) {
  return String(accountType || "").toUpperCase() === "EMPLOYEE" ? "PENDING_ADMIN_APPROVAL" : "ACTIVE";
}

export function assertAccountIsNotDeactivated(user) {
  if (user?.status === "DEACTIVATED") {
    logLoginFailure("account_deactivated");
    throw createLoginError(
      "Your account has been deactivated. Please contact your administrator.",
      403,
    );
  }
}

export function resolveRegistrationSupervisor(supervisors) {
  if (supervisors.length !== 1) {
    const error = new Error(supervisors.length === 0
      ? "The selected funder has no active supervisor and cannot be selected."
      : "The selected funder has multiple active supervisors. Contact an administrator to resolve the assignment.");
    error.statusCode = 400;
    throw error;
  }
  return supervisors[0].id;
}

export async function registerUser(input) {
  const name = String(input.name || "").trim();
  const phone = String(input.phone || "").trim();
  const email = String(input.email || "").trim().toLowerCase();
  const password = String(input.password || "");
  const funder = String(input.funder || "").trim();
  const accountType = String(input.accountType || "").trim().toUpperCase();
  const accountSetup = accountSetupInput(input);
  const registrationOptions = await getRegistrationOptions();

  if (!name || !phone || !email || !password || !accountType) {
    const error = new Error("name, phone, email, password, and accountType are required.");
    error.statusCode = 400;
    throw error;
  }
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    const error = new Error("Enter a valid email address.");
    error.statusCode = 400;
    throw error;
  }
  if (accountType !== "EMPLOYEE") {
    const error = new Error("Public registration is only available for employee accounts.");
    error.statusCode = 403;
    throw error;
  }
  if (!funder) {
    const error = new Error("Select a funder.");
    error.statusCode = 400;
    throw error;
  }
  if (password.length < 8) {
    const error = new Error("Password must be at least 8 characters.");
    error.statusCode = 400;
    throw error;
  }
  const invalidSetupField = accountSetupFields.find((field) => !isValidAccountSetupValue(field, accountSetup[field]));
  if (invalidSetupField) {
    const error = new Error("Enter valid bank, account holder, and 10-digit account details for both funding and payout.");
    error.statusCode = 400;
    throw error;
  }
  if (!isValidRegistrationOption(registrationOptions.funders, funder)) {
    const error = new Error("Select a valid active funder.");
    error.statusCode = 400;
    throw error;
  }
  const selectedFunder = await prisma.user.findFirst({
    where: { id: funder, accountType: "FUNDER", status: "ACTIVE" },
    select: { id: true },
  });
  if (!selectedFunder) {
    const error = new Error("Select a valid active funder.");
    error.statusCode = 400;
    throw error;
  }
  const supervisors = await prisma.user.findMany({
    where: { funderId: funder, accountType: "SUPERVISOR", status: "ACTIVE" },
    select: { id: true },
  });
  const supervisor = resolveRegistrationSupervisor(supervisors);
  const assignment = { managerId: supervisor, funderId: null, supervisor };
  if (!isValidRegistrationOption(registrationOptions.accountTypes, accountType)) {
    const error = new Error("Select a valid work account type.");
    error.statusCode = 400;
    throw error;
  }

  const existingUser = await prisma.user.findUnique({ where: { email } });
  if (existingUser) {
    const error = new Error("An account with this email already exists.");
    error.statusCode = 409;
    throw error;
  }

  const supabaseAdmin = getSupabaseAdmin();
  let supabaseUser;

  if (supabaseAdmin) {
    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: {
        name,
        phone,
        supervisor: assignment.supervisor,
        funder,
        accountType,
        status: getInitialAccountStatus(accountType),
        ...accountSetup,
      },
    });
    if (error) {
      const authError = new Error(error.message);
      authError.statusCode = error.status || 400;
      throw authError;
    }
    supabaseUser = data.user;
  }

  try {
    const user = await prisma.user.create({
      data: {
        id: supabaseUser?.id,
        name,
        phone,
        email,
        passwordHash: supabaseUser ? null : await bcrypt.hash(password, 12),
        ...assignment,
        accountType,
        status: getInitialAccountStatus(accountType),
        ...accountSetup,
      },
    });
    return publicUser(user);
  } catch (error) {
    if (supabaseAdmin && supabaseUser) await supabaseAdmin.auth.admin.deleteUser(supabaseUser.id);
    throw error;
  }
}

export async function completeAccountSetup(userId, input) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    const error = new Error("Account not found.");
    error.statusCode = 404;
    throw error;
  }

  const submitted = accountSetupInput(input);
  const updates = {};
  for (const field of accountSetupFields) {
    const existing = String(user[field] ?? "").trim();
    if (isValidAccountSetupValue(field, existing)) continue;
    if (!isValidAccountSetupValue(field, submitted[field])) {
      const error = new Error("Complete each missing bank, account holder, and 10-digit account detail.");
      error.statusCode = 400;
      throw error;
    }
    updates[field] = submitted[field];
  }

  const updatedUser = Object.keys(updates).length
    ? await prisma.user.update({ where: { id: userId }, data: updates })
    : user;
  return publicUser(updatedUser);
}

export async function loginUser(
  input,
  { supabaseAdmin = getSupabaseAdmin(), userRepository = prisma.user } = {},
) {
  const email = String(input.email || "").trim().toLowerCase();
  const password = String(input.password || "");
  if (!email) {
    throw createLoginError("Please enter your email address.", 400);
  }
  if (!email.includes("@") && phoneIdentifierPattern.test(email)) {
    throw createLoginError(
      "Please sign in using your registered email address, not your phone number.",
      400,
    );
  }
  if (!validEmailPattern.test(email)) {
    throw createLoginError("Please enter a valid email address.", 400);
  }
  if (!password) {
    throw createLoginError("Please enter your password.", 400);
  }

  if (supabaseAdmin) {
    const { data, error } = await supabaseAdmin.auth.signInWithPassword({ email, password });
    if (error) {
      const failure = getSupabaseLoginFailure(error);
      logLoginFailure(failure.reason, {
        providerCode: error.code || null,
        providerStatus: error.status || null,
      });
      throw createLoginError(failure.message, failure.statusCode);
    }
    const profile = await findUserByAuthIdentity(data.user);
    if (!profile) {
      logLoginFailure("ops_profile_not_found");
      const profileError = new Error("Your account profile is not configured.");
      profileError.statusCode = 403;
      throw profileError;
    }
    assertAccountIsNotDeactivated(profile);
    return { user: publicUser(profile), session: data.session };
  }

  const user = await userRepository.findUnique({ where: { email } });
  const failureReason = !user
    ? "local_user_not_found"
    : !user.passwordHash
      ? "local_password_hash_missing"
      : !(await bcrypt.compare(password, user.passwordHash))
        ? "local_password_mismatch"
        : null;
  if (failureReason) {
    logLoginFailure(failureReason);
    if (failureReason === "local_password_hash_missing") {
      throw createLoginError(
        "Password sign-in is not configured for this account. Please contact your administrator.",
        403,
      );
    }
    throw createLoginError(invalidCredentialsMessage, 401);
  }
  assertAccountIsNotDeactivated(user);
  return { user: publicUser(user), session: null };
}

export async function resetUserPassword(
  input,
  {
    fetchImpl = fetch,
    supabaseUrl = process.env.SUPABASE_URL,
    publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY,
  } = {},
) {
  const password = String(input.password || "");
  const accessToken = String(input.access_token || "").trim();
  const tokenHash = String(input.token_hash || "").trim();
  const code = String(input.code || "").trim();
  const codeVerifier = String(input.code_verifier || "").trim();
  const providedCredentials = [accessToken, tokenHash, code].filter(Boolean).length;

  if (password.length < 6) {
    throw passwordResetError("Password must be at least 6 characters.", 400);
  }
  if (providedCredentials !== 1 || (code && !codeVerifier)) {
    throw passwordResetError(
      "The recovery link is missing a valid token. Request a new password reset email.",
      400,
    );
  }
  if (!supabaseUrl || !publishableKey) {
    logPasswordResetFailure("supabase_auth_not_configured");
    throw passwordResetError(
      "Password updates are not configured. Please contact your administrator.",
      503,
    );
  }

  const authUrl = `${supabaseUrl.replace(/\/+$/, "")}/auth/v1`;
  const headers = {
    apikey: publishableKey,
    "Content-Type": "application/json",
  };
  let recoveryAccessToken = accessToken;

  if (tokenHash) {
    const verification = await readSupabaseResponse(
      await fetchImpl(`${authUrl}/verify`, {
        method: "POST",
        headers,
        body: JSON.stringify({ token_hash: tokenHash, type: "recovery" }),
      }),
    );
    recoveryAccessToken = String(verification.access_token || "");
  } else if (code) {
    const exchange = await readSupabaseResponse(
      await fetchImpl(`${authUrl}/token?grant_type=pkce`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          auth_code: code,
          code_verifier: codeVerifier,
        }),
      }),
    );
    recoveryAccessToken = String(exchange.access_token || "");
  }

  if (!recoveryAccessToken) {
    logPasswordResetFailure("recovery_session_missing");
    throw passwordResetError(
      "This recovery link is invalid or has expired. Request a new password reset email.",
      400,
    );
  }

  await readSupabaseResponse(
    await fetchImpl(`${authUrl}/user`, {
      method: "PATCH",
      headers: {
        ...headers,
        Authorization: `Bearer ${recoveryAccessToken}`,
      },
      body: JSON.stringify({ password }),
    }),
  );

  return { message: "Your password has been updated." };
}

export async function getRegistrationOptions() {
  const [activeSupervisors, activeFunders] = await Promise.all([
    prisma.user.findMany({
      where: { accountType: "SUPERVISOR", status: "ACTIVE" },
      select: { id: true, name: true, funderId: true },
      orderBy: { name: "asc" },
    }),
    prisma.user.findMany({
      where: { accountType: "FUNDER", status: "ACTIVE" },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  return {
    supervisors: activeSupervisors.map((user) => ({ value: user.id, label: user.name })),
    funders: activeFunders.map((user) => ({
      value: user.id,
      label: user.name,
      supervisorCount: activeSupervisors.filter((supervisor) => supervisor.funderId === user.id).length,
    })),
    accountTypes,
  };
}

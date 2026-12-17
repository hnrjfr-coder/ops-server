import "dotenv/config";
import { createClient } from "@supabase/supabase-js";

const targetEmail = String(process.argv[2] || "")
  .trim()
  .toLowerCase();

if (!targetEmail || !targetEmail.includes("@")) {
  console.error("Usage: node scripts/send-password-reset.js <email>");
  process.exitCode = 1;
} else {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const brevoApiKey = process.env.BREVO_API_KEY;
  const senderEmail = process.env.BREVO_SENDER_EMAIL || "no-reply@opshub.ng";
  const senderName = process.env.BREVO_SENDER_NAME || "OPS Hub";
  const appUrl = (process.env.APP_URL || "https://opshub.ng").replace(/\/+$/, "");

  if (!supabaseUrl || !supabaseKey || !brevoApiKey) {
    console.error(
      "Missing configuration. Set SUPABASE_URL, SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY), and BREVO_API_KEY.",
    );
    process.exitCode = 1;
  } else {
    try {
      const supabaseAdmin = createClient(supabaseUrl, supabaseKey, {
        auth: {
          autoRefreshToken: false,
          detectSessionInUrl: false,
          persistSession: false,
        },
      });
      const { data, error } = await supabaseAdmin.auth.admin.generateLink({
        type: "recovery",
        email: targetEmail,
        options: { redirectTo: `${appUrl}/reset-password` },
      });

      if (error) {
        console.error(
          `Supabase could not generate a recovery link${error.code ? ` (${error.code})` : ""}.`,
        );
        process.exitCode = 1;
      } else {
        const actionLink = data?.properties?.action_link;
        if (!actionLink) {
          console.error("Supabase did not return a recovery action link.");
          process.exitCode = 1;
        } else {
          const escapeHtml = (value) =>
            String(value)
              .replace(/&/g, "&amp;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;")
              .replace(/"/g, "&quot;")
              .replace(/'/g, "&#39;");
          const safeLink = escapeHtml(actionLink);
          const safeEmail = escapeHtml(targetEmail);
          const htmlContent = `<!doctype html>
<html lang="en">
  <head><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
  <body style="margin:0;padding:24px 12px;background:#0a0a0a;color:#f2f2f2;font-family:Arial,Helvetica,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;">
      <tr><td style="padding:32px 24px;background:#141414;border:1px solid #2e2e2e;border-radius:16px;">
        <p style="margin:0 0 12px;color:#dca52d;font-size:12px;font-weight:bold;letter-spacing:2px;text-transform:uppercase;">OPS Hub</p>
        <h1 style="margin:0 0 16px;color:#f2f2f2;font-size:24px;line-height:1.3;">Reset your password</h1>
        <p style="margin:0 0 24px;color:#c7c7c7;font-size:16px;line-height:1.6;">We received a request to reset the password for ${safeEmail}. Use the button below to choose a new password.</p>
        <p style="margin:0 0 24px;"><a href="${safeLink}" style="display:inline-block;padding:14px 22px;border-radius:8px;background:#dca52d;color:#0a0a0a;font-size:16px;font-weight:bold;text-decoration:none;">Reset Password</a></p>
        <p style="margin:0 0 8px;color:#a3a3a3;font-size:13px;line-height:1.6;">If the button doesn't work, copy and paste this link into your browser:</p>
        <p style="margin:0 0 24px;word-break:break-all;"><a href="${safeLink}" style="color:#dca52d;font-size:13px;line-height:1.6;">${safeLink}</a></p>
        <p style="margin:0;color:#8f8f8f;font-size:12px;line-height:1.6;">For your security, this recovery link expires after a limited time and can only be used once. If you didn't request a password reset, you can ignore this email.</p>
      </td></tr>
    </table>
  </body>
</html>`;
          const textContent = `Reset your OPS Hub password\n\nOpen this link to choose a new password:\n${actionLink}\n\nFor your security, this recovery link expires after a limited time and can only be used once. If you didn't request a password reset, ignore this email.`;
          const response = await fetch("https://api.brevo.com/v3/smtp/email", {
            method: "POST",
            headers: {
              accept: "application/json",
              "api-key": brevoApiKey,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              sender: { email: senderEmail, name: senderName },
              to: [{ email: targetEmail }],
              subject: "Reset your OPS Hub password",
              htmlContent,
              textContent,
            }),
          });

          if (!response.ok) {
            console.error(`Brevo rejected the email request (HTTP ${response.status}).`);
            process.exitCode = 1;
          } else {
            const result = await response.json();
            console.log(
              `Brevo accepted the password reset email. messageId: ${result.messageId || "not provided"}`,
            );
          }
        }
      }
    } catch (error) {
      console.error(
        `Password reset email failed${error?.name ? ` (${error.name})` : ""}. Check Supabase and Brevo connectivity/configuration.`,
      );
      process.exitCode = 1;
    }
  }
}

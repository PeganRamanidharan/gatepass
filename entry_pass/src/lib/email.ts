import nodemailer from "nodemailer";

/** Constructs the institutional email from a student roll number. */
export function studentEmail(entry: string): string {
  return `${entry.trim().toLowerCase()}@iitdabudhabi.ac.ae`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function getSmtpConfig() {
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.replace(/\s+/g, "").trim();
  const host = process.env.SMTP_HOST?.trim() || "smtp.gmail.com";
  const port = Number(process.env.SMTP_PORT || "465");
  const from = process.env.SMTP_FROM?.trim() || (user ? `GatePass <${user}>` : "");

  if (!user || !pass) {
    throw new Error("Missing SMTP configuration. Set SMTP_USER and SMTP_PASS.");
  }

  return { host, port, secure: port === 465, user, pass, from };
}

/** Returns true when SMTP credentials are configured for Email OTP. */
export function isEmailConfigured(): boolean {
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.replace(/\s+/g, "").trim();
  return Boolean(user && pass);
}

/** Verifies required SMTP credentials are configured before issuing an OTP. */
export function assertEmailConfigured(): void {
  getSmtpConfig();
}

/** Sends a 6-digit login OTP email via SMTP (Gmail or any standard SMTP provider). */
export async function sendOtpEmail({
  toEmail,
  recipientName,
  otp,
}: {
  toEmail: string;
  recipientName: string;
  otp: string;
}): Promise<void> {
  const cfg = getSmtpConfig();
  const safeName = escapeHtml(recipientName);
  const safeOtp = escapeHtml(otp);

  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
  });

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 460px; margin: 0 auto; padding: 24px; color: #1d1d1f; background: #ffffff;">
      <h2 style="margin: 0 0 12px; font-size: 20px; color: #8B0000;">GatePass Verification Code</h2>
      <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.5;">Hi ${safeName},</p>
      <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.5;">Use the one-time code below to sign in to GatePass:</p>
      <div style="margin: 20px 0; padding: 16px; border-radius: 12px; background: #f5f5f7; text-align: center; font-size: 30px; font-weight: 700; letter-spacing: 6px; color: #1d1d1f;">
        ${safeOtp}
      </div>
      <p style="margin: 0; font-size: 13px; color: #6e6e73; line-height: 1.5;">
        This code expires in 10 minutes. If you did not request it, you can safely ignore this email.
      </p>
    </div>
  `.trim();

  const text = [
    `Hi ${recipientName},`,
    "",
    `Your GatePass verification code is: ${otp}`,
    "",
    "This code expires in 10 minutes. If you did not request it, you can ignore this email.",
  ].join("\n");

  try {
    await transporter.sendMail({
      from: cfg.from,
      to: toEmail,
      subject: "Your GatePass verification code",
      text,
      html,
    });
  } catch (err) {
    console.error("SMTP send failed:", err);
    throw new Error("Couldn't send the verification email. Try again in a moment.");
  }
}

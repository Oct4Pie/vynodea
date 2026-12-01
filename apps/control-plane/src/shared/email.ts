// SPDX-License-Identifier: Apache-2.0

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: OutgoingEmail): Promise<void>;
}

export function passwordResetEmail(to: string, link: string): OutgoingEmail {
  return linkEmail(to, "Reset your Vynodea password", "Use this link to set a new password. It expires in 30 minutes.", link, "If you did not ask for a password reset, ignore this email.");
}

export function verificationEmail(to: string, link: string): OutgoingEmail {
  return linkEmail(to, "Verify your Vynodea email", "Confirm this email address for your Vynodea account. The link expires in 24 hours.", link, "If you did not create a Vynodea account, ignore this email.");
}

function linkEmail(to: string, subject: string, body: string, link: string, footer: string): OutgoingEmail {
  return {
    to,
    subject,
    text: `${body}\n\n${link}\n\n${footer}\n`,
    html: `<p>${escapeHtml(body)}</p><p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p><p>${escapeHtml(footer)}</p>`
  };
}

function escapeHtml(input: string): string {
  return input.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

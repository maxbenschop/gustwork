import nodemailer from "nodemailer";

export interface Mailer {
  send(message: { to: string; subject: string; text: string }): Promise<void>;
}

/** GUSTWORK_SMTP_URL, e.g. smtps://user:pass@smtp.example.com:465 */
export function smtpMailer(url: string, from: string): Mailer {
  const transport = nodemailer.createTransport(url);
  return {
    async send(m) {
      await transport.sendMail({ from, ...m });
    },
  };
}

export function signInEmail(p: { orgName: string; link: string; code: string; minutes: number }) {
  return {
    subject: `Sign in to ${p.orgName} on Gustwork`,
    text: [
      `Open this link to sign in to ${p.orgName} on Gustwork:`,
      "",
      p.link,
      "",
      `Or enter this code on the sign-in page: ${p.code}`,
      "",
      `The link and the code work once and expire in ${p.minutes} minutes. If you didn't ask to sign in, you can ignore this email.`,
    ].join("\n"),
  };
}

export function inviteEmail(p: { orgName: string; inviter: string; link: string; days: number }) {
  return {
    subject: `${p.inviter} invited you to ${p.orgName} on Gustwork`,
    text: [
      `${p.inviter} invited you to join ${p.orgName} on Gustwork. Open this link to accept:`,
      "",
      p.link,
      "",
      `The link works once and expires in ${p.days} days. If you weren't expecting this, you can ignore this email.`,
    ].join("\n"),
  };
}

export function testEmail(p: { orgName: string; url: string }) {
  return {
    subject: `Test email from ${p.orgName} on Gustwork`,
    text: [
      `This is a test email from Gustwork, sent from Admin → Security at ${p.url}.`,
      "",
      "If you can read it, Gustwork can send sign-in links, invites and notifications. There is nothing else to do.",
    ].join("\n"),
  };
}

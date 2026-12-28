import type { EffectiveSmtp, NotificationChannel, NotificationRecipient, OutgoingNotification } from "@gustwork/core";
import { composeEmail } from "./compose";
import { sendMail } from "./smtp";

/**
 * Email over SMTP, with the environment's or the organization's settings. Every message has a
 * plain-text part. `settings` may be a loader, so saved settings (and their password, which may
 * live in a secret store) are only read when there is something to send.
 */
export class SmtpEmail implements NotificationChannel {
  readonly name = "email" as const;

  constructor(
    private readonly settings: EffectiveSmtp | (() => Promise<EffectiveSmtp>),
    /** Set for an organization's own settings: whose they are, so delivery problems are recorded there. */
    readonly organizationId?: string,
  ) {}

  async send(to: NotificationRecipient, items: OutgoingNotification[]): Promise<void> {
    const { subject, text, html } = composeEmail(to.name, items);
    const smtp = typeof this.settings === "function" ? await this.settings() : this.settings;
    await sendMail(smtp, { to: { name: to.name, address: to.email }, subject, text, html });
  }
}

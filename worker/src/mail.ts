/**
 * The two emails. Delivery is confirm-first: the first message carries only a confirmation link,
 * and the files are sent after the owner of the address uses it. Subjects, bodies and the
 * attachment name are fixed text: nothing a requester typed appears in them, so neither message
 * can carry someone else's words under the disclose.io name. The typed answers exist only inside
 * the generated policy files, which go out only after confirmation.
 */
export const ZIP_NAME = 'policymaker-deployment-bundle.zip'
export const NOTICE_NAME = 'READ-ME-FIRST.txt'
export const SUBJECT = 'Your Policymaker files'
export const CONFIRM_SUBJECT = 'Confirm to receive your Policymaker files'

export const NOTICE = `These files were requested at policymaker.disclose.io and sent after the request was confirmed
from this email address.

disclose.io has not verified who filled in the form or what the files contain. Before you publish anything,
check every contact address, URL and domain in the files, and have your legal and security
stakeholders review the policy.

If you did not ask for these files, do not publish them.
`

export type Mail = {
  to: string
  subject: string
  text: string
  html: string
  attachment?: { filename: string; contentBase64: string }
  idempotencyKey: string
}

export type MailSettings = { from: string; replyTo: string; apiKey: string }
export type SendMail = (mail: Mail) => Promise<boolean>

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!)
}

function toHtml(paragraphs: string[], links: string[]): string {
  return paragraphs
    .map((paragraph) => {
      let html = escapeHtml(paragraph)
      for (const link of links) html = html.replace(escapeHtml(link), `<a href="${escapeHtml(link)}">${escapeHtml(link)}</a>`)
      return `<p>${html}</p>`
    })
    .join('\n')
}

/** First message: a confirmation link and nothing else. No attachment, nothing typed. */
export function composeConfirmMail(input: {
  to: string
  newsletter: boolean
  confirmUrl: string
  blockUrl: string
  idempotencyKey: string
}): Mail {
  const paragraphs = [
    'Someone entered this address at policymaker.disclose.io and asked for a set of policy files to be emailed here.',
    `If that was you, confirm with this link and we will send the files: ${input.confirmUrl}`,
    ...(input.newsletter
      ? ['Confirming also adds this address to the disclose.io newsletter, because the newsletter box was ticked. Every issue has an unsubscribe link.']
      : []),
    'If it was not you, ignore this email. Nothing has been saved, and nothing more will be sent unless the link is used. The link stops working after 24 hours.',
    `To stop Policymaker from ever emailing this address: ${input.blockUrl}`,
    'The disclose.io Project. Questions: hello@disclose.io',
  ]
  return {
    to: input.to,
    subject: CONFIRM_SUBJECT,
    text: paragraphs.join('\n\n') + '\n',
    html: toHtml(paragraphs, [input.confirmUrl, input.blockUrl]),
    idempotencyKey: input.idempotencyKey,
  }
}

/** Second message, sent only after confirmation: the files. */
export function composeMail(input: {
  to: string
  newsletter: boolean
  forgetUrl: string
  zipBase64: string
  idempotencyKey: string
}): Mail {
  const paragraphs = [
    'You confirmed a request at policymaker.disclose.io for these files. If you did not fill in that form yourself, do not publish them, and use the link at the end to delete this address from our records.',
    `Attached is ${ZIP_NAME}. It contains the vulnerability disclosure policy and the safe-harbor clause (each as Markdown and HTML), security.txt, the DNS Security TXT records, and a deployment checklist.`,
    'disclose.io has not verified who filled in the form or what the files contain. Before you publish, check every contact address, URL and domain in them, and have your legal and security stakeholders review the policy.',
    ...(input.newsletter
      ? ['This address is also being added to the disclose.io newsletter, because the newsletter box was ticked. Every issue has an unsubscribe link.']
      : []),
    `We keep this address and today's date for 12 months, then delete them. To delete them now, or to stop any future Policymaker email to this address: ${input.forgetUrl}`,
    'The disclose.io Project. Questions: hello@disclose.io',
  ]
  const html = toHtml(paragraphs, [input.forgetUrl])
  return {
    to: input.to,
    subject: SUBJECT,
    text: paragraphs.join('\n\n') + '\n',
    html,
    attachment: { filename: ZIP_NAME, contentBase64: input.zipBase64 },
    idempotencyKey: input.idempotencyKey,
  }
}

/** Sends through Resend. One recipient, no CC or BCC, and never logs the address or the body. */
export function resendSender(settings: MailSettings, fetcher: typeof fetch = fetch): SendMail {
  return async (mail) => {
    const response = await fetcher('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': mail.idempotencyKey,
      },
      body: JSON.stringify({
        from: settings.from,
        to: [mail.to],
        reply_to: settings.replyTo,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        ...(mail.attachment
          ? { attachments: [{ filename: mail.attachment.filename, content: mail.attachment.contentBase64 }] }
          : {}),
      }),
    })
    return response.ok
  }
}

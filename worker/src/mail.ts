/**
 * The delivery email. Its subject, body and attachment name are fixed text: nothing a requester
 * typed appears in them, so the message cannot be used to carry someone else's words under the
 * disclose.io name. The typed answers exist only inside the generated policy files.
 */
export const ZIP_NAME = 'policymaker-deployment-bundle.zip'
export const NOTICE_NAME = 'READ-ME-FIRST.txt'
export const SUBJECT = 'Your Policymaker files'

export const NOTICE = `Someone entered your email address at policymaker.disclose.io and asked for these files.

disclose.io has not verified who asked for them or what they contain. Before you publish anything,
check every contact address, URL and domain in the files, and have your legal and security
stakeholders review the policy.

If you did not ask for these files, do not publish them.
`

export type Mail = {
  to: string
  subject: string
  text: string
  html: string
  attachment: { filename: string; contentBase64: string }
  idempotencyKey: string
}

export type MailSettings = { from: string; replyTo: string; apiKey: string }
export type SendMail = (mail: Mail) => Promise<boolean>

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!)
}

export function composeMail(input: {
  to: string
  newsletter: boolean
  forgetUrl: string
  zipBase64: string
  idempotencyKey: string
}): Mail {
  const paragraphs = [
    'Someone entered this address at policymaker.disclose.io and asked for these files. If that was not you, do not publish them, and use the link at the end to delete this address from our records.',
    `Attached is ${ZIP_NAME}. It contains the vulnerability disclosure policy and the safe-harbor clause (each as Markdown and HTML), security.txt, the DNS Security TXT records, and a deployment checklist.`,
    'disclose.io has not verified who asked for these files or what they contain. Before you publish, check every contact address, URL and domain in them, and have your legal and security stakeholders review the policy.',
    ...(input.newsletter
      ? ['This address is also being added to the disclose.io newsletter, because the newsletter box was ticked. Every issue has an unsubscribe link.']
      : []),
    `We keep this address and today's date for 12 months, then delete them. To delete them now, or to stop any future Policymaker email to this address: ${input.forgetUrl}`,
    'The disclose.io Project. Questions: hello@disclose.io',
  ]
  const html = paragraphs
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(escapeHtml(input.forgetUrl), `<a href="${escapeHtml(input.forgetUrl)}">${escapeHtml(input.forgetUrl)}</a>`)}</p>`)
    .join('\n')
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
        attachments: [{ filename: mail.attachment.filename, content: mail.attachment.contentBase64 }],
      }),
    })
    return response.ok
  }
}

/**
 * email-smtp.mjs — SMTP send service
 *
 * Nodemailer-based. Fresh transporter per send (avoids stale connection issues).
 * Handles: plain send, reply/forward with threading headers, attachments.
 */

import { createTransport } from 'nodemailer';
import { randomUUID } from 'crypto';
import {
  getAccountCredentials, insertMessage, addMessageToLabel, getSystemLabel,
  ensureLabelsForAccount, insertAttachments, getDb,
} from './email-db.mjs';
import { createHash } from 'crypto';
import { accountTlsPolicy, allowsPlaintext, certificateErrorCode, tlsOptions, untrustedCertificateError } from './email-tls.mjs';

const SEND_RETRY_DELAY_MS = 2000;

function threadId(messageId) {
  if (!messageId) return createHash('sha1').update(randomUUID()).digest('hex');
  return createHash('sha1').update(messageId).digest('hex');
}

// The account's tls_policy (email-tls.mjs) decides the certificate check and
// whether STARTTLS is required: without requireTLS nodemailer sends the
// password in clear to a server that does not offer STARTTLS.
function getTransporter(creds, secureOverride) {
  const port = parseInt(creds.smtp_port, 10) || 587;
  const isSecure = typeof secureOverride === 'boolean' ? secureOverride : (port === 465);
  const policy = accountTlsPolicy(creds);
  return createTransport({
    host: creds.smtp_host,
    port,
    secure: isSecure,
    requireTLS: !isSecure && !allowsPlaintext(policy),
    auth: { user: creds.username, pass: creds.password },
    connectionTimeout: 15000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
    tls: tlsOptions(policy),
  });
}

/** A certificate that does not verify becomes the error that says how to allow it; any other error stays itself. */
function explainSmtpError(err, creds) {
  const code = certificateErrorCode(err);
  return code ? untrustedCertificateError(creds.smtp_host, creds.email_address || creds.username, code) : err;
}

// Dry-run SMTP test used by Settings UI. Verifies auth, optionally sends a
// real "Hello from NHA" message to the configured address. Same TLS-mode
// auto-fallback pattern as IMAP.
export async function testSmtpConnection(creds, { sendTest = false } = {}) {
  if (!creds?.smtp_host) throw new Error('smtp_host required');
  if (!creds?.username || !creds?.password) throw new Error('Username and password required');
  const port = parseInt(creds.smtp_port, 10) || 587;
  const firstSecure = port === 465;
  const trySend = async (secure) => {
    const t = getTransporter(creds, secure);
    try {
      await t.verify();
      let sendInfo = null;
      if (sendTest) {
        const to = creds.email_address || creds.username;
        const from = creds.from_name ? `${creds.from_name} <${creds.email_address || creds.username}>` : (creds.email_address || creds.username);
        sendInfo = await t.sendMail({
          from,
          to,
          subject: 'NHA — Email di prova',
          text: `Questo è un messaggio di prova inviato da NotHumanAllowed (${new Date().toISOString()}).\n\nSe lo vedi, la configurazione SMTP è corretta.`,
          html: `<p>Questo è un messaggio di prova inviato da <strong>NotHumanAllowed</strong> (${new Date().toISOString()}).</p><p>Se lo vedi, la configurazione SMTP è corretta.</p>`,
        });
      }
      try { t.close(); } catch {}
      return { ok: true, secure, sent: !!sendInfo, messageId: sendInfo?.messageId || null };
    } catch (err) {
      try { t.close(); } catch {}
      throw err;
    }
  };
  try {
    return await trySend(firstSecure);
  } catch (err) {
    // A certificate that does not verify is the answer, not a wrong guess of
    // the TLS mode: the other mode would meet the same certificate.
    if (certificateErrorCode(err)) throw explainSmtpError(err, creds);
    const looksTls = /greeting|tls|ssl|wrong version number|protocol|handshake/i.test(err.message || '');
    if (looksTls) {
      try {
        const r = await trySend(!firstSecure);
        return { ...r, message: `Fallback TLS=${!firstSecure} (heuristic was wrong for this server)` };
      } catch (err2) {
        if (certificateErrorCode(err2)) throw explainSmtpError(err2, creds);
        throw new Error(`SMTP test failed (both TLS modes): ${err.message} / ${err2.message}`);
      }
    }
    throw err;
  }
}

/**
 * Send an email.
 *
 * @param {string} accountId
 * @param {object} opts
 *   - to: string | string[]
 *   - cc: string | string[] (optional)
 *   - bcc: string | string[] (optional)
 *   - subject: string
 *   - bodyHtml: string
 *   - bodyText: string (optional, auto-generated from html if omitted)
 *   - inReplyTo: string (Message-ID of original, for replies)
 *   - references: string[] (for threading)
 *   - attachments: [{filename, content: Buffer|string, contentType}]
 *   - replyToMessageDbId: string (DB id of original message, for label assignment)
 */
export async function sendEmail(accountId, opts) {
  const creds = getAccountCredentials(accountId);
  if (!creds?.smtp_host) throw new Error('No SMTP credentials configured for this account');

  const msgId = `<${randomUUID()}@nha.local>`;
  const fromLine = creds.from_name ? `${creds.from_name} <${creds.email_address}>` : creds.email_address;

  const toList = toArray(opts.to);
  if (!toList.length) throw new Error('At least one recipient (To) is required');

  const mailOpts = {
    messageId: msgId,
    from: fromLine,
    to: toList.join(', '),
    subject: opts.subject || '',
    html: opts.bodyHtml || '',
    text: opts.bodyText || stripHtml(opts.bodyHtml || ''),
  };

  if (opts.cc?.length)         mailOpts.cc  = Array.isArray(opts.cc)  ? opts.cc.join(', ')  : opts.cc;
  if (opts.bcc?.length)        mailOpts.bcc = Array.isArray(opts.bcc) ? opts.bcc.join(', ') : opts.bcc;
  if (opts.inReplyTo)          mailOpts['In-Reply-To'] = opts.inReplyTo;
  if (opts.references?.length) mailOpts['References']  = opts.references.join(' ');

  if (opts.attachments?.length) {
    mailOpts.attachments = opts.attachments.map(a => ({
      filename: a.filename,
      content:  a.content,
      contentType: a.contentType || 'application/octet-stream',
    }));
  }

  // Three attempts for a network that drops; a certificate that does not
  // verify is not retried. Until 17.0.7 an attempt that failed before one
  // that succeeded still threw, so a message that had left looked failed.
  const transporter = getTransporter(creds);
  for (let attempt = 0; ; attempt++) {
    try {
      await transporter.sendMail(mailOpts);
      break;
    } catch (err) {
      if (certificateErrorCode(err) || attempt === 2) throw explainSmtpError(err, creds);
      await new Promise(r => setTimeout(r, SEND_RETRY_DELAY_MS));
    }
  }

  // ── Save to local DB as "sent" ────────────────────────────────────────
  const now = new Date().toISOString();
  const tid = threadId(opts.inReplyTo || msgId);
  // Ensure system labels exist for this account (first send may precede first sync)
  ensureLabelsForAccount(accountId);
  const sentLabel = getSystemLabel(accountId, 'sent');

  const dbId = insertMessage({
    account_id: accountId,
    imap_folder_path: 'Sent',
    uid: Date.now(), // synthetic UID for sent messages
    message_id: msgId,
    in_reply_to: opts.inReplyTo || null,
    references_list: opts.references || [],
    thread_id: tid,
    subject: opts.subject || '',
    from_address: creds.email_address,
    from_name: creds.from_name || null,
    to_addresses: toArray(opts.to).map(a => ({ address: a, name: '' })),
    cc_addresses: toArray(opts.cc).map(a => ({ address: a, name: '' })),
    bcc_addresses: toArray(opts.bcc).map(a => ({ address: a, name: '' })),
    body_html: opts.bodyHtml || null,
    body_text: opts.bodyText || null,
    body_preview: (opts.bodyText || stripHtml(opts.bodyHtml || '')).slice(0, 255),
    size_bytes: (opts.bodyHtml || '').length,
    has_attachments: (opts.attachments?.length || 0) > 0,
    internal_date: now,
    source: 'sent',
  });

  if (sentLabel) addMessageToLabel(dbId, sentLabel.id);

  return { messageId: msgId, dbId };
}

function toArray(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map(x => typeof x === 'string' ? x : x.address || x.email || '').filter(Boolean);
  return v.split(',').map(s => s.trim()).filter(Boolean);
}

function stripHtml(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

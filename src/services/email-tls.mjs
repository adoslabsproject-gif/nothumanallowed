/**
 * How far an email account trusts its IMAP and SMTP servers (tls_policy).
 *
 *   verify                 TLS with a certificate that verifies (default)
 *   untrusted-certificate  TLS with any certificate: for a server with its
 *                          own certificate that the user trusts
 *   plaintext              also a connection without TLS, the behaviour of
 *                          every account up to 17.0.7
 *
 * Until 17.0.7 every account was 'plaintext': any certificate was accepted,
 * IMAP fell back by itself to a connection without TLS, and SMTP sent the
 * password in clear to a server that did not offer STARTTLS. On an untrusted
 * network whoever answered in the server's place got the password. The
 * policy is chosen per account with `nha email tls <address> <policy>`.
 */

export const TLS_POLICIES = ['verify', 'untrusted-certificate', 'plaintext'];
export const DEFAULT_TLS_POLICY = 'verify';

export function isTlsPolicy(value) {
  return TLS_POLICIES.includes(value);
}

/** The account's policy; a missing or unknown value is the default, never a weaker one. */
export function accountTlsPolicy(account) {
  return isTlsPolicy(account?.tls_policy) ? account.tls_policy : DEFAULT_TLS_POLICY;
}

/** Options for tls.connect: the certificate is checked unless the account trusts any. */
export function tlsOptions(policy, extra = {}) {
  return { ...extra, rejectUnauthorized: policy === 'verify' };
}

export function allowsPlaintext(policy) {
  return policy === 'plaintext';
}

// The codes OpenSSL and Node give a certificate that does not verify.
const CERTIFICATE_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'CERT_REJECTED', 'CERT_REVOKED', 'CERT_SIGNATURE_FAILURE',
  'INVALID_CA', 'HOSTNAME_MISMATCH', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** The certificate code of a TLS failure, looked for in the error and in what it wraps. */
export function certificateErrorCode(err) {
  for (let e = err, depth = 0; e && depth < 5; e = e.cause, depth += 1) {
    if (typeof e.code === 'string' && CERTIFICATE_CODES.has(e.code)) return e.code;
    const named = typeof e.message === 'string' && e.message.match(/\b([A-Z][A-Z_]{8,})\b/);
    if (named && CERTIFICATE_CODES.has(named[1])) return named[1];
    if (typeof e.message === 'string' && /self[- ]signed certificate|unable to verify the first certificate|certificate has expired|Hostname\/IP does not match certificate/i.test(e.message)) {
      return e.message;
    }
  }
  return null;
}

/** The error shown when a certificate does not verify: what happened and the one command that allows it. */
export function untrustedCertificateError(host, address, reason) {
  const err = new Error(
    `The certificate of ${host} is not trusted (${reason}). Nothing was sent: the password would reach ` +
    `whoever answered in the server's place. If you trust this server, allow it for this account only: ` +
    `nha email tls ${address || '<address>'} untrusted-certificate`,
  );
  err.code = 'NHA_UNTRUSTED_CERTIFICATE';
  return err;
}

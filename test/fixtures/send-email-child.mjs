/**
 * Runs in a child process whose HOME is a temporary directory (email-db.mjs
 * opens ~/.nha/email.db at import): creates one account and sends one
 * message through sendEmail to the SMTP server on SMTP_PORT. Exit 0 when
 * sendEmail resolves, 1 with the error on stderr when it throws.
 */

const { createAccount, setTlsPolicyByAddress } = await import('../../src/services/email-db.mjs');
const { sendEmail } = await import('../../src/services/email-smtp.mjs');

const id = createAccount({
  email_address: 'nico@example.it', display_name: 'Nico',
  smtp_host: '127.0.0.1', smtp_port: Number(process.env.SMTP_PORT),
  username: 'nico', password: 'secret',
});
setTlsPolicyByAddress('nico@example.it', 'plaintext');

try {
  await sendEmail(id, { to: 'someone@example.it', subject: 'Hello', bodyText: 'Body', bodyHtml: '<p>Body</p>' });
  process.exit(0);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

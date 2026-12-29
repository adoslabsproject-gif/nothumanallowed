/**
 * `nha email` — settings of the email accounts that only the command line changes.
 *
 * Subcommands:
 *   nha email accounts                 list the accounts and their TLS policy
 *   nha email tls <address> <policy>   set how far one account trusts its servers
 *
 * The policies are in services/email-tls.mjs. Weakening one is a choice made
 * by name, for one account: it is not a field of the settings form.
 */

import { TLS_POLICIES, isTlsPolicy } from '../services/email-tls.mjs';
import { fail, info, ok } from '../ui.mjs';

const USAGE = 'Usage: nha email accounts | nha email tls <address> <' + TLS_POLICIES.join('|') + '>';

async function loadDb() {
  const db = await import('../services/email-db.mjs');
  if (!db.SQLITE_AVAILABLE) {
    fail('Email accounts are not available on this platform (better-sqlite3 is missing).');
    process.exit(1);
  }
  return db;
}

export async function cmdEmail(args) {
  const sub = args[0];

  if (sub === 'accounts') {
    const { listAccounts } = await loadDb();
    const accounts = listAccounts();
    if (accounts.length === 0) {
      info('No email accounts. Add one in nha ui → Settings.');
      return;
    }
    for (const a of accounts) console.log(`  ${a.email_address}  ${a.tls_policy}`);
    return;
  }

  if (sub === 'tls') {
    const [, address, policy] = args;
    if (!address || !policy) {
      fail(USAGE);
      process.exit(1);
    }
    if (!isTlsPolicy(policy)) {
      fail(`Unknown policy "${policy}". Use one of: ${TLS_POLICIES.join(', ')}`);
      process.exit(1);
    }
    const { setTlsPolicyByAddress } = await loadDb();
    if (!setTlsPolicyByAddress(address, policy)) {
      fail(`No email account ${address}. See them with: nha email accounts`);
      process.exit(1);
    }
    ok(`${address}: ${policy}`);
    if (policy === 'untrusted-certificate') info('Any certificate is accepted for this account: use it only for a server you trust.');
    if (policy === 'plaintext') info('This account may now connect without encryption: the password can be read on the network.');
    info('Restart nha ui or the daemon if they are running.');
    return;
  }

  fail(USAGE);
  process.exit(1);
}

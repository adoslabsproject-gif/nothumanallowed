/**
 * Desktop + webhook notifications — zero dependencies.
 * macOS: osascript, Linux: notify-send, Webhooks: fetch POST
 */

import { execFileSync } from 'child_process';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { NHA_DIR } from '../constants.mjs';

const LOG_FILE = path.join(NHA_DIR, 'ops', 'daemon', 'notifications.log');

/**
 * Send a notification via all configured channels.
 * @param {string} title
 * @param {string} body
 * @param {object} config — NHA config
 */
export async function notify(title, body, config) {
  const ops = config.ops || {};
  const notifs = ops.notifications || {};

  // Desktop notification
  if (notifs.desktop !== false) {
    sendDesktop(title, body);
  }

  // Terminal log
  if (notifs.terminal !== false) {
    logToFile(title, body);
  }

  // Telegram webhook
  if (ops.webhooks?.telegram) {
    sendTelegram(ops.webhooks.telegram, title, body).catch(() => {});
  }

  // Discord webhook
  if (ops.webhooks?.discord) {
    sendDiscord(ops.webhooks.discord, title, body).catch(() => {});
  }
}

function runNotifier(file, args, env) {
  execFileSync(file, args, {
    stdio: 'ignore',
    timeout: 10_000,
    env: env ? { ...process.env, ...env } : process.env,
  });
}

let desktopFailureReported = false;

/**
 * The title and body are written by others (email senders, meeting
 * organisers): they reach the notifier only as arguments of execFile, or as
 * environment variables that the PowerShell script reads, never as code of a
 * shell, AppleScript or PowerShell. Until 17.0.5 they were put into a shell
 * command, and a subject with `$(...)` ran on the user's machine.
 */
export function sendDesktop(title, body, platform = os.platform()) {
  const heading = `NHA: ${title}`;
  const text = body.slice(0, 200);
  try {
    if (platform === 'darwin') {
      // terminal-notifier supports click-to-open; osascript is always there.
      try {
        runNotifier('terminal-notifier', ['-title', heading, '-message', text, '-open', 'http://127.0.0.1:3847', '-group', 'nha']);
      } catch {
        runNotifier('osascript', [
          '-e', 'on run argv',
          '-e', 'display notification (item 2 of argv) with title (item 1 of argv) subtitle "Open nha ui to see details"',
          '-e', 'end run',
          heading, text,
        ]);
      }
    } else if (platform === 'linux') {
      runNotifier('notify-send', ['--', heading, text]);
    } else if (platform === 'win32') {
      runNotifier('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        'New-BurntToastNotification -Text $env:NHA_NOTIFY_TITLE, $env:NHA_NOTIFY_BODY',
      ], { NHA_NOTIFY_TITLE: heading, NHA_NOTIFY_BODY: text });
    }
  } catch (err) {
    // A machine without a notifier fails at every notification: say it once.
    if (!desktopFailureReported) {
      desktopFailureReported = true;
      console.error('[notify] desktop notification failed, the next failures are not repeated:', err.message);
    }
  }
}

function logToFile(title, body) {
  const dir = path.dirname(LOG_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ${title}: ${body}\n`;
  fs.appendFileSync(LOG_FILE, line, { mode: 0o600 });

  // Rotate if > 1MB
  try {
    const stat = fs.statSync(LOG_FILE);
    if (stat.size > 1_048_576) {
      const rotated = LOG_FILE + '.1';
      if (fs.existsSync(rotated)) fs.rmSync(rotated);
      fs.renameSync(LOG_FILE, rotated);
    }
  } catch {}
}

async function sendTelegram(config, title, body) {
  // config format: "botToken:chatId" or { botToken, chatId }
  let botToken, chatId;
  if (typeof config === 'string') {
    [botToken, chatId] = config.split(':');
  } else {
    botToken = config.botToken;
    chatId = config.chatId;
  }
  if (!botToken || !chatId) return;

  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: `*NHA: ${title}*\n${body}`,
      parse_mode: 'Markdown',
    }),
  });
}

async function sendDiscord(webhookUrl, title, body) {
  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: `**NHA: ${title}**\n${body}`,
    }),
  });
}

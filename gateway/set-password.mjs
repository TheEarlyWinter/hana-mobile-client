#!/usr/bin/env node
/**
 * 本机网关账号管理 CLI（gateway/auth.local.json）。
 *
 * 用法：
 *   node gateway/set-password.mjs --username <name>               # 交互式隐藏输入密码并设置/更新
 *   node gateway/set-password.mjs --username <name> --password-stdin
 *   node gateway/set-password.mjs --list                          # 仅列出用户名与角色（不打印哈希）
 *   node gateway/set-password.mjs --delete <name> [--force]       # 删除用户
 * 可选参数：
 *   --role owner|member    默认 owner
 *   --file <path>          指定凭据文件路径（默认 gateway/auth.local.json）
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hashPassword } from './local-auth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_AUTH_FILE = path.join(HERE, 'auth.local.json');
const MIN_PASSWORD_LENGTH = 6;
const MAX_USERNAME_LENGTH = 64;

function parseArgs(argv) {
  const opts = {
    file: DEFAULT_AUTH_FILE,
    username: '',
    role: 'owner',
    passwordStdin: false,
    list: false,
    deleteUser: '',
    force: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--password-stdin') {
      opts.passwordStdin = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--file') {
      opts.file = path.resolve(argv[++i] || '');
    } else if (arg === '--username' || arg === '-u') {
      opts.username = String(argv[++i] || '');
    } else if (arg === '--role') {
      opts.role = String(argv[++i] || '');
    } else if (arg === '--delete') {
      opts.deleteUser = String(argv[++i] || '');
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function readExistingConfig(filePath) {
  if (!fs.existsSync(filePath)) {
    return { version: 1, users: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.users)) {
    throw new Error(`invalid auth config format in ${filePath}`);
  }
  return { version: 1, users: [...parsed.users] };
}

function writeConfigAtomic(filePath, config) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`,
  );
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function readPasswordFromStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      resolve(raw.replace(/^\uFEFF/, '').replace(/\r?\n$/, ''));
    });
    process.stdin.on('error', reject);
  });
}

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('stdin is not a TTY; pass --password-stdin'));
      return;
    }
    process.stdout.write(label);
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    const onData = (buf) => {
      const str = buf.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          reject(new Error('aborted'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    let value = '';
    const cleanup = () => {
      stdin.off('data', onData);
      if (typeof stdin.setRawMode === 'function') stdin.setRawMode(wasRaw);
      stdin.pause();
    };
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function promptUsernameIfNeeded(current) {
  if (current.trim()) return current.trim();
  if (!process.stdin.isTTY) {
    throw new Error('--username is required when stdin is not interactive');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((resolve) => rl.question('Username: ', resolve));
    return String(answer || '').trim();
  } finally {
    rl.close();
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);

  if (opts.help) {
    process.stdout.write(
      'Usage:\n' +
        '  node gateway/set-password.mjs --username <name> [--role owner|member] [--password-stdin]\n' +
        '  node gateway/set-password.mjs --list\n' +
        '  node gateway/set-password.mjs --delete <name> [--force]\n',
    );
    return 0;
  }

  if (opts.list) {
    const cfg = readExistingConfig(opts.file);
    if (cfg.users.length === 0) {
      process.stdout.write('(no users configured)\n');
      return 0;
    }
    for (const user of cfg.users) {
      process.stdout.write(`${user.username}\t${user.role || 'owner'}\n`);
    }
    return 0;
  }

  if (opts.deleteUser) {
    const target = opts.deleteUser.trim().toLowerCase();
    const cfg = readExistingConfig(opts.file);
    const idx = cfg.users.findIndex((u) => String(u.username || '').toLowerCase() === target);
    if (idx === -1) {
      process.stderr.write(`user not found: ${opts.deleteUser}\n`);
      return 1;
    }
    if (cfg.users.length === 1 && !opts.force) {
      process.stderr.write('refusing to delete the last user (pass --force to override)\n');
      return 1;
    }
    const [removed] = cfg.users.splice(idx, 1);
    writeConfigAtomic(opts.file, cfg);
    process.stdout.write(`deleted user: ${removed.username}\n`);
    return 0;
  }

  if (opts.role !== 'owner' && opts.role !== 'member') {
    throw new Error(`invalid --role ${JSON.stringify(opts.role)}; expected owner or member`);
  }

  const username = await promptUsernameIfNeeded(opts.username);
  if (!username || username.length > MAX_USERNAME_LENGTH || /[\u0000-\u001f\u007f]/.test(username)) {
    throw new Error('invalid username');
  }

  let password;
  if (opts.passwordStdin) {
    password = await readPasswordFromStdin();
  } else {
    const first = await promptHidden(`Password for ${username}: `);
    const second = await promptHidden('Confirm password: ');
    if (first !== second) {
      throw new Error('passwords do not match');
    }
    password = first;
  }

  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }

  const { salt, hash } = hashPassword(password);
  const cfg = readExistingConfig(opts.file);
  const lower = username.toLowerCase();
  const idx = cfg.users.findIndex((u) => String(u.username || '').toLowerCase() === lower);
  const nextEntry = { username, role: opts.role, salt, hash };
  if (idx >= 0) {
    cfg.users[idx] = nextEntry;
  } else {
    cfg.users.push(nextEntry);
  }
  writeConfigAtomic(opts.file, cfg);
  process.stdout.write(`${idx >= 0 ? 'updated' : 'added'} user: ${username} (role=${opts.role})\n`);
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`[set-password] ${err?.message || err}\n`);
      process.exitCode = 1;
    });
}

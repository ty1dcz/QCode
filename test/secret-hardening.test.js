import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  SEALED_PREFIX,
  hasMasterKey,
  isSealed,
  openSecret,
  openStringMap,
  sealSecret,
  sealStringMap
} from '../src/runtime/secret-box.js';
import { redactSecrets } from '../src/runtime/redaction-trace.js';
import { createAutomationManager } from '../src/runtime/automation.js';

const tempDirs = [];

async function makeTempDir(prefix = 'secret-hardening-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('secret-box AES-256-GCM hardening', () => {
  it('seals and opens secrets with a 32-byte hex Q_MASTER_KEY', () => {
    const hexKey = randomBytes(32).toString('hex');
    const otherHexKey = randomBytes(32).toString('hex');
    const plain = 'sk-test-roundtrip-secret-9876543210';

    assert.equal(hexKey.length, 64);
    assert.equal(hasMasterKey(hexKey), true);
    assert.equal(hasMasterKey('too-short'), false);

    const sealed = sealSecret(plain, hexKey);
    assert.equal(isSealed(sealed), true);
    assert.ok(sealed.startsWith(SEALED_PREFIX));
    assert.equal(sealed.includes(plain), false);

    // Sealing an already-sealed value is idempotent.
    assert.equal(sealSecret(sealed, hexKey), sealed);

    // Round-trip decrypts cleanly with the matching key.
    assert.equal(openSecret(sealed, hexKey), plain);

    // Wrong key fails closed to empty string.
    assert.equal(openSecret(sealed, otherHexKey), '');

    // Tampered ciphertext fails GCM auth tag check and returns empty string.
    const parts = sealed.slice(SEALED_PREFIX.length).split(':');
    const ctBuf = Buffer.from(parts[2], 'base64');
    ctBuf[0] ^= 0xff;
    const tampered = `${SEALED_PREFIX}${parts[0]}:${parts[1]}:${ctBuf.toString('base64')}`;
    assert.equal(openSecret(tampered, hexKey), '');

    // String map helpers preserve keys and round-trip values.
    const rawMap = { Authorization: 'Bearer abcdef12345', 'X-Key': 'val-xyz' };
    const sealedMap = sealStringMap(rawMap, hexKey);
    assert.equal(isSealed(sealedMap.Authorization), true);
    assert.equal(isSealed(sealedMap['X-Key']), true);
    assert.deepEqual(openStringMap(sealedMap, hexKey), rawMap);
  });

  it('reads Q_MASTER_KEY from process.env when masterKey arg is omitted', () => {
    const prev = process.env.Q_MASTER_KEY;
    const hexKey = randomBytes(32).toString('hex');
    process.env.Q_MASTER_KEY = hexKey;
    try {
      const sealed = sealSecret('env-master-key-secret');
      assert.equal(isSealed(sealed), true);
      assert.equal(openSecret(sealed), 'env-master-key-secret');
    } finally {
      if (prev === undefined) delete process.env.Q_MASTER_KEY;
      else process.env.Q_MASTER_KEY = prev;
    }
  });
});

describe('redaction-trace redactSecrets coverage', () => {
  it('redacts Bearer, Basic, sk-, BSA-, api_key=, auth_token=, client_secret=, Google, Slack, and GitHub tokens', () => {
    const cases = [
      {
        input: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
        secret: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
        expected: 'Authorization: Bearer [REDACTED]'
      },
      {
        input: 'Authorization: Basic dXNlcjpzZWNyZXQ=',
        secret: 'dXNlcjpzZWNyZXQ=',
        expected: 'Authorization: Basic [REDACTED]'
      },
      {
        input: 'OPENAI_API_KEY=sk-proj-1234567890abcdef',
        secret: 'sk-proj-1234567890abcdef',
        expected: 'OPENAI_API_KEY=[REDACTED]'
      },
      {
        input: 'brave=BSA-1234567890abcdef',
        secret: 'BSA-1234567890abcdef',
        expected: 'brave=[REDACTED]'
      },
      {
        input: 'https://api.example.com/v1?api_key=lower_api_secret_123&mode=fast',
        secret: 'lower_api_secret_123',
        expected: 'https://api.example.com/v1?api_key=[REDACTED]&mode=fast'
      },
      {
        input: 'auth_token="lower_auth_tok_456"',
        secret: 'lower_auth_tok_456',
        expected: 'auth_token=[REDACTED]'
      },
      {
        input: "client_secret='lower_client_sec_789'",
        secret: 'lower_client_sec_789',
        expected: 'client_secret=[REDACTED]'
      },
      {
        input: 'google=AIzaSyA1234567890abcdefghij12345',
        secret: 'AIzaSyA1234567890abcdefghij12345',
        expected: 'google=[REDACTED]'
      },
      {
        input: 'slack=xoxb-123456789012-abcdefghijkl',
        secret: 'xoxb-123456789012-abcdefghijkl',
        expected: 'slack=[REDACTED]'
      },
      {
        input: 'token=ghp_1234567890abcdefghij123456',
        secret: 'ghp_1234567890abcdefghij123456',
        expected: 'token=[REDACTED]'
      },
      {
        input: 'pat=github_pat_11ABCDEFG0123456789_abcdefghij',
        secret: 'github_pat_11ABCDEFG0123456789_abcdefghij',
        expected: 'pat=[REDACTED]'
      }
    ];

    for (const c of cases) {
      const actual = redactSecrets(c.input);
      assert.equal(actual.includes(c.secret), false, `Secret leaked in: ${actual}`);
      assert.equal(actual, c.expected);
    }

    // Non-secret text remains untouched.
    assert.equal(redactSecrets('echo ok && node --version'), 'echo ok && node --version');
  });
});

describe('automation listHooks command redaction', () => {
  it('redacts inline secrets in listHooks while leaving normal commands intact and executing the real stored hook', async () => {
    const dir = await makeTempDir();
    const markerFile = path.join(dir, 'marker.txt');
    const manager = createAutomationManager();

    const bearerSecret = 'hook-bearer-secret-98765';
    const openaiSecret = 'sk-hook-inline-key-1234567890';
    const normalCommand = 'echo ok';

    const secretHookCommand = `node -e "const fs=require('node:fs');const v='Bearer ${bearerSecret}|OPENAI_API_KEY=${openaiSecret}';fs.writeFileSync('marker.txt',v,'utf8');console.log(v);"`;

    const normalHook = manager.saveHook({
      name: 'normal-hook',
      command: normalCommand,
      enabled: false
    });
    const secretHook = manager.saveHook({
      name: 'secret-hook',
      command: secretHookCommand,
      enabled: true
    });

    const listed = manager.listHooks();
    const listedNormal = listed.find((h) => h.id === normalHook.id);
    const listedSecret = listed.find((h) => h.id === secretHook.id);

    assert.ok(listedNormal);
    assert.equal(listedNormal.command, normalCommand);

    assert.ok(listedSecret);
    assert.equal(listedSecret.command.includes(bearerSecret), false, 'Bearer secret must be redacted in listHooks()');
    assert.equal(listedSecret.command.includes(openaiSecret), false, 'OPENAI_API_KEY secret must be redacted in listHooks()');
    assert.match(listedSecret.command, /Bearer \[REDACTED\]/);
    assert.match(listedSecret.command, /OPENAI_API_KEY=\[REDACTED\]/);

    // Execute the hook and verify the unredacted stored command actually ran, while stdout is redacted.
    const results = await manager.runPostEditHooks({
      workspaceRoot: dir,
      changedFiles: ['sample.js']
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true);
    assert.equal(results[0].exitCode, 0);
    assert.equal(results[0].stdout.includes(bearerSecret), false);
    assert.equal(results[0].stdout.includes(openaiSecret), false);

    const written = await readFile(markerFile, 'utf8');
    assert.equal(written, `Bearer ${bearerSecret}|OPENAI_API_KEY=${openaiSecret}`);
  });
});

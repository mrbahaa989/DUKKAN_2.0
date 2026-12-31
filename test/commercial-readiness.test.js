import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { isPaymobEventFresh, validatePaymobAmountCurrency } from '../src/saas-paymob.js';
import { buildWhatsAppTemplatePayload, isWhatsAppOptOut } from '../src/whatsapp.js';
import { encryptSnapshotPayload, decryptSnapshotPayload, computeBackupHealth, writeSnapshot, sendMonitoringAlert } from '../src/backups-helper.js';

test('Paymob freshness and amount/currency guards block stale or mismatched payloads', () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  assert.equal(isPaymobEventFresh({ created_at: '2026-12-30T11:30:00Z' }, { nowMs: now }), true);
  assert.equal(isPaymobEventFresh({ created_at: '2026-12-28T10:00:00Z' }, { nowMs: now }), false);
  assert.equal(isPaymobEventFresh({ created_at: '2026-12-30T14:00:00Z' }, { nowMs: now }), false);
  assert.equal(isPaymobEventFresh({}, { nowMs: now }), true);

  assert.equal(validatePaymobAmountCurrency({ amount_cents: 15000, currency: 'EGP' }, 15000, 'EGP').ok, true);
  assert.equal(validatePaymobAmountCurrency({ amount_cents: 14900, currency: 'EGP' }, 15000, 'EGP').reason, 'amount_mismatch');
  assert.equal(validatePaymobAmountCurrency({ amount_cents: 15000, currency: 'USD' }, 15000, 'EGP').reason, 'currency_mismatch');
});

test('WhatsApp template builder and opt-out detection support AR and EN', () => {
  const tpl = buildWhatsAppTemplatePayload('201012345678', 'order_update', 'en', ['#102', 'Shipped']);
  assert.equal(tpl.type, 'template');
  assert.equal(tpl.template.language.code, 'en_US');
  assert.equal(tpl.template.components[0].parameters.length, 2);

  assert.equal(isWhatsAppOptOut('STOP'), true);
  assert.equal(isWhatsAppOptOut('إلغاء'), true);
  assert.equal(isWhatsAppOptOut('توقف!'), true);
  assert.equal(isWhatsAppOptOut('عايز اطلب منتج'), false);
});

test('Backup encryption, health summary, and SSRF-safe monitoring alert guard', async () => {
  const secret = 'strong-backup-secret-12345';
  const raw = JSON.stringify({ products: [{ id: '1' }], sales: [] });
  const enc = encryptSnapshotPayload(raw, secret);
  assert.notEqual(enc, raw);
  assert.equal(decryptSnapshotPayload(enc, secret), raw);
  assert.throws(() => decryptSnapshotPayload(enc, 'wrong-secret-12345678'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dukkan-bk-health-'));
  try {
    assert.equal(computeBackupHealth(dir).status, 'missing');
    writeSnapshot(dir, { admin: {}, meta: { secret: 'x' }, products: [], sales: [] }, 'manual');
    const h = computeBackupHealth(dir);
    assert.equal(h.ok, true);
    assert.equal(h.status, 'healthy');
    assert.equal(h.count, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const blocked = await sendMonitoringAlert({ url: 'http://169.254.169.254/latest/meta-data/', event: 'test' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.skipped, true);
});

test('Legal pages and owner-only deep health endpoint work end-to-end', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dukkan-comm-'));
  const app = createApp({ dataDir });
  const port = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    for (const p of ['/privacy', '/terms', '/refund', '/legal.js']) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, `${p} should return 200`);
    }
    const privacyHtml = await (await fetch(`${base}/privacy`)).text();
    assert.match(privacyHtml, /سياسة الخصوصية/);
    assert.match(privacyHtml, /Privacy Policy/);

    const unauth = await fetch(`${base}/api/system/health-deep`);
    assert.equal(unauth.status, 401);

    app.data.admin = { user: 'owner', pass: 'x' };
    const cookie = `dukkan_session=${app.issueSession('owner')}`;
    const okRes = await fetch(`${base}/api/system/health-deep`, { headers: { cookie } });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(typeof body.uptimeSec, 'number');
    assert.ok(body.backup && body.integrations && body.etaQueue);
    assert.equal(JSON.stringify(body).includes('PAYMOB_SECRET_KEY='), false);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

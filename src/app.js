// Dukkan ERP server orchestrator: mounts auth, security headers, static assets,
// webhooks, ERP modules, sales/catalog routes, ETA readiness, and admin routes.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  hashPassword, hashPasswordAsync, verifyPasswordAsync,
  createServerSession, verifyServerSession, revokeServerSession, revokeUserSessions, revokeAllSessions, pruneSessions,
  parseCookies, RateLimiter, BackoffLimiter,
} from './auth.js';
import { send, sendFile, readJson, readBody, clientIp, isDirectLocalRequest, trustProxyMode, serveStatic, cookie, VERSION, PUBLIC_DIR, API_CSP } from './http.js';
import { barcodeSvg } from './code128.js';
import { upsertBatch } from './units-batches.js';
import { createBooks } from './books.js';
import { createCrm } from './crm.js';
import { createNotify } from './notify.js';
import { createOrders } from './orders.js';
import { licenseState, ensureLicenseMeta } from './license.js';
import { createFleet } from './fleet.js';
import { resolve as resolvePerms, PERMS, ROLES, LEGACY_STAFF } from './permissions.js';
import { recordAudit } from './audit-shifts.js';
import { mountSalesPurchasesRoutes } from './erp-sales-purchases.js';
import { mountAccountingRoutes } from './erp-accounting.js';
import { mountInventoryRoutes } from './erp-inventory.js';
import { mountPartiesRoutes } from './erp-parties.js';
import { mountExecutiveRoutes } from './erp-executive.js';
import { mountRestaurantRoutes } from './restaurant.js';
import { ensureSyncState, backfillMissingSyncAccounting, verifySyncDeviceToken, claimPairingCode } from './sync-protocol.js';
import { createStore } from './store.js';
import { dayIn, systemTimeZone } from './day.js';
import { isSafePublicUrl } from './net-safety.js';
import { verifyWhatsAppSignature, extractWhatsAppEvents, isWhatsAppOptOut } from './whatsapp.js';
import { createCommerceHandlers, ensureCommerce, getRatingStats } from './commerce.js';
import { createLaunchHandlers } from './launch.js';
import { loadDemoProfile, syncDemoBooks } from './demo-data.js';
import { isGeminiConfigured } from './gemini.js';
import { createEtaHandlers, ensureEtaState } from './eta.js';
import { createSalesCatalogHandlers, parseCsv } from './routes-sales.js';
import { createAdminHandlers } from './routes-admin.js';
import { createPosEngine } from './pos-engine.js';
import { createOperationsHandlers } from './routes-operations.js';
import { round2, round3 } from './money.js';
import { createGrowthSuite, ensureGrowthState, decorateProductPricing, DEFAULT_RECEIPT_TEMPLATE } from './growth-suite.js';
import { writeSnapshot, listSnapshots, computeBackupHealth } from './backups-helper.js';
import { ensureFieldReps, getRepByActor } from './field-reps.js';
import { createRepsHandlers } from './routes-reps.js';
import { claimRepPairing, verifyRepDeviceToken, repServerProof, getRepAppRelease } from './rep-security.js';
import { createCatalogIndex } from './catalog-index.js';
import { createCommandCenter, ensureCommandState } from './command-center.js';
import { createEnterpriseSuite, ensureEnterpriseState } from './enterprise-suite.js';
import { getPaymobConfig } from './saas-paymob.js';
import { checkIntegrationsReadiness } from './integrations-readiness.js';

export { parseCsv };

export function defaultData(lang = 'ar') {
  return {
    version: 1,
    meta: { secret: crypto.randomBytes(32).toString('hex'), createdAt: new Date().toISOString() },
    admin: null,
    settings: {
      businessName: '',
      businessType: 'general',
      businessSize: 'single_large',
      salesModes: ['piece', 'weight', 'wholesale'],
      phone: '',
      address: '',
      lang,
      currency: lang === 'ar' ? 'جنيه' : 'USD',
      timezone: '',
      taxRate: 0,
      taxIncluded: true,
      footer: lang === 'ar' ? 'شكراً لزيارتكم 🌟 الاستبدال خلال 14 يوم بالفاتورة.' : 'Thank you for shopping with us 🌟 Exchanges within 14 days with this receipt.',
      categories: lang === 'ar' ? ['عام'] : ['General'],
      units: lang === 'ar' ? ['قطعة', 'كيلو', 'علبة', 'كرتونة'] : ['piece', 'kg', 'box', 'carton'],
      nextSale: 1,
      staffPin: '',
      allowNegative: false,
      webhookUrl: '',
      whatsappNumber: '',
      storefrontTitle: '',
      storefrontDescription: '',
      storefrontEnabled: true,
      storefrontShowStock: false,
      brandLogo: '',
      brandColor: '#059669',
      hookKey: crypto.randomBytes(12).toString('hex'),
    },
    products: [],
    sales: [],
    moves: [],
    processedOrders: [],
    auditLogs: [],
    shifts: [],
    warehouses: [],
    transfers: [],
    parties: [],
    ledgerEntries: [],
    batches: [],
    syncEvents: [],
    syncDevices: [],
    syncCursor: 0,
    whatsappMessages: [],
    etaQueue: [],
    etaMeta: { lastUuid: '', lastSubmissionAt: null, mode: 'sandbox' },
    sessions: [],
  };
}

const SMALL_BODY = 64 * 1024;
const clean = (s, n = 200) => String(s ?? '').trim().slice(0, n);
export const normDigits = (s) => String(s || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));

const PROFILE_DEFAULTS = {
  pharmacy: { categories: ['أدوية', 'مستلزمات طبية', 'عناية شخصية', 'أطفال', 'مكملات'], units: ['علبة', 'شريط', 'زجاجة', 'أمبول', 'قطعة'] },
  clothing: { categories: ['رجالي', 'حريمي', 'أطفال', 'أحذية', 'إكسسوارات'], units: ['قطعة', 'طقم', 'زوج', 'دستة'] },
  electronics: { categories: ['موبايلات', 'إكسسوارات', 'أجهزة منزلية', 'قطع غيار', 'صيانة'], units: ['قطعة', 'علبة', 'طقم'] },
  hardware: { categories: ['أدوات', 'سباكة', 'كهرباء', 'دهانات', 'مواد بناء'], units: ['قطعة', 'علبة', 'متر', 'كيلو', 'شوال', 'لفة'] },
  bookshop: { categories: ['أدوات مدرسية', 'كتب', 'أدوات مكتبية', 'ألعاب', 'هدايا'], units: ['قطعة', 'دستة', 'علبة', 'رزمة'] },
  auto_parts: { categories: ['موتور', 'فرامل', 'كهرباء', 'زيوت وفلاتر', 'إكسسوارات'], units: ['قطعة', 'طقم', 'علبة', 'لتر'] },
  spice_shop: { categories: ['بهارات', 'أعشاب', 'حبوب وبقول', 'مكسرات', 'زيوت', 'عطارة متنوعة'], units: ['جرام', 'كيلو', 'نصف كيلو', 'ربع كيلو', 'عبوة', 'قطعة'] },
  mini_market: { categories: ['بقالة', 'مشروبات', 'ألبان', 'منظفات', 'سناكس', 'معلبات'], units: ['قطعة', 'عبوة', 'كرتونة', 'كيلو', 'لتر'] },
  supermarket: { categories: ['بقالة', 'خضروات وفاكهة', 'لحوم ودواجن', 'ألبان', 'مجمدات', 'منظفات', 'مشروبات', 'عناية شخصية'], units: ['قطعة', 'عبوة', 'كرتونة', 'كيلو', 'جرام', 'لتر'] },
  hypermarket: { categories: ['مواد غذائية', 'خضروات وفاكهة', 'لحوم', 'أجهزة', 'ملابس', 'منزل', 'منظفات', 'عناية شخصية'], units: ['قطعة', 'عبوة', 'كرتونة', 'كيلو', 'جرام', 'لتر', 'متر'] },
  wholesale: { categories: ['جملة مواد غذائية', 'توزيع', 'مخزون', 'عبوات'], units: ['قطعة', 'دستة', 'كرتونة', 'شوال', 'كيلو', 'طن'] },
  retail_wholesale: { categories: ['قطاعي', 'جملة', 'مواد غذائية', 'متنوع'], units: ['قطعة', 'دستة', 'كرتونة', 'كيلو', 'جرام', 'لتر'] },
  restaurant: { categories: ['وجبات', 'مقبلات', 'مشروبات', 'حلويات', 'إضافات'], units: ['طبق', 'وجبة', 'قطعة', 'كوب', 'لتر', 'جرام'] },
  cafe: { categories: ['قهوة', 'مشروبات ساخنة', 'مشروبات باردة', 'حلويات', 'مخبوزات', 'إضافات'], units: ['كوب', 'حجم صغير', 'حجم وسط', 'حجم كبير', 'قطعة', 'جرام'] },
};

export function passwordProblem(pw) {
  const s = String(pw || '');
  if (s.length < 8) return 'Password must be at least 8 characters';
  if (/^(.)\1+$/.test(s) || ['password', 'qwertyui', 'qwerty123'].includes(s.toLowerCase())) return 'Password is too easy to guess';
  return '';
}

export function createApp({ dataDir, setupToken = process.env.SETUP_TOKEN || '', env = process.env, fetchImpl = globalThis.fetch } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const allowLocalWebhook = env.ALLOW_LOCAL_WEBHOOK === '1' || env.ALLOW_LOCAL_WEBHOOK === 'true';
  const isUrl = (u) => isSafePublicUrl(u, { allowLocal: allowLocalWebhook });
  const store = createStore(dataDir, { backend: env.DUKKAN_STORAGE });
  const def = defaultData();
  const loaded = store.load();
  const data = loaded ? { ...def, ...loaded, settings: { ...def.settings, ...loaded.settings } } : def;
  ensureSyncState(data);
  ensureEtaState(data);
  ensureGrowthState(data);
  ensureFieldReps(data);
  ensureCommandState(data);
  ensureEnterpriseState(data);
  ensureLicenseMeta(data, Date.now(), env);
  if (!Array.isArray(data.users)) data.users = [];
  if (!Array.isArray(data.whatsappMessages)) data.whatsappMessages = [];
  if (!Array.isArray(data.sessions)) data.sessions = [];

  if (data.settings.staffPin) {
    if (!data.meta.staffPinHash) data.meta.staffPinHash = hashPassword(String(data.settings.staffPin));
    data.settings.staffPin = '';
  }

  const catalogIndex = createCatalogIndex(data, { normDigits });
  let timer;
  // Writes everything pending to disk before returning; `timer` is set exactly while something is unsaved.
  const flush = (options = { exact: true }) => {
    clearTimeout(timer);
    timer = undefined;
    if (options?.catalog !== false) catalogIndex.bumpVersion();
    try {
      store.save(data, options);
    } catch (error) {
      save(); // still unsaved: keep retrying in the background
      throw error;
    }
  };
  // The first change starts the countdown; later changes join it, so constant traffic cannot
  // postpone the write to disk indefinitely.
  const save = (opts) => {
    if (opts?.catalog === false) catalogIndex.bumpDataVersion();
    else catalogIndex.bumpVersion();
    timer ||= setTimeout(() => {
      try { flush({ exact: false }); } catch (e) { console.error('[store] save failed, retrying', e.message); }
    }, 200);
  };
  let catalogRespCache = null;
  flush();

  let books;
  const erpContext = { data, saveData: () => flush(), getBooks: () => books };
  const erpHandlers = [
    mountSalesPurchasesRoutes(null, erpContext),
    mountAccountingRoutes(null, erpContext),
    mountInventoryRoutes(null, erpContext),
    mountPartiesRoutes(null, erpContext),
    mountExecutiveRoutes(null, erpContext),
    mountRestaurantRoutes(null, erpContext),
  ];

  const tz = () => data.settings.timezone || systemTimeZone();
  const dayOf = (iso) => dayIn(tz(), iso);
  const today = () => dayOf(new Date().toISOString());

  const setupLimiter = new BackoffLimiter({ freeAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000, resetAfterMs: 30 * 60_000 });
  const userLoginLimiter = new BackoffLimiter({ freeAttempts: 10, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000, resetAfterMs: 24 * 60 * 60_000 });
  const pairingLimiter = new BackoffLimiter({ freeAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 30 * 60_000, resetAfterMs: 30 * 60_000 });
  const ipUserLoginLimiter = new BackoffLimiter({ freeAttempts: 10, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000, resetAfterMs: 24 * 60 * 60_000 });
  const loginInFlight = new Map();
  const hookLimiter = new RateLimiter(30, 15 * 60_000);
  const trustProxy = trustProxyMode(env);
  // Failed pairing codes from ALL addresses together, so rotating addresses cannot guess a 6-digit code.
  const pairingGlobal = new RateLimiter(30, 10 * 60_000);

  const userById = (id) => data.users.find((u) => u.id === id && u.active !== false);
  const actorInfo = (uid) => {
    if (uid === 'owner') return { name: 'owner', label: 'المالك', perms: Object.keys(PERMS) };
    if (uid === 'staff') return { name: 'staff', label: LEGACY_STAFF.label, perms: LEGACY_STAFF.perms };
    const u = userById(uid);
    return u ? { name: u.name, label: ROLES[u.role]?.label || 'موظف', perms: u.perms || [], warehouseId: u.warehouseId || '' } : null;
  };
  const isSessionUserValid = (uid, rec) => {
    if (uid === 'owner') return Boolean(data.admin);
    if (uid === 'staff') return Boolean(data.meta.staffPinHash);
    const u = userById(uid);
    if (!u) return false;
    return !rec.role || rec.role === u.role;
  };
  const currentSession = (req) => {
    const token = parseCookies(req.headers.cookie).dukkan_session;
    const hit = verifyServerSession(data.sessions, token, { isValid: isSessionUserValid });
    if (hit && Date.now() - (Number(hit.session.lastSeenAt) || 0) > 5 * 60_000) {
      hit.session.lastSeenAt = Date.now();
      save({ catalog: false });
    }
    return hit;
  };
  const whoIs = (req) => currentSession(req)?.uid || null;
  const issueSession = (uid, req = null) => createServerSession(data.sessions, uid, {
    ttlDays: uid === 'owner' ? 30 : 14,
    role: uid === 'owner' ? 'owner' : uid === 'staff' ? 'staff' : (userById(uid)?.role || 'cashier'),
    ua: req?.headers?.['user-agent'] || '',
  });
  const newSession = (req, uid) => {
    const token = issueSession(uid, req);
    flush();
    return cookie(req, 'dukkan_session', token, uid === 'owner' ? 30 * 86400 : 14 * 86400, '/', env);
  };

  const product = (id) => catalogIndex.getById(id) || data.products.find((p) => p.id === id);
  const byCode = (code) => catalogIndex.getByCode(code);
  const low = (p) => p.active !== false && p.minStock > 0 && p.stock <= p.minStock;

  function move(p, type, qty, { cost = p.cost, note = '', ref = '', by = '', warehouseId = '' } = {}) {
    p.stock = round3(p.stock + qty);
    data.moves.push({
      id: crypto.randomUUID(), productId: p.id, type,
      qty: round3(qty), cost: round2(cost), note: clean(note, 200), ref, by, at: new Date().toISOString(),
      ...(warehouseId ? { warehouseId } : {}),
    });
    if (data.moves.length > 200_000) data.moves.splice(0, 20_000);
  }

  const { totalsFor, loyalty, redeemFor, report } = createPosEngine({
    data, clean, normDigits, save, product, move, books: null, dayOf, today, tz,
  });

  const backupDirPath = () => path.join(dataDir, 'backups');
  const listBackups = () => listSnapshots(backupDirPath());

  function writeBackup(kind) {
    return writeSnapshot(backupDirPath(), data, kind);
  }

  const autoBackup = () => {
    try {
      if (data.admin) {
        const last = fs.existsSync(backupDirPath()) ? fs.readdirSync(backupDirPath()).filter((f) => f.startsWith('auto-')).sort().pop() : null;
        if (!last || Date.now() - fs.statSync(path.join(backupDirPath(), last)).mtimeMs > 864e5) writeBackup('auto');
      }
    } catch (e) {
      console.error('auto backup failed', e.message);
    }
  };
  const autoBackupBoot = setTimeout(autoBackup, 3000);
  autoBackupBoot.unref();
  const autoBackupTimer = setInterval(autoBackup, 6 * 3600e3);
  autoBackupTimer.unref();

  books = createBooks({ data, product, move, clean, normDigits, recordAudit, upsertBatch, save, dayOf, today, send, readJson });
  books.ensure();
  const backfillRes = backfillMissingSyncAccounting(data, { books });
  if (backfillRes.salesPosted || backfillRes.movesPosted || backfillRes.openingPosted) flush();
  const posEngine = createPosEngine({
    data, clean, normDigits, save, product, move, books, dayOf, today, tz, allowLocalWebhook,
  });
  const sellWithBooks = posEngine.sell;
  const crm = createCrm({ data, clean, normDigits, recordAudit, save, send, readJson, product, today });
  crm.ensure();
  const notify = createNotify({ data, save, books, fetchImpl, env });
  const orders = createOrders({ data, save, clean, recordAudit, send, readJson, product, sell: sellWithBooks, books, notify, totalsFor });
  orders.ensure();
  ensureCommerce(data);
  const commerce = createCommerceHandlers({ data, clean, normDigits, send, readJson, save, flush, move, product, recordAudit, books, trustProxy, env, fetchImpl });
  const launch = createLaunchHandlers({
    data, dataDir, env, clean, send, readJson, save, recordAudit,
    listBackups: () => (fs.existsSync(backupDirPath()) ? fs.readdirSync(backupDirPath()).filter((f) => f.endsWith('.json')) : []),
  });
  const handleEta = createEtaHandlers({ data, clean, send, readJson, save, dayOf, recordAudit, env, fetchImpl });
  const handleOperations = createOperationsHandlers({ data, clean, normDigits, save, books, notify });
  const handleReps = createRepsHandlers({ data, clean, normDigits, save, books, env, revokeUserSessions });

  const notifyTimer = setInterval(() => notify.tick().catch((e) => console.error('notify tick failed', e.message)), 5 * 60 * 1000);
  notifyTimer.unref();
  const notifyBoot = setTimeout(() => notify.tick().catch(() => {}), 20000);
  notifyBoot.unref();

  let enterpriseSuite = null;
  const commandCenter = createCommandCenter({
    data, save, flush, clean, dayOf, today, getDataVersion: catalogIndex.getVersion, books,
  });
  const handleSalesCatalog = createSalesCatalogHandlers({
    data, clean, normDigits, save, product, byCode, low, move,
    totalsFor, redeemFor, loyalty, sell: sellWithBooks, report, books, notify, dayOf, today,
    catalogIndex, getDataVersion: catalogIndex.getVersion, flush,
    onSaleRefunded: (sale) => {
      try { enterpriseSuite?.dispatchEvent('sale.refunded', { id: sale.id, no: sale.no, total: sale.total }); } catch { /* ignore */ }
    },
  });
  enterpriseSuite = createEnterpriseSuite({
    data, env, fetchImpl, save, flush, clean, dayOf, report, writeBackup,
  });
  const handleAdmin = createAdminHandlers({
    data, dataDir, store, env, clean, normDigits, isUrl, save, flush,
    newSession, currentSession, actorInfo, pruneSessions, revokeUserSessions, revokeAllSessions,
    today, notify, books, writeBackup, backupDirPath, listBackups,
  });
  const growthSuite = createGrowthSuite({
    data, dataDir, clean, normDigits, save, product,
  });

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    // Requests that change data are written to disk before their success reply leaves (see send()).
    if (method !== 'GET' && method !== 'OPTIONS') res.beforeReply = () => { if (timer) flush(); };

    if (p === '/health') return send(res, 200, { ok: true, version: VERSION, storage: store.kind });

    if (p === '/downloads/dukkan-rep.apk' && method === 'GET') {
      return sendFile(res, env.REP_APK_FILE || '', { 'content-type': 'application/vnd.android.package-archive', 'content-disposition': 'attachment; filename="dukkan-rep.apk"' });
    }

    if (p === '/api/public/desktop-release' && method === 'GET') {
      const rawUrl = String(env.DESKTOP_DOWNLOAD_URL || '').trim();
      let safeUrl = '';
      if (rawUrl) {
        try {
          const parsed = new URL(rawUrl);
          if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
            safeUrl = parsed.toString();
          }
        } catch {
          safeUrl = '';
        }
      }
      return send(res, 200, {
        configured: Boolean(safeUrl),
        url: safeUrl,
        version: VERSION,
      });
    }

    // Meta WhatsApp Cloud API webhook
    if (p === '/webhooks/whatsapp' && method === 'GET') {
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');
      if (mode === 'subscribe' && env.WHATSAPP_VERIFY_TOKEN && token === env.WHATSAPP_VERIFY_TOKEN && challenge) {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end(challenge);
      }
      return send(res, 403, { error: 'Webhook verification failed' });
    }
    if (p === '/webhooks/whatsapp' && method === 'POST') {
      if (!env.META_APP_SECRET) return send(res, 503, { error: 'WhatsApp webhook is not configured: META_APP_SECRET is missing' });
      const raw = await readBody(req, 1024 * 1024);
      if (!verifyWhatsAppSignature(raw, req.headers['x-hub-signature-256'], env.META_APP_SECRET)) return send(res, 401, { error: 'Invalid webhook signature' });
      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); } catch { return send(res, 400, { error: 'Invalid JSON' }); }
      for (const event of extractWhatsAppEvents(payload)) {
        if (event.direction === 'status') {
          const prior = data.whatsappMessages.find((m) => m.id === event.id && m.direction === 'outbound');
          if (prior) {
            prior.status = event.status;
            prior.statusAt = event.timestamp ? new Date(event.timestamp * 1000).toISOString() : new Date().toISOString();
          }
          continue;
        }
        if (!event.id || data.whatsappMessages.some((m) => m.id === event.id)) continue;
        data.whatsappMessages.push(event);
        if (event.from && isWhatsAppOptOut(event.text)) {
          data.whatsappOptOuts = Array.isArray(data.whatsappOptOuts) ? data.whatsappOptOuts : [];
          if (!data.whatsappOptOuts.includes(event.from)) data.whatsappOptOuts.push(event.from);
          event.optOut = true;
          continue;
        }
        try { orders.ingestMessage(event); } catch (e) { console.error('order ingest failed', e.message); }
      }
      if (data.whatsappMessages.length > 10000) data.whatsappMessages.splice(0, data.whatsappMessages.length - 10000);
      save({ catalog: false });
      return send(res, 200, { ok: true });
    }

    if (p === '/api/public/catalog' && (method === 'GET' || method === 'HEAD')) {
      const paymobEnabled = getPaymobConfig(env).configured;
      const showStock = Boolean(data.settings.storefrontShowStock);
      const ver = showStock ? catalogIndex.getVersion() : catalogIndex.getCatalogVersion();
      const cacheKey = `${ver}:${paymobEnabled ? 1 : 0}:${showStock ? 1 : 0}`;
      if (!catalogRespCache || catalogRespCache.key !== cacheKey) {
        const phone = String(data.settings.whatsappNumber || data.settings.phone || '').replace(/[^0-9]/g, '');
        const products = data.settings.storefrontEnabled === false
          ? []
          : data.products.filter((x) => x.active !== false && x.public !== false).map((x) => ({
            id: x.id, name: x.name, sku: x.sku, category: x.category, unit: x.unit,
            ...decorateProductPricing(x),
            stock: data.settings.storefrontShowStock ? x.stock : undefined,
            description: x.description || '', imageUrl: x.imageUrl || '',
          }));
        const deliveryZones = (data.deliveryZones || [])
          .filter((z) => z.active !== false)
          .map((z) => ({ id: z.id, name: z.name, fee: round2(z.fee), etaMinutes: Number(z.etaMinutes) || 45, freeOver: round2(z.freeOver || 0) }));
        const payload = {
          businessName: data.settings.businessName || 'متجري',
          brandLogo: data.settings.brandLogo || '',
          brandColor: /^#[0-9a-fA-F]{6}$/.test(data.settings.brandColor || '') ? data.settings.brandColor : '#059669',
          title: data.settings.storefrontTitle || 'منتجاتنا',
          description: data.settings.storefrontDescription || 'تصفح المنتجات واطلب مباشرة بضغطة واحدة',
          currency: data.settings.currency || 'جنيه',
          deliveryFee: data.settings.deliveryFee || 0,
          deliveryZones,
          paymentHint: String(data.settings.receiptTemplate?.paymentHint || ''),
          paymobEnabled,
          phone,
          products,
        };
        const raw = Buffer.from(JSON.stringify(payload), 'utf8');
        const gz = raw.length >= 1024 ? zlib.gzipSync(raw, { level: 1 }) : null;
        const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
        catalogRespCache = { key: cacheKey, etag: `W/"${hash}"`, raw, gz };
      }
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'cache-control': 'no-cache',
        'content-security-policy': API_CSP,
        etag: catalogRespCache.etag,
        vary: 'Accept-Encoding',
      };
      if (req.headers['if-none-match'] === catalogRespCache.etag) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      const useGz = Boolean(catalogRespCache.gz && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || '')));
      const buf = useGz ? catalogRespCache.gz : catalogRespCache.raw;
      if (useGz) headers['content-encoding'] = 'gzip';
      headers['content-length'] = String(buf.length);
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? undefined : buf);
      return;
    }

    if (await growthSuite.handlePublic(req, res, url, p, method) !== false) return;
    if (await commerce.handlePublic(req, res, url, p, method) !== false) return;
    if (await enterpriseSuite.handlePublic(req, res, url, p, method) !== false) return;

    if (method === 'GET') {
      const staticPages = {
        '/landing': 'landing.html', '/landing/': 'landing.html',
        '/privacy': 'privacy.html', '/privacy/': 'privacy.html',
        '/terms': 'terms.html', '/terms/': 'terms.html',
        '/refund': 'refund.html', '/refund/': 'refund.html',
        '/portal': 'portal.html', '/portal/': 'portal.html',
        '/store': 'store.html', '/store/': 'store.html',
        '/track': 'track.html', '/track/': 'track.html',
        '/receipt': 'receipt.html', '/receipt/': 'receipt.html',
        '/loyalty': 'loyalty.html', '/loyalty/': 'loyalty.html',
        '/guide': 'guide.html', '/guide/': 'guide.html',
        '/handover-kit': 'handover-kit.html', '/handover-kit/': 'handover-kit.html', '/handover-kit.html': 'handover-kit.html',
        '/inbox': 'inbox.html', '/inbox/': 'inbox.html',
        '/': 'index.html', '/index.html': 'index.html',
      };
      if (staticPages[p]) return serveStatic(res, staticPages[p]);
      if (p === '/robots.txt' || p === '/sitemap.xml') return serveStatic(res, p.slice(1));
      if (p === '/firebase-applet-config.json') return sendFile(res, path.resolve(PUBLIC_DIR, '..', 'firebase-applet-config.json'));
      if (/^\/[\w.-]+\.(js|css|svg|png|jpg|jpeg|webp|ico|json|webmanifest)$/.test(p)) return serveStatic(res, p.slice(1));
      if (/^\/fonts\/[\w.-]+\.woff2$/.test(p)) return serveStatic(res, p.slice(1), { 'cache-control': 'public, max-age=31536000, immutable' });
      if (/^\/icons\/[\w.-]+\.(png|svg)$/.test(p)) return serveStatic(res, p.slice(1));
      if (/^\/images\/[\w.-]+\.(png|jpg|jpeg|webp|svg)$/.test(p)) return serveStatic(res, p.slice(1));
    }

    // External order webhook
    if (p === '/hooks/order' && method === 'POST') {
      const hookIp = clientIp(req, trustProxy);
      if (hookLimiter.blocked(hookIp)) return send(res, 429, { error: 'Too many attempts' });
      const key = Buffer.from(String(req.headers['x-hook-key'] || url.searchParams.get('key') || ''));
      const want = Buffer.from(data.settings.hookKey);
      if (key.length !== want.length || !crypto.timingSafeEqual(key, want)) {
        hookLimiter.record(hookIp);
        return send(res, 403, { error: 'bad_key' });
      }
      const body = await readJson(req);
      if (body.event && !/order/.test(body.event)) return send(res, 200, { updated: 0, reason: 'not_an_order' });
      const o = body.request || body.order || body;
      const ref = String(o.id || o.no || o.reference || '');
      if (ref && data.processedOrders.includes(ref)) return send(res, 200, { updated: 0, reason: 'duplicate' });
      let n = 0;
      const missing = [];
      const rejected = [];
      const onlineLines = [];
      for (const it of Array.isArray(o.items) ? o.items : []) {
        const name = String(it?.name || '').trim();
        const pr = byCode(it?.sku || it?.barcode || '') || data.products.find((x) => x.active !== false && x.name === name);
        const rawQty = it?.quantity ?? it?.qty;
        const qty = rawQty === undefined || rawQty === null || rawQty === '' ? 1 : Number(rawQty);
        if (!Number.isFinite(qty) || qty <= 0 || qty > 10000) { rejected.push(name || 'item'); continue; }
        if (!pr) { missing.push(name); continue; }
        move(pr, 'online', -round3(qty), { ref: `#${ref}`, by: 'hook' });
        const unit = Number(it.price ?? it.unitPrice);
        onlineLines.push({ productId: pr.id, name: pr.name, qty: round3(qty), price: Number.isFinite(unit) && unit >= 0 ? round2(unit) : pr.price, cost: pr.cost });
        n += 1;
      }
      if (onlineLines.length) {
        const t = totalsFor(onlineLines, 0);
        const sale = { id: crypto.randomUUID(), no: data.settings.nextSale++, items: onlineLines, ...t, method: 'wallet', paid: t.total, change: 0, creditAmount: 0, partyId: null, customer: clean(o.customer?.name || '', 80), by: 'online', channel: 'online', at: new Date().toISOString(), refunded: false, refundedAt: null };
        data.sales.push(sale);
        books.postSale(sale, 'online');
      }
      if (ref) {
        data.processedOrders.push(ref);
        if (data.processedOrders.length > 5000) data.processedOrders.splice(0, 1000);
      }
      save();
      return send(res, 200, { updated: n, missing, ...(rejected.length ? { rejected } : {}) });
    }

    // Auth & setup routes
    if (p === '/api/session' && method === 'GET') {
      const who = whoIs(req);
      return send(res, 200, {
        needsSetup: !data.admin,
        authed: Boolean(who),
        role: who === 'owner' ? 'owner' : who ? 'staff' : null,
        me: who ? { name: actorInfo(who)?.name, label: actorInfo(who)?.label, perms: actorInfo(who)?.perms } : null,
        staffEnabled: Boolean(data.meta.staffPinHash) || data.users.some((u) => u.active !== false),
        setupTokenRequired: Boolean(setupToken),
        setupLocalOnly: !setupToken,
        version: VERSION,
        demo: null,
      });
    }
    if (p === '/api/setup' && method === 'POST') {
      if (data.admin) return send(res, 409, { error: 'Already set up' });
      if (!(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'Send JSON' });
      if (req.headers.origin) {
        let same = false;
        try { same = new URL(req.headers.origin).host === String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim(); } catch { /* malformed */ }
        if (!same) return send(res, 403, { error: 'Cross-origin request refused' });
      }
      const b = await readJson(req, SMALL_BODY);
      const ip = clientIp(req, trustProxy);
      if (setupToken) {
        const waitMs = setupLimiter.retryAfterMs(ip);
        if (waitMs > 0) {
          const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));
          return send(res, 429, { error: 'Too many attempts. Try again later.', retryAfterSec }, { 'retry-after': String(retryAfterSec) });
        }
        const given = Buffer.from(String(b.setupToken || ''));
        const want = Buffer.from(setupToken);
        if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
          const lockMs = setupLimiter.record(ip);
          const extra = lockMs > 0 ? { 'retry-after': String(Math.ceil(lockMs / 1000)) } : {};
          return send(res, 403, { error: 'Wrong setup token' }, extra);
        }
        setupLimiter.reset(ip);
      } else {
        if (!isDirectLocalRequest(req)) {
          return send(res, 403, { error: 'تم إيقاف الإعداد عن بُعد لحماية النظام. اضبط متغير SETUP_TOKEN على الخادم أو افتح الإعداد الأول مباشرةً من localhost.' });
        }
      }
      const weak = passwordProblem(b.password);
      if (weak) return send(res, 400, { error: weak });
      const lang = b.lang === 'en' ? 'en' : 'ar';
      const allowedTypes = ['general', 'spice_shop', 'mini_market', 'supermarket', 'hypermarket', 'wholesale', 'retail_wholesale', 'restaurant', 'cafe', 'pharmacy', 'clothing', 'electronics', 'hardware', 'bookshop', 'auto_parts'];
      const businessType = allowedTypes.includes(String(b.businessType || '')) ? String(b.businessType) : 'general';
      const businessSize = ['single_small', 'single_medium', 'single_large'].includes(String(b.businessSize || '')) ? String(b.businessSize) : 'single_large';
      const allowedModes = ['piece', 'weight', 'volume', 'wholesale', 'retail', 'dine_in', 'takeaway', 'delivery'];
      const salesModes = Array.isArray(b.salesModes) ? [...new Set(b.salesModes.filter((x) => allowedModes.includes(x)))] : ['piece', 'weight', 'wholesale'];
      const defaults = PROFILE_DEFAULTS[businessType] || { categories: defaultData(lang).settings.categories, units: defaultData(lang).settings.units };
      Object.assign(data.settings, defaultData(lang).settings, {
        hookKey: data.settings.hookKey,
        businessName: clean(b.businessName, 80),
        timezone: clean(b.timezone, 60),
        businessType, businessSize, salesModes,
        categories: defaults.categories,
        units: defaults.units,
      });
      data.admin = await hashPasswordAsync(String(b.password));
      const allowedDemos = ['supermarket', 'restaurant', 'spice_shop', 'retail_electronics'];
      if (b.demoProfile && allowedDemos.includes(String(b.demoProfile))) {
        loadDemoProfile(data, String(b.demoProfile));
        ensureCommerce(data);
        syncDemoBooks(data, books);
      }
      flush();
      return send(res, 200, { ok: true }, { 'set-cookie': newSession(req, 'owner') });
    }
    if (p === '/api/login' && method === 'POST') {
      const ip = clientIp(req, trustProxy);
      const b = await readJson(req, SMALL_BODY);
      const pw = String(b.password ?? b.pin ?? '');
      const username = clean(b.username || b.user || b.name || '', 40);
      if (!username) return send(res, 400, { error: 'Username is required' });
      const uNorm = username.toLowerCase();
      const userRateKey = `u:${uNorm}`;
      const ipUserRateKey = `iu:${ip}|${uNorm}`;
      // The owner sitting at the shop PC cannot be locked out by strangers.
      const localOwner = (uNorm === 'owner' || uNorm === 'المالك') && isDirectLocalRequest(req);
      const waitMs = Math.max(localOwner ? 0 : userLoginLimiter.retryAfterMs(userRateKey), ipUserLoginLimiter.retryAfterMs(ipUserRateKey));
      if (waitMs > 0) {
        const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));
        return send(res, 429, { error: `Too many attempts. Try again in ${retryAfterSec}s.`, retryAfterSec }, { 'retry-after': String(retryAfterSec) });
      }
      // Attempts still being checked count against the limit, so parallel requests cannot outrun the lockout.
      const isOwnerName = uNorm === 'owner' || uNorm === 'المالك';
      const limits = [[ipUserLoginLimiter, ipUserRateKey], ...(isOwnerName ? [] : [[userLoginLimiter, userRateKey]])];
      for (const [limiter, key] of limits) {
        const room = Math.max(1, limiter.freeAttempts - (limiter.state.get(key)?.failures || 0));
        if ((loginInFlight.get(key) || 0) >= room) return send(res, 429, { error: 'Another attempt is being checked. Try again.' }, { 'retry-after': '1' });
      }
      for (const [, key] of limits) loginInFlight.set(key, (loginInFlight.get(key) || 0) + 1);
      try {
      if (isOwnerName) {
        if (await verifyPasswordAsync(pw, data.admin)) {
          userLoginLimiter.reset(userRateKey);
          ipUserLoginLimiter.reset(ipUserRateKey);
          return send(res, 200, { ok: true, role: 'owner' }, { 'set-cookie': newSession(req, 'owner') });
        }
      } else {
        const matchedUser = data.users.find((u) => u.active !== false && u.name.trim().toLowerCase() === uNorm);
        if (matchedUser && /^\d{4,8}$/.test(pw) && await verifyPasswordAsync(pw, matchedUser.pin)) {
          userLoginLimiter.reset(userRateKey);
          ipUserLoginLimiter.reset(ipUserRateKey);
          return send(res, 200, { ok: true, role: 'staff', user: matchedUser.name }, { 'set-cookie': newSession(req, matchedUser.id) });
        }
        if ((uNorm === 'staff' || uNorm === 'كاشير') && data.meta.staffPinHash && await verifyPasswordAsync(pw, data.meta.staffPinHash)) {
          userLoginLimiter.reset(userRateKey);
          ipUserLoginLimiter.reset(ipUserRateKey);
          return send(res, 200, { ok: true, role: 'staff' }, { 'set-cookie': newSession(req, 'staff') });
        }
      }
      const nextWait = Math.max(userLoginLimiter.record(userRateKey), ipUserLoginLimiter.record(ipUserRateKey));
      const extra = nextWait > 0 ? { 'retry-after': String(Math.max(1, Math.ceil(nextWait / 1000))) } : {};
      return send(res, 401, { error: 'Wrong username or password' }, extra);
      } finally {
        for (const [, key] of limits) {
          const left = (loginInFlight.get(key) || 1) - 1;
          if (left > 0) loginInFlight.set(key, left); else loginInFlight.delete(key);
        }
      }
    }
    if (p === '/api/logout' && method === 'POST') {
      const revoked = revokeServerSession(data.sessions, parseCookies(req.headers.cookie).dukkan_session);
      if (revoked) flush();
      return send(res, 200, { ok: true }, { 'set-cookie': cookie(req, 'dukkan_session', '', 0, '/', env) });
    }

    // Origin check for cookie-authenticated API mutations
    if (p.startsWith('/api/') && method !== 'GET' && method !== 'HEAD' && req.headers.origin) {
      let sameOrigin = false;
      try {
        const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        sameOrigin = new URL(req.headers.origin).host === expectedHost;
      } catch { /* malformed origin */ }
      if (!sameOrigin) return send(res, 403, { error: 'Cross-origin request refused' });
    }

    if (p === '/api/sync/pair/claim' && method === 'POST') {
      if (!(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'Send JSON' });
      const b = await readJson(req, SMALL_BODY);
      const ip = clientIp(req, trustProxy);
      const waitMs = pairingGlobal.blocked('all') ? 10 * 60_000 : pairingLimiter.retryAfterMs(ip);
      if (waitMs > 0) {
        const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));
        return send(res, 429, { error: `محاولات إقران كثيرة، حاول بعد ${retryAfterSec} ثانية.` }, { 'retry-after': String(retryAfterSec) });
      }
      const claimed = claimPairingCode(data, {
        code: b.code,
        deviceId: b.deviceId,
        label: b.label,
      });
      if (!claimed.ok) {
        if (claimed.status === 401) { pairingLimiter.record(ip); pairingGlobal.record('all'); }
        return send(res, claimed.status || 400, { error: claimed.error });
      }
      pairingLimiter.reset(ip);
      recordAudit(data, {
        action: 'sync.device.pair_code_claimed',
        entity: 'syncDevice',
        entityId: claimed.device.id,
        actor: claimed.device.label || 'device',
        after: { role: claimed.device.role, warehouseId: claimed.device.warehouseId || null },
      });
      flush();
      return send(res, 200, claimed);
    }

    if (p === '/api/rep/hello' && method === 'GET') {
      const proof = repServerProof(data, url.searchParams.get('device') || '', url.searchParams.get('nonce') || '');
      return proof ? send(res, 200, { proof }) : send(res, 404, { error: 'Unknown device' });
    }
    if (p === '/api/public/rep-app-release' && method === 'GET') {
      return send(res, 200, getRepAppRelease(env));
    }
    if (p === '/api/rep/pair/claim' && method === 'POST') {
      const b = await readJson(req, SMALL_BODY);
      const ip = clientIp(req, trustProxy);
      const waitMs = pairingGlobal.blocked('all') ? 10 * 60_000 : pairingLimiter.retryAfterMs(ip);
      if (waitMs > 0) {
        const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));
        return send(res, 429, { error: `محاولات ربط كثيرة، حاول بعد ${retryAfterSec} ثانية.` }, { 'retry-after': String(retryAfterSec) });
      }
      if (!(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'Send JSON' });
      try {
        const out = await claimRepPairing(data, {
          code: b.code,
          pin: b.pin,
          deviceLabel: b.deviceLabel,
          deviceInfo: b.deviceInfo || null,
          appVersion: b.appVersion || '',
        });
        pairingLimiter.reset(ip);
        flush();
        return send(res, 200, out);
      } catch (err) {
        if (err.status === 401) { pairingLimiter.record(ip); pairingGlobal.record('all'); }
        return send(res, err.status || 400, { error: err.message });
      }
    }

    if (p.startsWith('/api/')) {
      let who = null;
      const devToken = req.headers['x-sync-device-token'];
      const repDevToken = req.headers['x-rep-device-token'];
      if (repDevToken && (p.startsWith('/api/rep/') || p === '/api/basics' || /^\/api\/sync\/(push|pull|status|queue)$/.test(p))) {
        const found = verifyRepDeviceToken(data, String(repDevToken));
        if (!found) return send(res, 401, { error: 'تم إلغاء ربط هذا الجهاز أو رمز الجهاز غير صالح.', code: 'device_revoked' });
        req.actor = found.rep.name;
        req.userId = found.rep.userId || '';
        req.perms = ['rep_sell'];
        req.isOwner = false;
        req.repDevice = found.device;
        req.repId = found.rep.id;
        req.syncDevice = found.device;
        who = 'staff';
      } else if (devToken && /^\/api\/sync\/(push|pull|status|queue)$/.test(p)) {
        const dev = verifySyncDeviceToken(data, devToken);
        if (!dev) return send(res, 401, { error: 'رمز جهاز المزامنة غير صالح أو ملغى.' });
        req.actor = dev.label || dev.id;
        req.perms = Array.isArray(dev.perms) ? dev.perms : ['sell'];
        req.isOwner = false;
        req.syncDevice = dev;
        req.warehouseScope = dev.warehouseId || '';
        who = 'staff';
      } else {
        const uid = whoIs(req);
        if (!uid) return send(res, 401, { error: 'Not signed in' });
        const info = actorInfo(uid);
        req.userId = uid;
        req.actor = info.name;
        req.perms = info.perms;
        req.isOwner = uid === 'owner';
        req.warehouseScope = uid === 'owner' ? '' : (info.warehouseId || '');
        const rv = resolvePerms(info.perms, uid === 'owner', method, p);
        if (rv.denied) return send(res, 403, { error: 'مش مسموح لك بالعملية دي. اطلب الصلاحية من المالك.' });
        who = rv.who;
      }

      // Close rep bypass loophole: rep-only accounts cannot sell, collect, or mutate stock outside /api/rep/*
      const isRepOnly = !req.isOwner && Array.isArray(req.perms) && req.perms.includes('rep_sell') && !req.perms.includes('reps') && !req.perms.includes('accounting');
      if (isRepOnly && method !== 'GET') {
        const blockedForRep = /^\/api\/(sales|quote|orders|parties\/[^/]+\/payments|books\/parties\/[^/]+\/payment|stock\/|warehouses|transfers)/.test(p);
        if (blockedForRep) {
          return send(res, 403, { error: 'حساب المندوبة مخصص للبيع والتحصيل من داخل تطبيق المندوبات فقط.', code: 'rep_channel_locked' });
        }
      }

      if (method !== 'GET' && !/^\/api\/(license|restore|backup)/.test(p) && licenseState(data, Date.now(), env).status === 'expired') {
        return send(res, 402, { error: 'انتهت فترة الترخيص. فعّل نسخة من «النظام» عشان تكمل البيع. بياناتك محفوظة ولسه تقدر تشوفها وتنزّل نسخة احتياطية.' });
      }
      if (method === 'GET' && p === '/api/barcode.svg') {
        const svg = barcodeSvg(url.searchParams.get('code') || '');
        return svg ? send(res, 200, svg, { 'content-type': 'image/svg+xml', 'cache-control': 'private, max-age=86400' }) : send(res, 400, 'Use letters and digits');
      }
      if ((p === '/api/products/import' || p === '/api/products/import/preview') && method === 'POST') return handleSalesCatalog(req, res, url, p, method, who);
      if (method !== 'GET' && !(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'Send JSON' });

      if (p === '/api/system/health-deep' && method === 'GET') {
        if (who !== 'owner') return send(res, 403, { error: 'Owner access required' });
        const etaQ = Array.isArray(data.etaQueue) ? data.etaQueue : [];
        const mem = process.memoryUsage();
        return send(res, 200, {
          version: VERSION,
          uptimeSec: Math.round(process.uptime()),
          checkedAt: new Date().toISOString(),
          memoryMb: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
          counts: {
            products: (data.products || []).length,
            sales: (data.sales || []).length,
            orders: (data.orders || []).length,
            parties: (data.parties || []).length,
            customers: (data.storeCustomers || []).length,
            whatsappOptOuts: (data.whatsappOptOuts || []).length,
          },
          etaQueue: {
            total: etaQ.length,
            queued: etaQ.filter((q) => q.status === 'queued').length,
            error: etaQ.filter((q) => q.status === 'error' || q.status === 'invalid').length,
          },
          backup: computeBackupHealth(backupDirPath()),
          integrations: checkIntegrationsReadiness(env),
        });
      }

      if (p === '/api/system/health-deep' && method === 'GET') {
        if (who !== 'owner') return send(res, 403, { error: 'Owner access required' });
        const etaQ = Array.isArray(data.etaQueue) ? data.etaQueue : [];
        const mem = process.memoryUsage();
        return send(res, 200, {
          version: VERSION,
          uptimeSec: Math.round(process.uptime()),
          checkedAt: new Date().toISOString(),
          memoryMb: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
          counts: {
            products: (data.products || []).length,
            sales: (data.sales || []).length,
            orders: (data.orders || []).length,
            parties: (data.parties || []).length,
            customers: (data.storeCustomers || []).length,
            whatsappOptOuts: (data.whatsappOptOuts || []).length,
          },
          etaQueue: {
            total: etaQ.length,
            queued: etaQ.filter((q) => q.status === 'queued').length,
            error: etaQ.filter((q) => q.status === 'error' || q.status === 'invalid').length,
          },
          backup: computeBackupHealth(backupDirPath()),
          integrations: checkIntegrationsReadiness(env),
        });
      }

      if (p.startsWith('/api/erp/')) {
        if (who !== 'owner' && !p.startsWith('/api/erp/restaurant')) return send(res, 403, { error: 'Owner access required' });
        for (const handleErp of erpHandlers) {
          if (await handleErp(req, res)) return;
        }
      }

      if (p === '/api/demo/load' && method === 'POST') {
        if (who !== 'owner') return send(res, 403, { error: 'Only the owner can do this' });
        const b = await readJson(req);
        const profile = String(b.profile || 'supermarket');
        if (!['supermarket', 'restaurant', 'spice_shop', 'retail_electronics'].includes(profile)) {
          return send(res, 400, { error: 'نوع النشاط التجريبي غير صالح' });
        }
        writeBackup('before-demo');
        const result = loadDemoProfile(data, profile);
        ensureCommerce(data);
        syncDemoBooks(data, books);
        recordAudit(data, { action: 'demo.load', entity: 'system', entityId: profile, actor: req.actor, after: { profile, products: result.products } });
        flush();
        return send(res, 200, { ok: true, ...result });
      }

      if (p === '/api/basics' && method === 'GET') {
        const s = data.settings;
        return send(res, 200, {
          loyalty: loyalty(), role: req.actor === 'owner' ? 'owner' : 'staff', perms: req.perms, me: req.actor,
          businessName: s.businessName, businessType: s.businessType || 'general', businessSize: s.businessSize || 'single_large',
          salesModes: s.salesModes || ['piece', 'weight', 'wholesale'], phone: s.phone, address: s.address,
          taxId: s.taxId || '', currency: s.currency, deliveryFee: s.deliveryFee || 0, categories: s.categories,
          units: s.units, footer: s.footer, taxRate: s.taxRate, taxIncluded: s.taxIncluded, allowNegative: s.allowNegative,
          brandLogo: s.brandLogo || '', brandColor: /^#[0-9a-fA-F]{6}$/.test(s.brandColor || '') ? s.brandColor : '#059669',
          receiptTemplate: { ...DEFAULT_RECEIPT_TEMPLATE, ...(s.receiptTemplate || {}) },
          repProfileId: getRepByActor(data, { userId: req.userId || '', actorName: req.actor || '' })?.id || null,
          lang: s.lang, geminiReady: isGeminiConfigured(env), ratings: getRatingStats(data), version: VERSION,
          saasAdminAvailable: req.actor === 'owner' && Boolean(env.SAAS_MODE === 'true' || String(env.SAAS_ADMIN_KEY || '').trim()),
        });
      }

      if (p.startsWith('/api/crm/')) return crm.handle(req, res, url, p, method, who);
      if (p === '/api/orders' || p.startsWith('/api/orders/')) return orders.handle(req, res, url, p, method, who);
      if (p.startsWith('/api/books/')) return books.handle(req, res, url, p, method, who);
      if (await handleReps(req, res, url, p, method, who) !== false) return;
      if (await commandCenter.handle(req, res, url, p, method, who) !== false) return;
      if (await enterpriseSuite.handleAuthed(req, res, url, p, method, who) !== false) return;
      if (await growthSuite.handleAuthed(req, res, url, p, method, who) !== false) return;
      if (await commerce.handleAuthed(req, res, url, p, method, who) !== false) return;
      if (await launch.handleAuthed(req, res, url, p, method, who) !== false) return;
      if (await handleEta(req, res, url, p, method, who) !== false) return;
      if (await handleAdmin(req, res, url, p, method, who) !== false) return;
      if (await handleSalesCatalog(req, res, url, p, method, who) !== false) return;

      return handleOperations(req, res, url, p, method, who);
    }

    return send(res, 404, 'Not found');
  }

  const server = http.createServer((req, res) => {
    res.setHeader('permissions-policy', 'camera=(self), microphone=(), geolocation=(self), payment=(), usb=()');
    res.setHeader('cross-origin-opener-policy', 'same-origin-allow-popups');
    if (req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted) {
      res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
    route(req, res).catch((err) => {
      const status = err.status || 500;
      if (status === 500) console.error('[http]', err);
      if (!res.headersSent) send(res, status, status === 500 ? { error: 'Internal error' } : { error: err.message, ...(err.code ? { code: err.code } : {}) });
    });
  });
  server.headersTimeout = 20_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 65_000;
  const fleet = createFleet({ data, env, save, version: VERSION, listBackups });

  return {
    server,
    data,
    notify,
    store,
    flush,
    writeBackup,
    listBackups,
    syncDemoBooks: () => syncDemoBooks(data, books),
    handleRequest: route,
    isOwnerRequest(req) { return whoIs(req) === 'owner'; },
    issueSession(uid = 'owner') {
      const token = issueSession(uid);
      flush();
      return token;
    },
    async start(port, host = process.env.HOST || '0.0.0.0') {
      await new Promise((r) => server.listen(port, host, r));
      fleet.start();
      return server.address().port;
    },
    async stop() {
      fleet.stop();
      clearInterval(notifyTimer);
      clearTimeout(notifyBoot);
      clearInterval(autoBackupTimer);
      clearTimeout(autoBackupBoot);
      flush();
      const closed = new Promise((r) => server.close(r));
      server.closeIdleConnections?.();
      await closed;
      flush();
      store.close();
    },
  };
}

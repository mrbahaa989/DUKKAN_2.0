// Field Sales Rep (Van Sales) & Custody ERP engine.
// Handles rep profiles, van/damaged warehouses, stock requests, rep-to-rep transfers,
// routes & GPS visits, multi-unit field sales with soft credit warnings, collections,
// good/damaged/expired returns, road expenses, commissions on collected cash,
// daily settlements with strict variance lock option, and double-entry postings.
import crypto from 'node:crypto';
import { CODES } from './books.js';
import { recordAudit } from './audit-shifts.js';
import { ensureWarehouses, createWarehouse, getWarehouseStock, setWarehouseStock } from './warehouses.js';
import { ensureUnitsAndBatches, resolveUnitQty } from './units-batches.js';
import { round2 as r2, round3 as r3, toMinor, fromMinor, multiplyToMinor, PIASTER_SCALE } from './money.js';
import { getEffectivePrice, ALLOWED_PAY_METHODS, normalizeSalePayments } from './growth-suite.js';
import {
  ensureRepSecurityState,
  normalizeGeo,
  haversineMeters,
  pushRiskEvent,
  getActiveRepShift,
  computeRepRiskReport,
  FAR_FROM_CUSTOMER_METERS,
} from './rep-security.js';

const clean = (v, max = 160) => String(v ?? '').trim().slice(0, max);
const normPhone = (v) => String(v ?? '').replace(/\D/g, '');
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

export const NO_SALE_REASONS = [
  'المحل مغلق',
  'لا يحتاج بضاعة حاليًا',
  'السعر مرتفع',
  'لم يتوفر كاش',
  'العميل غير متواجد',
  'سبب آخر',
];

export const EXPENSE_KINDS = [
  { key: 'fuel', label: 'وقود', accountCode: '5150' },
  { key: 'maintenance', label: 'صيانة سيارة', accountCode: '5170' },
  { key: 'tolls', label: 'رسوم طريق ومواقف', accountCode: '5150' },
  { key: 'other', label: 'مصروف طريق آخر', accountCode: '5110' },
];

export function ensureFieldReps(data) {
  if (!Array.isArray(data.repProfiles)) data.repProfiles = [];
  if (!Array.isArray(data.repStockRequests)) data.repStockRequests = [];
  if (!Array.isArray(data.repTransferRequests)) data.repTransferRequests = [];
  if (!Array.isArray(data.repVisits)) data.repVisits = [];
  if (!Array.isArray(data.repExpenses)) data.repExpenses = [];
  if (!Array.isArray(data.repReturns)) data.repReturns = [];
  if (!Array.isArray(data.repSettlements)) data.repSettlements = [];
  if (!Array.isArray(data.repAlerts)) data.repAlerts = [];
  if (!Array.isArray(data.repRoutes)) data.repRoutes = [];
  if (!data.repSettings || typeof data.repSettings !== 'object') {
    data.repSettings = {
      separateDamaged: true,
      requireOwnerApprovalForDamaged: true,
      strictVarianceLock: false,
      defaultMaxDiscountPercent: 5,
      defaultCommissionRate: 2,
      autoReceiveOnApprove: true,
      requireCreditApproval: true,
      requireBoundDevice: false,
      blockMockLocation: true,
      requireSaleGeo: false,
    };
  } else {
    if (typeof data.repSettings.requireCreditApproval !== 'boolean') data.repSettings.requireCreditApproval = true;
    if (typeof data.repSettings.requireBoundDevice !== 'boolean') data.repSettings.requireBoundDevice = false;
    if (typeof data.repSettings.blockMockLocation !== 'boolean') data.repSettings.blockMockLocation = true;
    if (typeof data.repSettings.requireSaleGeo !== 'boolean') data.repSettings.requireSaleGeo = false;
  }
  ensureRepSecurityState(data);
  if (!data.seq || typeof data.seq !== 'object') data.seq = {};
  ensureWarehouses(data, data.settings?.lang || 'ar');
  ensureUnitsAndBatches(data);
  if (!Array.isArray(data.parties)) data.parties = [];
  if (!Array.isArray(data.moves)) data.moves = [];
  if (!Array.isArray(data.sales)) data.sales = [];
  return data;
}

const nextSeq = (data, key, floor = 0) => {
  data.seq ||= {};
  data.seq[key] = Math.max(Number(data.seq[key]) || 0, floor) + 1;
  return data.seq[key];
};

function getMainWarehouse(data) {
  ensureWarehouses(data, data.settings?.lang || 'ar');
  return data.warehouses.find((w) => w.type === 'warehouse' && w.active !== false) || data.warehouses[0];
}

function getOrCreateMainDamagedWarehouse(data, actor = 'system') {
  ensureWarehouses(data, data.settings?.lang || 'ar');
  let wh = data.warehouses.find((w) => w.type === 'damaged' && w.active !== false);
  if (!wh) {
    const out = createWarehouse(data, {
      name: 'مخزن التالف والمنتهي الرئيسي',
      code: 'DMG-MAIN',
      type: 'damaged',
      actor,
    });
    wh = out.warehouse;
  }
  return wh;
}

export function pushRepAlert(data, { repId = null, repName = '', kind = 'info', severity = 'warn', message = '', refId = null, geo = null }) {
  ensureFieldReps(data);
  const alert = {
    id: crypto.randomUUID(),
    repId,
    repName: clean(repName, 80),
    kind: clean(kind, 40),
    severity: ['info', 'warn', 'bad'].includes(severity) ? severity : 'warn',
    message: clean(message, 260),
    refId,
    ...(geo ? { geo } : {}),
    read: false,
    at: new Date().toISOString(),
  };
  data.repAlerts.unshift(alert);
  if (data.repAlerts.length > 500) data.repAlerts.length = 500;
  return alert;
}

export function getRepById(data, repId) {
  ensureFieldReps(data);
  return data.repProfiles.find((r) => r.id === repId) || null;
}

export function getRepByActor(data, { userId = '', actorName = '', warehouseId = '' } = {}) {
  ensureFieldReps(data);
  if (userId) {
    const byUser = data.repProfiles.find((r) => r.active !== false && r.userId === userId);
    if (byUser) return byUser;
  }
  if (warehouseId) {
    const byWh = data.repProfiles.find((r) => r.active !== false && r.vanWarehouseId === warehouseId);
    if (byWh) return byWh;
  }
  if (actorName) {
    const norm = String(actorName).trim().toLowerCase();
    const byName = data.repProfiles.find(
      (r) => r.active !== false && (String(r.name || '').trim().toLowerCase() === norm || String(r.userName || '').trim().toLowerCase() === norm)
    );
    if (byName) return byName;
  }
  return null;
}

export function updateRepSettings(data, patch = {}, actor = 'owner') {
  ensureFieldReps(data);
  const s = data.repSettings;
  if (typeof patch.separateDamaged === 'boolean') s.separateDamaged = patch.separateDamaged;
  if (typeof patch.requireOwnerApprovalForDamaged === 'boolean') s.requireOwnerApprovalForDamaged = patch.requireOwnerApprovalForDamaged;
  if (typeof patch.strictVarianceLock === 'boolean') s.strictVarianceLock = patch.strictVarianceLock;
  if (typeof patch.autoReceiveOnApprove === 'boolean') s.autoReceiveOnApprove = patch.autoReceiveOnApprove;
  if (typeof patch.requireCreditApproval === 'boolean') s.requireCreditApproval = patch.requireCreditApproval;
  if (typeof patch.requireBoundDevice === 'boolean') s.requireBoundDevice = patch.requireBoundDevice;
  if (typeof patch.blockMockLocation === 'boolean') s.blockMockLocation = patch.blockMockLocation;
  if (typeof patch.requireSaleGeo === 'boolean') s.requireSaleGeo = patch.requireSaleGeo;
  if (patch.defaultMaxDiscountPercent !== undefined) {
    const v = Number(patch.defaultMaxDiscountPercent);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw fail(400, 'نسبة الخصم الافتراضية يجب أن تكون بين 0 و 100');
    s.defaultMaxDiscountPercent = r2(v);
  }
  if (patch.defaultCommissionRate !== undefined) {
    const v = Number(patch.defaultCommissionRate);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw fail(400, 'نسبة العمولة الافتراضية يجب أن تكون بين 0 و 100');
    s.defaultCommissionRate = r2(v);
  }
  recordAudit(data, { action: 'rep.settings.update', entity: 'repSettings', entityId: 'default', actor, after: { ...s } });
  return s;
}

export function createRepProfile(data, payload = {}, actor = 'owner') {
  ensureFieldReps(data);
  const name = clean(payload.name, 80);
  if (!name) throw fail(400, 'اسم المندوب مطلوب');
  const code = clean(payload.code || `REP-${nextSeq(data, 'rep_profile', data.repProfiles.length)}`, 24)
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
  if (!code) throw fail(400, 'كود المندوب غير صالح');
  if (data.repProfiles.some((r) => r.code === code)) throw fail(409, 'كود المندوب مستخدم بالفعل');

  const commissionRate = payload.commissionRate !== undefined && payload.commissionRate !== ''
    ? Number(payload.commissionRate)
    : Number(data.repSettings.defaultCommissionRate || 0);
  const maxDiscountPercent = payload.maxDiscountPercent !== undefined && payload.maxDiscountPercent !== ''
    ? Number(payload.maxDiscountPercent)
    : Number(data.repSettings.defaultMaxDiscountPercent || 0);
  if (!Number.isFinite(commissionRate) || commissionRate < 0 || commissionRate > 100) {
    throw fail(400, 'نسبة العمولة يجب أن تكون بين 0 و 100');
  }
  if (!Number.isFinite(maxDiscountPercent) || maxDiscountPercent < 0 || maxDiscountPercent > 100) {
    throw fail(400, 'الحد الأقصى للخصم يجب أن يكون بين 0 و 100');
  }

  const vanRes = createWarehouse(data, {
    name: `عهدة ${name}`,
    code: `VAN-${code}`,
    type: 'van',
    actor,
  });
  if (vanRes.error) throw fail(400, vanRes.error);

  const dmgRes = createWarehouse(data, {
    name: `تالف ${name}`,
    code: `DMG-${code}`,
    type: 'van_damaged',
    actor,
  });
  if (dmgRes.error) throw fail(400, dmgRes.error);

  const rep = {
    id: `rep-${crypto.randomUUID()}`,
    code,
    name,
    phone: clean(normPhone(payload.phone), 30),
    vehicle: clean(payload.vehicle, 60),
    userId: clean(payload.userId, 80) || null,
    userName: clean(payload.userName, 60) || name,
    vanWarehouseId: vanRes.warehouse.id,
    damagedWarehouseId: dmgRes.warehouse.id,
    commissionRate: r2(commissionRate),
    maxDiscountPercent: r2(maxDiscountPercent),
    separateDamaged: typeof payload.separateDamaged === 'boolean' ? payload.separateDamaged : Boolean(data.repSettings.separateDamaged),
    requireOwnerApprovalForDamaged: typeof payload.requireOwnerApprovalForDamaged === 'boolean'
      ? payload.requireOwnerApprovalForDamaged
      : Boolean(data.repSettings.requireOwnerApprovalForDamaged),
    strictVarianceLock: typeof payload.strictVarianceLock === 'boolean'
      ? payload.strictVarianceLock
      : Boolean(data.repSettings.strictVarianceLock),
    cashVarianceBalance: 0,
    commissionPayableBalance: 0,
    dailyTarget: Math.max(0, r2(payload.dailyTarget || 0)),
    active: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastSettlementAt: null,
  };
  data.repProfiles.push(rep);
  recordAudit(data, { action: 'rep.create', entity: 'rep', entityId: rep.id, actor, after: { name: rep.name, code: rep.code, vanWarehouseId: rep.vanWarehouseId } });
  return rep;
}

export function updateRepProfile(data, repId, patch = {}, actor = 'owner') {
  const rep = getRepById(data, repId);
  if (!rep) throw fail(404, 'المندوب غير موجود');
  if (patch.name !== undefined) {
    const nm = clean(patch.name, 80);
    if (!nm) throw fail(400, 'اسم المندوب مطلوب');
    rep.name = nm;
  }
  if (patch.phone !== undefined) rep.phone = clean(normPhone(patch.phone), 30);
  if (patch.vehicle !== undefined) rep.vehicle = clean(patch.vehicle, 60);
  if (patch.userId !== undefined) rep.userId = clean(patch.userId, 80) || null;
  if (patch.userName !== undefined) rep.userName = clean(patch.userName, 60) || rep.name;
  if (patch.commissionRate !== undefined) {
    const v = Number(patch.commissionRate);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw fail(400, 'نسبة العمولة يجب أن تكون بين 0 و 100');
    rep.commissionRate = r2(v);
  }
  if (patch.maxDiscountPercent !== undefined) {
    const v = Number(patch.maxDiscountPercent);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw fail(400, 'الحد الأقصى للخصم يجب أن يكون بين 0 و 100');
    rep.maxDiscountPercent = r2(v);
  }
  if (patch.dailyTarget !== undefined) rep.dailyTarget = Math.max(0, r2(patch.dailyTarget || 0));
  if (typeof patch.separateDamaged === 'boolean') rep.separateDamaged = patch.separateDamaged;
  if (typeof patch.requireOwnerApprovalForDamaged === 'boolean') rep.requireOwnerApprovalForDamaged = patch.requireOwnerApprovalForDamaged;
  if (typeof patch.strictVarianceLock === 'boolean') rep.strictVarianceLock = patch.strictVarianceLock;
  if (typeof patch.active === 'boolean') rep.active = patch.active;
  rep.updatedAt = new Date().toISOString();
  recordAudit(data, { action: 'rep.update', entity: 'rep', entityId: rep.id, actor, after: { name: rep.name, commissionRate: rep.commissionRate, maxDiscountPercent: rep.maxDiscountPercent, active: rep.active } });
  return rep;
}

export function normalizeLineWithUnit(product, rawLine = {}) {
  const qty = Number(rawLine.qty);
  if (!Number.isFinite(qty) || qty <= 0) throw fail(400, `كمية غير صالحة للصنف ${product?.name || ''}`);
  const requestedUnit = clean(rawLine.unit || rawLine.unitName || '', 40);
  const resolved = resolveUnitQty(product, requestedUnit || null, qty);
  const catalogPrice = r2(
    requestedUnit && resolved.factor !== 1
      ? resolved.unitPrice
      : getEffectivePrice(product)
  );
  return {
    productId: product.id,
    name: product.name,
    sku: product.sku || '',
    barcode: product.barcode || '',
    baseUnit: product.unit || 'قطعة',
    unit: resolved.unitName || product.unit || 'قطعة',
    unitFactor: r3(resolved.factor || 1),
    qty: r3(qty),
    qtyInBase: r3(resolved.qtyInBase),
    price: catalogPrice,
    cost: r2(product.cost || 0),
    baseCost: r2(product.cost || 0),
  };
}

function recordStockMove(data, { product, warehouseId, type, qtyDelta, note = '', ref = '', by = 'owner', repId = null, unit = '', unitFactor = 1, qtyInUnit = null }) {
  const prev = getWarehouseStock(product, warehouseId);
  const next = r3(prev + qtyDelta);
  setWarehouseStock(product, warehouseId, next);
  const mv = {
    id: crypto.randomUUID(),
    productId: product.id,
    warehouseId,
    type,
    qty: r3(qtyDelta),
    after: product.stock,
    warehouseAfter: next,
    cost: r2(product.cost || 0),
    note: clean(note, 200),
    ref: clean(ref, 60),
    by: clean(by, 60),
    at: new Date().toISOString(),
    ...(repId ? { repId } : {}),
    ...(unit ? { unit, unitFactor: r3(unitFactor), qtyInUnit: r3(qtyInUnit ?? Math.abs(qtyDelta)) } : {}),
  };
  data.moves.unshift(mv);
  if (data.moves.length > 200_000) data.moves.length = 200_000;
  return mv;
}

// ---- Rep Stock Requests (Owner approval required before transfer) ----
export function createRepStockRequest(data, { repId, items = [], note = '', clientId = null, actor = 'rep' }) {
  const rep = getRepById(data, repId);
  if (!rep || rep.active === false) throw fail(404, 'المندوب غير موجود أو موقوف');
  if (clientId) {
    const dup = data.repStockRequests.find((r) => r.clientId === clientId);
    if (dup) return { request: dup, duplicate: true };
  }
  if (!Array.isArray(items) || items.length === 0) throw fail(400, 'أضف صنفًا واحدًا على الأقل للطلب');

  const normalized = [];
  for (const raw of items) {
    const prod = (data.products || []).find((p) => p.active !== false && (p.id === raw.productId || (raw.barcode && p.barcode === clean(raw.barcode, 40))));
    if (!prod) throw fail(400, 'صنف غير موجود في الكتالوج');
    normalized.push(normalizeLineWithUnit(prod, raw));
  }

  const reqObj = {
    id: crypto.randomUUID(),
    no: nextSeq(data, 'rep_req', data.repStockRequests.length),
    repId: rep.id,
    repName: rep.name,
    toWarehouseId: rep.vanWarehouseId,
    items: normalized,
    status: 'requested',
    note: clean(note, 240),
    clientId: clientId || null,
    createdBy: clean(actor, 60),
    createdAt: new Date().toISOString(),
    reviewedBy: null,
    reviewedAt: null,
    rejectReason: '',
  };
  data.repStockRequests.unshift(reqObj);
  pushRepAlert(data, {
    repId: rep.id,
    repName: rep.name,
    kind: 'stock_request',
    severity: 'info',
    message: `طلب بضاعة جديد #${reqObj.no} من ${rep.name} (${normalized.length} صنف)`,
    refId: reqObj.id,
  });
  recordAudit(data, { action: 'rep.request.create', entity: 'repStockRequest', entityId: reqObj.id, actor, after: { no: reqObj.no, repId: rep.id, itemsCount: normalized.length } });
  return { request: reqObj };
}

export function approveRepStockRequest(data, { requestId, approvedItems = null, fromWarehouseId = null, actor = 'owner' }) {
  ensureFieldReps(data);
  const reqObj = data.repStockRequests.find((r) => r.id === requestId);
  if (!reqObj) throw fail(404, 'طلب البضاعة غير موجود');
  if (reqObj.status !== 'requested') throw fail(409, 'تمت معالجة هذا الطلب مسبقًا');
  const rep = getRepById(data, reqObj.repId);
  if (!rep) throw fail(404, 'المندوب غير موجود');

  const sourceWh = fromWarehouseId
    ? data.warehouses.find((w) => w.id === fromWarehouseId && w.active !== false)
    : getMainWarehouse(data);
  if (!sourceWh) throw fail(400, 'المخزن الرئيسي غير صالح');

  const overrideMap = new Map();
  if (Array.isArray(approvedItems)) {
    for (const ov of approvedItems) {
      if (ov && ov.productId) overrideMap.set(ov.productId, Number(ov.qty));
    }
  }

  const finalItems = [];
  for (const it of reqObj.items) {
    const prod = (data.products || []).find((p) => p.id === it.productId);
    if (!prod) continue;
    const rawQty = overrideMap.has(it.productId) ? overrideMap.get(it.productId) : it.qty;
    if (!Number.isFinite(rawQty) || rawQty <= 0) continue;
    const line = normalizeLineWithUnit(prod, { productId: prod.id, unit: it.unit, qty: rawQty });
    const avail = getWarehouseStock(prod, sourceWh.id);
    if (avail + 1e-9 < line.qtyInBase) {
      throw fail(400, `الرصيد في ${sourceWh.name} غير كافٍ للصنف ${prod.name} (المتوفر: ${avail} ${prod.unit || ''})`, { code: 'stock' });
    }
    finalItems.push(line);
  }
  if (!finalItems.length) throw fail(400, 'لا توجد كميات صالحة للموافقة عليها');

  for (const line of finalItems) {
    const prod = data.products.find((p) => p.id === line.productId);
    recordStockMove(data, {
      product: prod,
      warehouseId: sourceWh.id,
      type: 'transfer_out',
      qtyDelta: -line.qtyInBase,
      note: `صرف عهدة طلب #${reqObj.no} إلى ${rep.name}`,
      ref: `REQ-${reqObj.no}`,
      by: actor,
      repId: rep.id,
      unit: line.unit,
      unitFactor: line.unitFactor,
      qtyInUnit: line.qty,
    });
    recordStockMove(data, {
      product: prod,
      warehouseId: rep.vanWarehouseId,
      type: 'rep_load',
      qtyDelta: line.qtyInBase,
      note: `استلام عهدة طلب #${reqObj.no} من ${sourceWh.name}`,
      ref: `REQ-${reqObj.no}`,
      by: actor,
      repId: rep.id,
      unit: line.unit,
      unitFactor: line.unitFactor,
      qtyInUnit: line.qty,
    });
  }

  reqObj.items = finalItems;
  reqObj.fromWarehouseId = sourceWh.id;
  reqObj.fromWarehouseName = sourceWh.name;
  reqObj.status = 'received';
  reqObj.reviewedBy = clean(actor, 60);
  reqObj.reviewedAt = new Date().toISOString();
  recordAudit(data, { action: 'rep.request.approve', entity: 'repStockRequest', entityId: reqObj.id, actor, after: { no: reqObj.no, repId: rep.id, itemsCount: finalItems.length } });
  return { request: reqObj };
}

export function rejectRepStockRequest(data, { requestId, reason = '', actor = 'owner' }) {
  ensureFieldReps(data);
  const reqObj = data.repStockRequests.find((r) => r.id === requestId);
  if (!reqObj) throw fail(404, 'طلب البضاعة غير موجود');
  if (reqObj.status !== 'requested') throw fail(409, 'تمت معالجة هذا الطلب مسبقًا');
  reqObj.status = 'rejected';
  reqObj.rejectReason = clean(reason, 200);
  reqObj.reviewedBy = clean(actor, 60);
  reqObj.reviewedAt = new Date().toISOString();
  recordAudit(data, { action: 'rep.request.reject', entity: 'repStockRequest', entityId: reqObj.id, actor, after: { no: reqObj.no, reason: reqObj.rejectReason } });
  return { request: reqObj };
}

// ---- Rep-to-Rep Direct Transfer (Owner approval required) ----
export function createRepTransferRequest(data, { fromRepId, toRepId, items = [], note = '', clientId = null, actor = 'rep' }) {
  const fromRep = getRepById(data, fromRepId);
  const toRep = getRepById(data, toRepId);
  if (!fromRep || fromRep.active === false) throw fail(404, 'المندوب المُرسِل غير موجود أو موقوف');
  if (!toRep || toRep.active === false) throw fail(404, 'المندوب المستلِم غير موجود أو موقوف');
  if (fromRep.id === toRep.id) throw fail(400, 'لا يمكن التحويل لنفس المندوب');
  if (clientId) {
    const dup = data.repTransferRequests.find((t) => t.clientId === clientId);
    if (dup) return { transfer: dup, duplicate: true };
  }
  if (!Array.isArray(items) || items.length === 0) throw fail(400, 'أضف صنفًا واحدًا على الأقل للتحويل');

  const normalized = [];
  for (const raw of items) {
    const prod = (data.products || []).find((p) => p.active !== false && p.id === raw.productId);
    if (!prod) throw fail(400, 'صنف غير موجود');
    const line = normalizeLineWithUnit(prod, raw);
    const avail = getWarehouseStock(prod, fromRep.vanWarehouseId);
    if (avail + 1e-9 < line.qtyInBase) {
      throw fail(400, `الكمية غير متوفرة في عهدة ${fromRep.name} للصنف ${prod.name}`, { code: 'stock' });
    }
    normalized.push(line);
  }

  const tr = {
    id: crypto.randomUUID(),
    no: nextSeq(data, 'rep_tr', data.repTransferRequests.length),
    fromRepId: fromRep.id,
    fromRepName: fromRep.name,
    toRepId: toRep.id,
    toRepName: toRep.name,
    items: normalized,
    status: 'requested',
    note: clean(note, 240),
    clientId: clientId || null,
    createdBy: clean(actor, 60),
    createdAt: new Date().toISOString(),
    reviewedBy: null,
    reviewedAt: null,
    rejectReason: '',
  };
  data.repTransferRequests.unshift(tr);
  pushRepAlert(data, {
    repId: fromRep.id,
    repName: fromRep.name,
    kind: 'rep_transfer',
    severity: 'info',
    message: `طلب تحويل بضاعة #${tr.no} من ${fromRep.name} إلى ${toRep.name}`,
    refId: tr.id,
  });
  recordAudit(data, { action: 'rep.transfer.request', entity: 'repTransfer', entityId: tr.id, actor, after: { no: tr.no, from: fromRep.name, to: toRep.name } });
  return { transfer: tr };
}

export function approveRepTransferRequest(data, { transferId, actor = 'owner' }) {
  ensureFieldReps(data);
  const tr = data.repTransferRequests.find((t) => t.id === transferId);
  if (!tr) throw fail(404, 'طلب التحويل غير موجود');
  if (tr.status !== 'requested') throw fail(409, 'تمت معالجة هذا التحويل مسبقًا');
  const fromRep = getRepById(data, tr.fromRepId);
  const toRep = getRepById(data, tr.toRepId);
  if (!fromRep || !toRep) throw fail(404, 'بيانات أحد المندوبين غير موجودة');

  for (const line of tr.items) {
    const prod = (data.products || []).find((p) => p.id === line.productId);
    if (!prod) throw fail(400, `الصنف ${line.name} غير موجود`);
    const avail = getWarehouseStock(prod, fromRep.vanWarehouseId);
    if (avail + 1e-9 < line.qtyInBase) {
      throw fail(400, `الرصيد في عهدة ${fromRep.name} غير كافٍ للصنف ${prod.name}`, { code: 'stock' });
    }
  }

  for (const line of tr.items) {
    const prod = data.products.find((p) => p.id === line.productId);
    recordStockMove(data, {
      product: prod,
      warehouseId: fromRep.vanWarehouseId,
      type: 'rep_transfer_out',
      qtyDelta: -line.qtyInBase,
      note: `تحويل #${tr.no} إلى ${toRep.name}`,
      ref: `RTR-${tr.no}`,
      by: actor,
      repId: fromRep.id,
      unit: line.unit,
      unitFactor: line.unitFactor,
      qtyInUnit: line.qty,
    });
    recordStockMove(data, {
      product: prod,
      warehouseId: toRep.vanWarehouseId,
      type: 'rep_transfer_in',
      qtyDelta: line.qtyInBase,
      note: `تحويل #${tr.no} من ${fromRep.name}`,
      ref: `RTR-${tr.no}`,
      by: actor,
      repId: toRep.id,
      unit: line.unit,
      unitFactor: line.unitFactor,
      qtyInUnit: line.qty,
    });
  }

  tr.status = 'approved';
  tr.reviewedBy = clean(actor, 60);
  tr.reviewedAt = new Date().toISOString();
  recordAudit(data, { action: 'rep.transfer.approve', entity: 'repTransfer', entityId: tr.id, actor, after: { no: tr.no, from: fromRep.name, to: toRep.name } });
  return { transfer: tr };
}

export function rejectRepTransferRequest(data, { transferId, reason = '', actor = 'owner' }) {
  ensureFieldReps(data);
  const tr = data.repTransferRequests.find((t) => t.id === transferId);
  if (!tr) throw fail(404, 'طلب التحويل غير موجود');
  if (tr.status !== 'requested') throw fail(409, 'تمت معالجة هذا التحويل مسبقًا');
  tr.status = 'rejected';
  tr.rejectReason = clean(reason, 200);
  tr.reviewedBy = clean(actor, 60);
  tr.reviewedAt = new Date().toISOString();
  recordAudit(data, { action: 'rep.transfer.reject', entity: 'repTransfer', entityId: tr.id, actor, after: { no: tr.no, reason: tr.rejectReason } });
  return { transfer: tr };
}

// ---- Customer Scoping, Routes & Visits ----
export function getRepCustomerIds(data, repId) {
  ensureFieldReps(data);
  const set = new Set();
  for (const p of data.parties || []) {
    if (p && p.type === 'customer' && p.active !== false && p.assignedRepId === repId) set.add(p.id);
  }
  const route = data.repRoutes.find((r) => r.repId === repId);
  if (route && Array.isArray(route.stops)) {
    for (const s of route.stops) if (s.partyId) set.add(s.partyId);
  }
  return set;
}

export function listRepCustomers(data, repId, { includeAll = false } = {}) {
  const ids = getRepCustomerIds(data, repId);
  const route = data.repRoutes.find((r) => r.repId === repId);
  const orderMap = new Map();
  if (route && Array.isArray(route.stops)) {
    route.stops.forEach((s, idx) => orderMap.set(s.partyId, { order: Number(s.order) || (idx + 1), day: s.day || 'all' }));
  }
  return (data.parties || [])
    .filter((p) => p && p.type === 'customer' && p.active !== false && (includeAll || ids.has(p.id)))
    .map((p) => {
      const assigned = ids.has(p.id);
      const meta = orderMap.get(p.id) || { order: 999, day: 'all' };
      return {
        id: p.id,
        code: p.code || '',
        name: p.name,
        phone: p.phone || '',
        address: p.address || '',
        city: p.city || '',
        geo: p.geo || null,
        balance: r2(p.balance || 0),
        creditLimit: r2(p.creditLimit || 0),
        assigned,
        routeOrder: meta.order,
        routeDay: meta.day,
      };
    })
    .sort((a, b) => (a.assigned === b.assigned ? 0 : (a.assigned ? -1 : 1)) || a.routeOrder - b.routeOrder || a.name.localeCompare(b.name, 'ar'));
}

export function assertCustomerAssignedToRep(data, _rep, partyId) {
  const p = (data.parties || []).find((x) => x.id === partyId && x.type === 'customer' && x.active !== false);
  if (!p) throw fail(404, 'العميل غير موجود');
  return p;
}

export function setRepRoute(data, { repId, stops = [], actor = 'owner' }) {
  const rep = getRepById(data, repId);
  if (!rep) throw fail(404, 'المندوب غير موجود');
  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < (Array.isArray(stops) ? stops.length : 0); i++) {
    const s = stops[i];
    const partyId = clean(s.partyId, 80);
    if (!partyId || seen.has(partyId)) continue;
    const p = (data.parties || []).find((x) => x.id === partyId && x.type === 'customer' && x.active !== false);
    if (!p) continue;
    seen.add(partyId);
    p.assignedRepId = rep.id;
    normalized.push({
      partyId: p.id,
      name: p.name,
      order: Number.isFinite(Number(s.order)) && Number(s.order) > 0 ? Math.round(Number(s.order)) : i + 1,
      day: clean(s.day || 'all', 16),
    });
  }
  normalized.sort((a, b) => a.order - b.order);
  let route = data.repRoutes.find((r) => r.repId === rep.id);
  if (!route) {
    route = { repId: rep.id, stops: normalized, updatedAt: new Date().toISOString() };
    data.repRoutes.push(route);
  } else {
    route.stops = normalized;
    route.updatedAt = new Date().toISOString();
  }
  recordAudit(data, { action: 'rep.route.update', entity: 'repRoute', entityId: rep.id, actor, after: { stopsCount: normalized.length } });
  return route;
}

export function assignCustomerToRep(data, { repId, partyId, assigned = true, actor = 'owner' }) {
  const rep = getRepById(data, repId);
  if (!rep) throw fail(404, 'المندوب غير موجود');
  const p = (data.parties || []).find((x) => x.id === partyId && x.type === 'customer');
  if (!p) throw fail(404, 'العميل غير موجود');
  if (assigned) {
    p.assignedRepId = rep.id;
    let route = data.repRoutes.find((r) => r.repId === rep.id);
    if (!route) {
      route = { repId: rep.id, stops: [], updatedAt: new Date().toISOString() };
      data.repRoutes.push(route);
    }
    if (!route.stops.some((s) => s.partyId === p.id)) {
      route.stops.push({ partyId: p.id, name: p.name, order: route.stops.length + 1, day: 'all' });
    }
  } else {
    if (p.assignedRepId === rep.id) p.assignedRepId = null;
    const route = data.repRoutes.find((r) => r.repId === rep.id);
    if (route) route.stops = route.stops.filter((s) => s.partyId !== p.id);
  }
  recordAudit(data, { action: assigned ? 'rep.customer.assign' : 'rep.customer.unassign', entity: 'party', entityId: p.id, actor, after: { repId: rep.id, assigned } });
  return p;
}

/** @param {any} data @param {any} opts */
export function createRepCustomer(data, { repId, payload = {}, books = null, actor = 'rep', clientId = null }) {
  const rep = getRepById(data, repId);
  if (!rep || rep.active === false) throw fail(404, 'المندوب غير موجود');
  if (clientId) {
    const dupClient = (data.parties || []).find((x) => x.clientId === clientId);
    if (dupClient) return { party: dupClient, duplicate: true };
  }
  const name = clean(payload.name, 120);
  if (!name) throw fail(400, 'اسم العميل مطلوب');
  const phone = clean(normPhone(payload.phone), 40);
  const existingPhone = phone && data.parties.find((p) => p.type === 'customer' && p.phone === phone && p.active !== false);
  if (existingPhone) {
    throw fail(409, `رقم الهاتف مسجل بالفعل باسم: ${existingPhone.name}`, { code: 'duplicate', partyId: existingPhone.id });
  }
  const geo = payload.geo && Number.isFinite(Number(payload.geo.lat)) && Number.isFinite(Number(payload.geo.lng))
    ? { lat: Number(Number(payload.geo.lat).toFixed(6)), lng: Number(Number(payload.geo.lng).toFixed(6)) }
    : (Number.isFinite(Number(payload.lat)) && Number.isFinite(Number(payload.lng))
      ? { lat: Number(Number(payload.lat).toFixed(6)), lng: Number(Number(payload.lng).toFixed(6)) }
      : null);

  let party;
  if (books && typeof books.createParty === 'function') {
    party = books.createParty({
      type: 'customer',
      name,
      phone,
      address: clean(payload.address, 200),
      city: clean(payload.city, 60),
      notes: clean(payload.notes, 400),
      creditLimit: Math.max(0, r2(payload.creditLimit || 0)),
      openingBalance: 0,
      force: true,
    }, actor);
  } else {
    party = {
      id: crypto.randomUUID(),
      code: `CUS-${nextSeq(data, 'party_customer', data.parties.filter((p) => p.type === 'customer').length)}`,
      type: 'customer',
      name,
      phone,
      address: clean(payload.address, 200),
      city: clean(payload.city, 60),
      notes: clean(payload.notes, 400),
      creditLimit: Math.max(0, r2(payload.creditLimit || 0)),
      openingBalance: 0,
      balance: 0,
      active: true,
      createdAt: new Date().toISOString(),
    };
    data.parties.push(party);
  }
  party.assignedRepId = rep.id;
  party.createdByRepId = rep.id;
  if (geo) party.geo = geo;
  if (clientId) party.clientId = clientId;
  let route = data.repRoutes.find((r) => r.repId === rep.id);
  if (!route) {
    route = { repId: rep.id, stops: [], updatedAt: new Date().toISOString() };
    data.repRoutes.push(route);
  }
  route.stops.push({ partyId: party.id, name: party.name, order: route.stops.length + 1, day: 'all' });
  return { party };
}

export function recordRepVisit(data, { repId, partyId, outcome = 'no_sale', reason = '', note = '', geo = null, checkInAt = null, checkOutAt = null, saleId = null, clientId = null, actor = 'rep' }) {
  const rep = getRepById(data, repId);
  if (!rep || rep.active === false) throw fail(404, 'المندوب غير موجود');
  if (clientId) {
    const dup = data.repVisits.find((v) => v.clientId === clientId);
    if (dup) return { visit: dup, duplicate: true };
  }
  const party = assertCustomerAssignedToRep(data, rep, partyId);
  const validOutcome = ['sale', 'collection', 'return', 'no_sale'].includes(outcome) ? outcome : 'no_sale';
  const cleanReason = clean(reason, 120);
  if (validOutcome === 'no_sale' && !cleanReason) {
    throw fail(400, 'اذكر سبب عدم البيع لتسجيل الزيارة');
  }
  const safeGeo = geo && Number.isFinite(Number(geo.lat)) && Number.isFinite(Number(geo.lng))
    ? { lat: Number(Number(geo.lat).toFixed(6)), lng: Number(Number(geo.lng).toFixed(6)) }
    : null;

  const visit = {
    id: crypto.randomUUID(),
    repId: rep.id,
    repName: rep.name,
    partyId: party.id,
    partyName: party.name,
    outcome: validOutcome,
    reason: cleanReason,
    note: clean(note, 260),
    geo: safeGeo,
    saleId: saleId || null,
    checkInAt: checkInAt || new Date().toISOString(),
    checkOutAt: checkOutAt || new Date().toISOString(),
    clientId: clientId || null,
    createdAt: new Date().toISOString(),
  };
  data.repVisits.unshift(visit);
  if (data.repVisits.length > 50000) data.repVisits.length = 50000;
  recordAudit(data, { action: 'rep.visit.create', entity: 'repVisit', entityId: visit.id, actor, after: { repId: rep.id, partyId: party.id, outcome: validOutcome } });
  return { visit };
}

// ---- Field Rep Sale (Multi-unit, fixed prices, discount cap, soft credit limit warning) ----
/** @param {any} data @param {any} opts */
export function createRepSale(data, { repId, payload = {}, books = null, actor = 'rep', clientId = null, isOwner = false, bypassCreditApproval = false }) {
  const rep = getRepById(data, repId);
  if (!rep || rep.active === false) throw fail(404, 'المندوب غير موجود أو موقوف');
  const finalClientId = clientId || payload.clientId || null;
  if (finalClientId) {
    const dup = data.sales.find((s) => s.clientId === finalClientId);
    if (dup) return { sale: dup, duplicate: true, warnings: dup.creditOverrideWarning ? [dup.creditOverrideMessage] : [] };
    const dupReq = (data.repCreditRequests || []).find((c) => c.clientId === finalClientId);
    if (dupReq) return { creditRequest: dupReq, pendingApproval: dupReq.status === 'pending', duplicate: true, warnings: [] };
  }

  // Mock location detection & strict sale blocking (1 & 2 policy!)
  const saleGeo = normalizeGeo(payload.geo ? { ...payload.geo, capturedAt: payload.capturedAt || payload.geo.capturedAt } : null);
  const blockMock = data.repSettings?.blockMockLocation !== false;
  if (!isOwner && blockMock && (payload.isMock === true || payload.geo?.isMock === true || rep.mockLocationLocked)) {
    const reasonMsg = payload.isMock === true || payload.geo?.isMock === true
      ? 'تم اكتشاف موقع وهمي (Fake GPS) أثناء محاولة البيع — تم إيقاف البيع وتنبيه صاحب المحل'
      : 'البيع متوقف مؤقتًا بسبب رصد موقع وهمي سابق — أغلقه وأرسل قراءة GPS حقيقية أولًا';
    rep.mockLocationLocked = true;
    rep.mockLocationDetectedAt = new Date().toISOString();
    pushRiskEvent(data, { repId: rep.id, repName: rep.name, kind: 'mock_location', weight: 35, message: reasonMsg, geo: saleGeo });
    pushRepAlert(data, { repId: rep.id, repName: rep.name, kind: 'mock_location', severity: 'bad', message: `${rep.name}: ${reasonMsg}`, geo: saleGeo });
    throw fail(403, reasonMsg, { code: 'mock_location' });
  }
  if (!isOwner && data.repSettings?.requireSaleGeo && !saleGeo) {
    throw fail(400, 'يجب تفعيل GPS والتقاط موقع البيعة قبل إتمام الفاتورة', { code: 'geo_required' });
  }

  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  if (!rawItems.length) throw fail(400, 'أضف صنفًا واحدًا على الأقل للفاتورة');

  const items = [];
  const requestedBaseByProd = new Map();
  for (const raw of rawItems) {
    const prod = (data.products || []).find((p) => p.active !== false && (p.id === raw.productId || (raw.barcode && p.barcode === clean(raw.barcode, 40))));
    if (!prod) throw fail(400, `صنف غير موجود: ${clean(raw.name || raw.productId || '', 60)}`);
    const line = normalizeLineWithUnit(prod, raw);
    // Fixed prices from catalog (per selected unit)
    if (!isOwner && raw.price !== undefined && raw.price !== null && raw.price !== '') {
      const sentMinor = toMinor(Number(raw.price), PIASTER_SCALE);
      const catMinor = toMinor(line.price, PIASTER_SCALE);
      if (sentMinor !== catMinor) {
        throw fail(400, `الأسعار ثابتة من النظام للصنف «${prod.name}» (${line.price} للوحدة ${line.unit})`);
      }
    }
    requestedBaseByProd.set(prod.id, r3((requestedBaseByProd.get(prod.id) || 0) + line.qtyInBase));
    items.push(line);
  }

  // Enforce van stock availability
  for (const [prodId, reqBase] of requestedBaseByProd) {
    const prod = data.products.find((p) => p.id === prodId);
    const avail = getWarehouseStock(prod, rep.vanWarehouseId);
    if (reqBase > avail + 1e-9) {
      throw fail(400, `الرصيد في عهدة ${rep.name} غير كافٍ للصنف «${prod.name}» (المتاح: ${avail} ${prod.unit || ''})`, { code: 'stock' });
    }
  }

  const subtotalMinor = items.reduce((a, l) => a + multiplyToMinor(l.qty, l.price, PIASTER_SCALE), 0);
  const subtotal = fromMinor(subtotalMinor);

  const rawDiscount = Math.max(0, Number(payload.discount) || 0);
  const discountMinor = Math.min(subtotalMinor, toMinor(rawDiscount, PIASTER_SCALE));
  const discount = fromMinor(discountMinor);
  const discountPct = subtotal > 0 ? r2((discount / subtotal) * 100) : 0;
  if (!isOwner && discountPct > Number(rep.maxDiscountPercent || 0) + 0.01) {
    throw fail(400, `الخصم (${discountPct}%) يتجاوز الحد الأقصى المسموح للمندوب (${rep.maxDiscountPercent}%)`, { code: 'discount_cap' });
  }

  const rate = Math.max(0, Number(data.settings?.taxRate) || 0) / 100;
  const taxIncluded = Boolean(data.settings?.taxIncluded);
  const netAfterDiscMinor = Math.max(0, subtotalMinor - discountMinor);
  const taxMinor = rate ? (taxIncluded ? netAfterDiscMinor - Math.round(netAfterDiscMinor / (1 + rate)) : Math.round(netAfterDiscMinor * rate)) : 0;
  const tax = fromMinor(taxMinor);
  const total = fromMinor(taxIncluded ? netAfterDiscMinor : netAfterDiscMinor + taxMinor);

  // Customer check (any active customer allowed; stock strictly deducted from rep custody)
  let party = null;
  if (payload.partyId) {
    party = isOwner
      ? (data.parties || []).find((p) => p.id === payload.partyId && p.type === 'customer' && p.active !== false)
      : assertCustomerAssignedToRep(data, rep, payload.partyId);
    if (!party) throw fail(404, 'العميل غير موجود');
  }

  let method = ALLOWED_PAY_METHODS.includes(payload.method) ? payload.method : (payload.method === 'mixed' ? 'mixed' : 'cash');
  let payments = null;
  let creditAmount = 0;
  let paid = total;
  let change = 0;

  if (Array.isArray(payload.payments) && payload.payments.length > 0) {
    const split = normalizeSalePayments(payload, total, { lookupParty: (id) => (data.parties || []).find((x) => x.id === (id || payload.partyId)) });
    if (split?.error) throw fail(400, split.error);
    ({ method, payments, creditAmount, paid, change } = split);
    if (creditAmount > 0 && !party) throw fail(400, 'البيع الآجل يتطلب اختيار عميل');
  } else if (method === 'credit') {
    if (!party) throw fail(400, 'البيع الآجل يتطلب اختيار عميل');
    paid = Math.min(total, Math.max(0, r2(payload.paid ?? 0)));
    creditAmount = r2(Math.max(0, total - paid));
  } else {
    const tendered = payload.paid !== undefined && Number.isFinite(Number(payload.paid)) ? r2(payload.paid) : total;
    paid = tendered;
    change = method === 'cash' ? Math.max(0, r2(tendered - total)) : 0;
  }

  // Soft credit limit warning (NEVER blocks)
  const warnings = [];
  let creditOverrideWarning = false;
  let creditOverrideMessage = '';
  if (party && creditAmount > 0 && Number(party.creditLimit) > 0) {
    const projected = r2((Number(party.balance) || 0) + creditAmount);
    if (projected > Number(party.creditLimit) + 0.009) {
      creditOverrideWarning = true;
      creditOverrideMessage = `تنبيه ائتماني: العميل «${party.name}» تجاوز الحد (${projected} من أصل ${r2(party.creditLimit)})`;
      warnings.push(creditOverrideMessage);
    }
  }

  // Credit sale approval gate (owner must approve credit sales before posting/deducting stock!)
  const requireCreditApproval = data.repSettings?.requireCreditApproval !== false;
  if (!isOwner && !bypassCreditApproval && creditAmount > 0 && requireCreditApproval) {
    const reqObj = {
      id: `rcr-${crypto.randomUUID()}`,
      no: nextSeq(data, 'rep_credit_req', (data.repCreditRequests || []).length),
      repId: rep.id,
      repName: rep.name,
      repCode: rep.code,
      partyId: party?.id || null,
      partyName: party?.name || clean(payload.customer, 80),
      partyBalance: r2(party?.balance || 0),
      partyCreditLimit: r2(party?.creditLimit || 0),
      items: items.map((l) => ({
        productId: l.productId, name: l.name, unit: l.unit, unitFactor: l.unitFactor,
        qty: l.qty, qtyInBase: l.qtyInBase, price: l.price,
      })),
      subtotal,
      discount,
      tax,
      total,
      method,
      ...(payments ? { payments } : {}),
      paid,
      creditAmount,
      geo: saleGeo || null,
      shiftId: getActiveRepShift(data, rep.id)?.id || null,
      note: clean(payload.note, 240),
      warnings,
      creditOverrideWarning,
      creditOverrideMessage,
      status: 'pending',
      clientId: finalClientId,
      createdAt: new Date().toISOString(),
      reviewedAt: null,
      reviewedBy: null,
      rejectReason: '',
      saleId: null,
    };
    data.repCreditRequests.unshift(reqObj);
    if (data.repCreditRequests.length > 5000) data.repCreditRequests.length = 5000;
    pushRepAlert(data, {
      repId: rep.id,
      repName: rep.name,
      kind: 'credit_approval',
      severity: creditOverrideWarning ? 'bad' : 'warn',
      message: `طلب موافقة بيع آجل #${reqObj.no} من ${rep.name} للعميل «${reqObj.partyName}» بقيمة ${total} (آجل: ${creditAmount})`,
      refId: reqObj.id,
    });
    recordAudit(data, { action: 'rep.credit_request.create', entity: 'repCreditRequest', entityId: reqObj.id, actor, after: { repId: rep.id, total, creditAmount } });
    return { creditRequest: reqObj, pendingApproval: true, warnings };
  }

  // Active shift & distance check vs registered customer GPS
  const activeShift = getActiveRepShift(data, rep.id);
  let distanceFromCustomerM = null;
  if (party?.geo && saleGeo) {
    distanceFromCustomerM = haversineMeters(party.geo, saleGeo);
    if (distanceFromCustomerM !== null && distanceFromCustomerM > FAR_FROM_CUSTOMER_METERS) {
      pushRiskEvent(data, {
        repId: rep.id, repName: rep.name, kind: 'far_from_customer', weight: 10,
        message: `بيعة للعميل «${party.name}» من مسافة ${distanceFromCustomerM} متر عن موقعه المسجّل`,
        geo: saleGeo,
      });
    }
  }

  // Deduct stock from rep's van warehouse (in base unit)
  const no = Number(data.settings.nextSale) || 1;
  data.settings.nextSale = no + 1;
  for (const line of items) {
    const prod = data.products.find((p) => p.id === line.productId);
    recordStockMove(data, {
      product: prod,
      warehouseId: rep.vanWarehouseId,
      type: 'rep_sale',
      qtyDelta: -line.qtyInBase,
      note: `بيع مندوب #${no} (${line.qty} ${line.unit})`,
      ref: `#${no}`,
      by: actor,
      repId: rep.id,
      unit: line.unit,
      unitFactor: line.unitFactor,
      qtyInUnit: line.qty,
    });
  }

  // Normalize cost on items to match qtyInBase for accurate COGS in books.postSale
  const saleItems = items.map((l) => ({
    productId: l.productId,
    name: l.name,
    unit: l.unit,
    unitFactor: l.unitFactor,
    qty: l.qty,
    qtyInBase: l.qtyInBase,
    price: l.price,
    cost: r2(l.baseCost * l.unitFactor),
  }));

  const sale = {
    id: crypto.randomUUID(),
    no,
    at: payload.at || new Date().toISOString(),
    items: saleItems,
    subtotal,
    discount,
    tax,
    total,
    method,
    ...(payments ? { payments } : {}),
    paid,
    change,
    creditAmount,
    partyId: party?.id || null,
    customer: party?.name || clean(payload.customer, 80),
    warehouseId: rep.vanWarehouseId,
    repId: rep.id,
    repName: rep.name,
    repSettlementId: null,
    shiftId: payload.shiftId || activeShift?.id || null,
    geo: saleGeo || null,
    ...(distanceFromCustomerM !== null ? { distanceFromCustomerM } : {}),
    channel: 'field_rep',
    creditOverrideWarning,
    creditOverrideMessage,
    by: actor,
    clientId: finalClientId,
    receiptToken: crypto.randomBytes(12).toString('base64url'),
    refunded: false,
  };
  data.sales.unshift(sale);
  if (books) books.postSale(sale, actor);
  if (saleGeo) {
    rep.lastLocation = { ...saleGeo, isMock: false, shiftId: activeShift?.id || null, at: sale.at };
  }

  if (creditOverrideWarning) {
    pushRepAlert(data, {
      repId: rep.id,
      repName: rep.name,
      kind: 'credit_warning',
      severity: 'warn',
      message: `${creditOverrideMessage} — فاتورة #${sale.no} (${rep.name})`,
      refId: sale.id,
    });
  }

  if (payload.visitId) {
    const v = data.repVisits.find((x) => x.id === payload.visitId && x.repId === rep.id);
    if (v) { v.outcome = 'sale'; v.saleId = sale.id; v.checkOutAt = new Date().toISOString(); if (saleGeo && !v.geo) v.geo = saleGeo; }
  } else if (party) {
    data.repVisits.unshift({
      id: crypto.randomUUID(),
      repId: rep.id,
      repName: rep.name,
      partyId: party.id,
      partyName: party.name,
      outcome: 'sale',
      reason: '',
      note: `فاتورة #${sale.no}`,
      geo: saleGeo || null,
      saleId: sale.id,
      checkInAt: sale.at,
      checkOutAt: sale.at,
      createdAt: sale.at,
    });
  }

  recordAudit(data, { action: 'rep.sale.create', entity: 'sale', entityId: sale.id, actor, after: { no: sale.no, repId: rep.id, total, method, creditOverrideWarning, hasGeo: Boolean(saleGeo) } });
  return { sale, warnings };
}

/** Owner approves a pending rep credit sale request -> creates real sale & deducts van stock. */
export function approveRepCreditRequest(data, { requestId, books = null, actor = 'owner' }) {
  ensureFieldReps(data);
  const reqObj = data.repCreditRequests.find((c) => c.id === requestId);
  if (!reqObj) throw fail(404, 'طلب البيع الآجل غير موجود');
  if (reqObj.status !== 'pending') throw fail(409, 'تمت معالجة هذا الطلب مسبقًا');
  const out = createRepSale(data, {
    repId: reqObj.repId,
    payload: {
      partyId: reqObj.partyId,
      customer: reqObj.partyName,
      items: reqObj.items.map((it) => ({ productId: it.productId, unit: it.unit, qty: it.qty, price: it.price })),
      discount: reqObj.discount,
      method: reqObj.method,
      ...(reqObj.payments ? { payments: reqObj.payments } : {}),
      paid: reqObj.paid,
      geo: reqObj.geo,
      shiftId: reqObj.shiftId || null,
      at: new Date().toISOString(),
    },
    books,
    actor,
    isOwner: true,
    bypassCreditApproval: true,
  });
  reqObj.status = 'approved';
  reqObj.reviewedAt = new Date().toISOString();
  reqObj.reviewedBy = actor;
  reqObj.saleId = out.sale?.id || null;
  recordAudit(data, { action: 'rep.credit_request.approve', entity: 'repCreditRequest', entityId: reqObj.id, actor, after: { saleId: reqObj.saleId, total: reqObj.total } });
  return { creditRequest: reqObj, sale: out.sale, warnings: out.warnings || [] };
}

/** Owner rejects a pending rep credit sale request. */
export function rejectRepCreditRequest(data, { requestId, reason = '', actor = 'owner' }) {
  ensureFieldReps(data);
  const reqObj = data.repCreditRequests.find((c) => c.id === requestId);
  if (!reqObj) throw fail(404, 'طلب البيع الآجل غير موجود');
  if (reqObj.status !== 'pending') throw fail(409, 'تمت معالجة هذا الطلب مسبقًا');
  reqObj.status = 'rejected';
  reqObj.reviewedAt = new Date().toISOString();
  reqObj.reviewedBy = actor;
  reqObj.rejectReason = clean(reason || 'مرفوض من صاحب المحل', 240);
  recordAudit(data, { action: 'rep.credit_request.reject', entity: 'repCreditRequest', entityId: reqObj.id, actor, after: { reason: reqObj.rejectReason } });
  return { creditRequest: reqObj };
}

// ---- Rep Collection (counted in actual cash for commission) ----
export function recordRepCollection(data, { repId, partyId, amount, method = 'cash', note = '', ref = '', clientId = null, books = null, actor = 'rep', isOwner = false }) {
  const rep = getRepById(data, repId);
  if (!rep || rep.active === false) throw fail(404, 'المندوب غير موجود');
  if (clientId) {
    const dup = (data.ledgerEntries || []).find((e) => e.clientId === clientId);
    if (dup) return { entry: dup, duplicate: true };
  }
  const party = isOwner
    ? (data.parties || []).find((x) => x.id === partyId && x.type === 'customer')
    : assertCustomerAssignedToRep(data, rep, partyId);
  if (!party) throw fail(404, 'العميل غير موجود');
  const amt = r2(amount);
  if (!(amt > 0)) throw fail(400, 'المبلغ يجب أن يكون أكبر من صفر');
  const payMethod = method === 'cash' ? 'cash' : 'bank';

  let out;
  if (books && typeof books.partyPayment === 'function') {
    out = books.partyPayment({
      partyId: party.id,
      amount: amt,
      method: payMethod,
      ref: clean(ref || `REP-${rep.code}`, 60),
      note: clean(note || `تحصيل ميداني بواسطة ${rep.name}`, 200),
      by: actor,
    });
    out.entry.repId = rep.id;
    out.entry.repName = rep.name;
    out.entry.repSettlementId = null;
    if (clientId) out.entry.clientId = clientId;
  } else {
    throw fail(500, 'دفتر الحسابات غير متاح');
  }
  recordAudit(data, { action: 'rep.collection.create', entity: 'party', entityId: party.id, actor, after: { repId: rep.id, amount: amt, method: payMethod } });
  return out;
}

// ---- Rep Returns (Good -> van sellable custody; Damaged/Expired -> separate bucket + optional owner approval) ----
export function recordRepReturn(data, { repId, partyId = null, items = [], condition = 'good', refundMethod = 'cash', note = '', clientId = null, books = null, actor = 'rep', isOwner = false }) {
  const rep = getRepById(data, repId);
  if (!rep || rep.active === false) throw fail(404, 'المندوب غير موجود');
  if (clientId) {
    const dup = data.repReturns.find((r) => r.clientId === clientId);
    if (dup) return { repReturn: dup, duplicate: true };
  }
  let party = null;
  if (partyId) {
    party = isOwner
      ? (data.parties || []).find((x) => x.id === partyId && x.type === 'customer')
      : assertCustomerAssignedToRep(data, rep, partyId);
    if (!party) throw fail(404, 'العميل غير موجود');
  }
  if (!Array.isArray(items) || !items.length) throw fail(400, 'أضف صنفًا واحدًا على الأقل للمرتجع');
  const cond = ['good', 'damaged', 'expired'].includes(condition) ? condition : 'good';
  const rMethod = ['cash', 'credit'].includes(refundMethod) ? refundMethod : 'cash';
  if (rMethod === 'credit' && !party) throw fail(400, 'رد القيمة لرصيد العميل يتطلب اختيار عميل');

  const normalized = [];
  for (const raw of items) {
    const prod = (data.products || []).find((p) => p.id === raw.productId);
    if (!prod) throw fail(400, 'صنف غير موجود');
    normalized.push(normalizeLineWithUnit(prod, raw));
  }
  const totalMinor = normalized.reduce((a, l) => a + multiplyToMinor(l.qty, l.price, PIASTER_SCALE), 0);
  const total = fromMinor(totalMinor);
  const isDamaged = cond === 'damaged' || cond === 'expired';
  const needsApproval = !isOwner && isDamaged && Boolean(rep.requireOwnerApprovalForDamaged);

  const rec = {
    id: crypto.randomUUID(),
    no: nextSeq(data, 'rep_ret', data.repReturns.length),
    repId: rep.id,
    repName: rep.name,
    partyId: party?.id || null,
    partyName: party?.name || '',
    items: normalized,
    total,
    condition: cond,
    refundMethod: rMethod,
    status: needsApproval ? 'pending_approval' : 'approved',
    note: clean(note, 240),
    clientId: clientId || null,
    repSettlementId: null,
    createdBy: clean(actor, 60),
    createdAt: new Date().toISOString(),
    reviewedBy: needsApproval ? null : clean(actor, 60),
    reviewedAt: needsApproval ? null : new Date().toISOString(),
  };
  data.repReturns.unshift(rec);

  if (needsApproval) {
    pushRepAlert(data, {
      repId: rep.id,
      repName: rep.name,
      kind: 'damaged_return',
      severity: 'warn',
      message: `مرتجع ${cond === 'expired' ? 'منتهي الصلاحية' : 'تالف'} #${rec.no} من ${rep.name} بانتظار موافقتك (${total})`,
      refId: rec.id,
    });
  } else {
    applyApprovedRepReturn(data, rec, rep, { books, actor });
  }
  recordAudit(data, { action: 'rep.return.create', entity: 'repReturn', entityId: rec.id, actor, after: { no: rec.no, condition: cond, total, status: rec.status } });
  return { repReturn: rec };
}

function applyApprovedRepReturn(data, rec, rep, { books = null, actor = 'owner' } = {}) {
  const isDamaged = rec.condition === 'damaged' || rec.condition === 'expired';
  const targetWhId = isDamaged && rep.separateDamaged ? rep.damagedWarehouseId : rep.vanWarehouseId;
  const moveType = isDamaged && rep.separateDamaged ? 'rep_return_damaged' : 'rep_return_good';
  let totalCost = 0;

  for (const line of rec.items) {
    const prod = (data.products || []).find((p) => p.id === line.productId);
    if (!prod) continue;
    recordStockMove(data, {
      product: prod,
      warehouseId: targetWhId,
      type: moveType,
      qtyDelta: line.qtyInBase,
      note: `مرتجع عميل #${rec.no} (${rec.condition === 'expired' ? 'منتهي' : rec.condition === 'damaged' ? 'تالف' : 'سليم'})`,
      ref: `RET-${rec.no}`,
      by: actor,
      repId: rep.id,
      unit: line.unit,
      unitFactor: line.unitFactor,
      qtyInUnit: line.qty,
    });
    totalCost = r2(totalCost + fromMinor(multiplyToMinor(line.qtyInBase, line.baseCost, PIASTER_SCALE)));
  }

  if (books && rec.total > 0) {
    const creditAcc = rec.refundMethod === 'credit' && rec.partyId ? CODES.AR : CODES.CASH;
    const jLines = [
      { accountCode: CODES.RETURNS, debit: rec.total },
      { accountCode: creditAcc, credit: rec.total },
    ];
    if (totalCost > 0 && !isDamaged) {
      jLines.push({ accountCode: CODES.INV, debit: totalCost });
      jLines.push({ accountCode: CODES.COGS, credit: totalCost });
    }
    const j = books.post({
      ref: `rep-return:${rec.id}`,
      type: 'rep.return',
      memo: `مرتجع مندوب #${rec.no} (${rep.name})`,
      partyId: rec.partyId || null,
      by: actor,
      lines: jLines,
    });
    if (j && rec.refundMethod === 'credit' && rec.partyId) {
      const party = (data.parties || []).find((p) => p.id === rec.partyId);
      if (party) {
        party.balance = r2((Number(party.balance) || 0) - rec.total);
        data.ledgerEntries.unshift({
          id: crypto.randomUUID(),
          partyId: party.id,
          kind: 'return',
          amount: rec.total,
          delta: -rec.total,
          balanceAfter: party.balance,
          ref: `RET-${rec.no}`,
          note: `مرتجع بواسطة ${rep.name}`,
          by: actor,
          at: new Date().toISOString(),
          journalNo: j.no,
          repId: rep.id,
        });
      }
    }
  }
}

export function approveRepReturn(data, { returnId, books = null, actor = 'owner' }) {
  ensureFieldReps(data);
  const rec = data.repReturns.find((r) => r.id === returnId);
  if (!rec) throw fail(404, 'المرتجع غير موجود');
  if (rec.status !== 'pending_approval') throw fail(409, 'تمت معالجة هذا المرتجع مسبقًا');
  const rep = getRepById(data, rec.repId);
  if (!rep) throw fail(404, 'المندوب غير موجود');
  rec.status = 'approved';
  rec.reviewedBy = clean(actor, 60);
  rec.reviewedAt = new Date().toISOString();
  applyApprovedRepReturn(data, rec, rep, { books, actor });
  recordAudit(data, { action: 'rep.return.approve', entity: 'repReturn', entityId: rec.id, actor, after: { no: rec.no, condition: rec.condition, total: rec.total } });
  return { repReturn: rec };
}

export function rejectRepReturn(data, { returnId, reason = '', actor = 'owner' }) {
  ensureFieldReps(data);
  const rec = data.repReturns.find((r) => r.id === returnId);
  if (!rec) throw fail(404, 'المرتجع غير موجود');
  if (rec.status !== 'pending_approval') throw fail(409, 'تمت معالجة هذا المرتجع مسبقًا');
  rec.status = 'rejected';
  rec.rejectReason = clean(reason, 200);
  rec.reviewedBy = clean(actor, 60);
  rec.reviewedAt = new Date().toISOString();
  recordAudit(data, { action: 'rep.return.reject', entity: 'repReturn', entityId: rec.id, actor, after: { no: rec.no, reason: rec.rejectReason } });
  return { repReturn: rec };
}

// ---- Rep Road Expenses ----
export function recordRepExpense(data, { repId, kind = 'fuel', amount, note = '', receiptRef = '', clientId = null, actor = 'rep' }) {
  const rep = getRepById(data, repId);
  if (!rep || rep.active === false) throw fail(404, 'المندوب غير موجود');
  if (clientId) {
    const dup = data.repExpenses.find((e) => e.clientId === clientId);
    if (dup) return { expense: dup, duplicate: true };
  }
  const amt = r2(amount);
  if (!(amt > 0)) throw fail(400, 'مبلغ المصروف يجب أن يكون أكبر من صفر');
  const validKind = EXPENSE_KINDS.find((k) => k.key === kind) || EXPENSE_KINDS[3];
  const expense = {
    id: crypto.randomUUID(),
    repId: rep.id,
    repName: rep.name,
    kind: validKind.key,
    kindLabel: validKind.label,
    accountCode: validKind.accountCode,
    amount: amt,
    note: clean(note, 240),
    receiptRef: clean(receiptRef, 80),
    status: 'pending',
    repSettlementId: null,
    clientId: clientId || null,
    createdBy: clean(actor, 60),
    createdAt: new Date().toISOString(),
  };
  data.repExpenses.unshift(expense);
  recordAudit(data, { action: 'rep.expense.create', entity: 'repExpense', entityId: expense.id, actor, after: { repId: rep.id, kind: expense.kind, amount: amt } });
  return { expense };
}

// ---- Rep Inventory Breakdown & Live Metrics ----
export function getRepInventorySummary(data, repId) {
  const rep = getRepById(data, repId);
  if (!rep) throw fail(404, 'المندوب غير موجود');
  const sinceMs = rep.lastSettlementAt ? Date.parse(rep.lastSettlementAt) || 0 : 0;

  const statsMap = new Map();
  const touch = (p) => {
    if (!statsMap.has(p.id)) {
      statsMap.set(p.id, {
        productId: p.id,
        name: p.name,
        sku: p.sku || '',
        barcode: p.barcode || '',
        unit: p.unit || 'قطعة',
        price: r2(getEffectivePrice(p)),
        cost: r2(p.cost || 0),
        unitConversions: Array.isArray(p.unitConversions) ? p.unitConversions : [],
        received: 0,
        sold: 0,
        returnedGood: 0,
        returnedDamaged: 0,
        transferredIn: 0,
        transferredOut: 0,
        remainingGood: getWarehouseStock(p, rep.vanWarehouseId),
        remainingDamaged: getWarehouseStock(p, rep.damagedWarehouseId),
      });
    }
    return statsMap.get(p.id);
  };

  for (const p of data.products || []) {
    if (p.active === false) continue;
    const g = getWarehouseStock(p, rep.vanWarehouseId);
    const d = getWarehouseStock(p, rep.damagedWarehouseId);
    if (g > 0 || d > 0) touch(p);
  }

  for (const mv of data.moves || []) {
    if (mv.repId !== rep.id) continue;
    const mvMs = Date.parse(mv.at || '') || 0;
    if (sinceMs && mvMs <= sinceMs) continue;
    const p = (data.products || []).find((x) => x.id === mv.productId);
    if (!p) continue;
    const row = touch(p);
    const absQty = Math.abs(Number(mv.qty) || 0);
    if (mv.type === 'rep_load') row.received = r3(row.received + absQty);
    else if (mv.type === 'rep_sale') row.sold = r3(row.sold + absQty);
    else if (mv.type === 'rep_return_good') row.returnedGood = r3(row.returnedGood + absQty);
    else if (mv.type === 'rep_return_damaged') row.returnedDamaged = r3(row.returnedDamaged + absQty);
    else if (mv.type === 'rep_transfer_in') row.transferredIn = r3(row.transferredIn + absQty);
    else if (mv.type === 'rep_transfer_out') row.transferredOut = r3(row.transferredOut + absQty);
  }

  const items = [...statsMap.values()].sort((a, b) => (b.remainingGood + b.sold) - (a.remainingGood + a.sold));
  const totals = items.reduce((acc, it) => ({
    received: r3(acc.received + it.received),
    sold: r3(acc.sold + it.sold),
    returnedGood: r3(acc.returnedGood + it.returnedGood),
    returnedDamaged: r3(acc.returnedDamaged + it.returnedDamaged),
    remainingGood: r3(acc.remainingGood + it.remainingGood),
    remainingDamaged: r3(acc.remainingDamaged + it.remainingDamaged),
    stockValueAtCost: r2(acc.stockValueAtCost + it.remainingGood * it.cost),
    stockValueAtPrice: r2(acc.stockValueAtPrice + it.remainingGood * it.price),
  }), { received: 0, sold: 0, returnedGood: 0, returnedDamaged: 0, remainingGood: 0, remainingDamaged: 0, stockValueAtCost: 0, stockValueAtPrice: 0 });

  return { rep: { id: rep.id, code: rep.code, name: rep.name, lastSettlementAt: rep.lastSettlementAt }, items, totals };
}

export function computeRepPeriodMetrics(data, rep) {
  const openSales = (data.sales || []).filter((s) => s.repId === rep.id && !s.refunded && !s.repSettlementId);
  let salesTotal = 0;
  let cashSales = 0;
  let bankSales = 0;
  let creditSales = 0;
  let downPayments = 0;
  let creditWarnings = 0;

  for (const s of openSales) {
    salesTotal = r2(salesTotal + (Number(s.total) || 0));
    if (s.creditOverrideWarning) creditWarnings += 1;
    if (Array.isArray(s.payments) && s.payments.length > 0) {
      for (const pm of s.payments) {
        const a = Number(pm.amount) || 0;
        if (pm.method === 'cash') cashSales = r2(cashSales + a);
        else if (pm.method === 'credit') creditSales = r2(creditSales + a);
        else bankSales = r2(bankSales + a);
      }
    } else if (s.method === 'credit') {
      creditSales = r2(creditSales + (Number(s.creditAmount) || 0));
      downPayments = r2(downPayments + Math.max(0, (Number(s.total) || 0) - (Number(s.creditAmount) || 0)));
    } else if (s.method === 'cash') {
      cashSales = r2(cashSales + (Number(s.total) || 0));
    } else {
      bankSales = r2(bankSales + (Number(s.total) || 0));
    }
  }

  const openCollections = (data.ledgerEntries || []).filter(
    (e) => e.repId === rep.id && e.kind === 'payment' && !e.repSettlementId && !String(e.ref || '').startsWith('S-')
  );
  const collectionsCash = r2(openCollections.filter((e) => (e.method || 'cash') === 'cash').reduce((a, e) => a + (Number(e.amount) || 0), 0));
  const collectionsBank = r2(openCollections.filter((e) => e.method === 'bank').reduce((a, e) => a + (Number(e.amount) || 0), 0));

  const openReturns = (data.repReturns || []).filter((r) => r.repId === rep.id && r.status === 'approved' && !r.repSettlementId);
  const cashReturns = r2(openReturns.filter((r) => r.refundMethod === 'cash').reduce((a, r) => a + (Number(r.total) || 0), 0));
  const creditReturns = r2(openReturns.filter((r) => r.refundMethod === 'credit').reduce((a, r) => a + (Number(r.total) || 0), 0));
  const pendingDamagedReturns = (data.repReturns || []).filter((r) => r.repId === rep.id && r.status === 'pending_approval').length;

  const openExpenses = (data.repExpenses || []).filter((e) => e.repId === rep.id && e.status === 'pending' && !e.repSettlementId);
  const expensesTotal = r2(openExpenses.reduce((a, e) => a + (Number(e.amount) || 0), 0));

  const actualCashCollected = r2(Math.max(0, cashSales + downPayments + collectionsCash - cashReturns));
  const commissionDue = r2(actualCashCollected * ((Number(rep.commissionRate) || 0) / 100));
  const expectedCash = r2(actualCashCollected - expensesTotal);

  const todayIso = new Date().toISOString().slice(0, 10);
  const visitsToday = (data.repVisits || []).filter((v) => v.repId === rep.id && String(v.createdAt || '').slice(0, 10) === todayIso);
  const route = data.repRoutes.find((r) => r.repId === rep.id);
  const routeStopsCount = route ? route.stops.length : 0;

  return {
    invoicesCount: openSales.length,
    salesTotal,
    cashSales,
    bankSales,
    creditSales,
    downPayments,
    collectionsCash,
    collectionsBank,
    cashReturns,
    creditReturns,
    expensesTotal,
    actualCashCollected,
    commissionRate: r2(rep.commissionRate || 0),
    commissionDue,
    expectedCash,
    creditWarnings,
    pendingStockRequests: data.repStockRequests.filter((r) => r.repId === rep.id && r.status === 'requested').length,
    pendingDamagedReturns,
    visitsToday: visitsToday.length,
    routeStopsCount,
    openExpenses,
    openSalesIds: openSales.map((s) => s.id),
    openCollectionIds: openCollections.map((c) => c.id),
    openReturnIds: openReturns.map((r) => r.id),
  };
}

// ---- Daily Settlement ----
export function previewRepSettlement(data, repId) {
  const rep = getRepById(data, repId);
  if (!rep) throw fail(404, 'المندوب غير موجود');
  const metrics = computeRepPeriodMetrics(data, rep);
  const inventory = getRepInventorySummary(data, rep.id);
  return {
    rep: {
      id: rep.id,
      code: rep.code,
      name: rep.name,
      commissionRate: rep.commissionRate,
      maxDiscountPercent: rep.maxDiscountPercent,
      cashVarianceBalance: r2(rep.cashVarianceBalance || 0),
      commissionPayableBalance: r2(rep.commissionPayableBalance || 0),
      strictVarianceLock: Boolean(rep.strictVarianceLock),
      lastSettlementAt: rep.lastSettlementAt,
    },
    metrics,
    inventory: inventory.items,
    inventoryTotals: inventory.totals,
  };
}

export function closeRepSettlement(data, {
  repId,
  actualCash = 0,
  stockCounts = [],
  returnMode = 'return_all', // 'return_all' | 'carry_over'
  returnDamaged = true,
  payCommissionNow = true,
  writeOffShortage = false,
  note = '',
  approveVariance = false,
  books = null,
  actor = 'owner',
}) {
  const rep = getRepById(data, repId);
  if (!rep) throw fail(404, 'المندوب غير موجود');
  const metrics = computeRepPeriodMetrics(data, rep);
  const inventory = getRepInventorySummary(data, rep.id);
  const countedCash = r2(Math.max(0, Number(actualCash) || 0));
  const cashVariance = r2(countedCash - metrics.expectedCash); // negative = shortage, positive = overage

  const countMap = new Map();
  for (const row of Array.isArray(stockCounts) ? stockCounts : []) {
    if (row && row.productId) countMap.set(row.productId, Number(row.actualQty));
  }

  const stockVariances = [];
  for (const item of inventory.items) {
    if (!countMap.has(item.productId)) continue;
    const raw = countMap.get(item.productId);
    if (!Number.isFinite(raw) || raw < 0) continue;
    const diff = r3(raw - item.remainingGood);
    if (Math.abs(diff) > 1e-6) {
      stockVariances.push({
        productId: item.productId,
        name: item.name,
        unit: item.unit,
        bookQty: item.remainingGood,
        countedQty: r3(raw),
        variance: diff,
        valueAtCost: r2(Math.abs(diff) * item.cost),
      });
    }
  }

  const hasVariance = Math.abs(cashVariance) > 0.009 || stockVariances.length > 0;
  if (hasVariance && rep.strictVarianceLock && (!approveVariance || !clean(note, 240))) {
    throw fail(400, 'القفل الصارم مفعّل: يوجد فرق كاش أو مخزون غير مفسّر. أضف ملاحظة المراجعة وفعّل موافقة المالك للإقفال.', {
      code: 'variance_locked',
      cashVariance,
      stockVariances,
    });
  }

  const settlementId = crypto.randomUUID();
  const settlementNo = nextSeq(data, 'rep_settle', data.repSettlements.length);
  const mainWh = getMainWarehouse(data);
  const nowIso = new Date().toISOString();

  // Apply stock adjustments from variances first
  for (const sv of stockVariances) {
    const prod = (data.products || []).find((p) => p.id === sv.productId);
    if (!prod) continue;
    recordStockMove(data, {
      product: prod,
      warehouseId: rep.vanWarehouseId,
      type: 'rep_settlement_adjust',
      qtyDelta: sv.variance,
      note: `فرق جرد تسوية #${settlementNo}: ${clean(note, 100)}`,
      ref: `SET-${settlementNo}`,
      by: actor,
      repId: rep.id,
    });
  }

  // Return remaining good stock if returnMode === 'return_all'
  const returnedItems = [];
  if (returnMode === 'return_all') {
    for (const item of inventory.items) {
      const prod = (data.products || []).find((p) => p.id === item.productId);
      if (!prod) continue;
      const qtyLeft = getWarehouseStock(prod, rep.vanWarehouseId);
      if (qtyLeft > 0) {
        recordStockMove(data, {
          product: prod,
          warehouseId: rep.vanWarehouseId,
          type: 'rep_settlement_return_out',
          qtyDelta: -qtyLeft,
          note: `إرجاع متبقي تسوية #${settlementNo}`,
          ref: `SET-${settlementNo}`,
          by: actor,
          repId: rep.id,
        });
        recordStockMove(data, {
          product: prod,
          warehouseId: mainWh.id,
          type: 'rep_settlement_return_in',
          qtyDelta: qtyLeft,
          note: `استلام متبقي عهدة ${rep.name} تسوية #${settlementNo}`,
          ref: `SET-${settlementNo}`,
          by: actor,
          repId: rep.id,
        });
        returnedItems.push({ productId: prod.id, name: prod.name, unit: prod.unit, qty: qtyLeft, bucket: 'good' });
      }
    }
  }

  // Return damaged/expired stock to main damaged warehouse
  if (returnDamaged) {
    const mainDmgWh = getOrCreateMainDamagedWarehouse(data, actor);
    for (const item of inventory.items) {
      const prod = (data.products || []).find((p) => p.id === item.productId);
      if (!prod) continue;
      const dmgLeft = getWarehouseStock(prod, rep.damagedWarehouseId);
      if (dmgLeft > 0) {
        recordStockMove(data, {
          product: prod,
          warehouseId: rep.damagedWarehouseId,
          type: 'rep_damaged_return_out',
          qtyDelta: -dmgLeft,
          note: `تسليم تالف تسوية #${settlementNo}`,
          ref: `SET-${settlementNo}`,
          by: actor,
          repId: rep.id,
        });
        recordStockMove(data, {
          product: prod,
          warehouseId: mainDmgWh.id,
          type: 'rep_damaged_return_in',
          qtyDelta: dmgLeft,
          note: `استلام تالف من ${rep.name} تسوية #${settlementNo}`,
          ref: `SET-${settlementNo}`,
          by: actor,
          repId: rep.id,
        });
        returnedItems.push({ productId: prod.id, name: prod.name, unit: prod.unit, qty: dmgLeft, bucket: 'damaged' });
      }
    }
  }

  // Post double-entry accounting for road expenses, commission, and variances
  if (books) {
    for (const ex of metrics.openExpenses) {
      books.post({
        ref: `rep-exp:${ex.id}`,
        type: 'rep.expense',
        memo: `مصروف طريق (${ex.kindLabel}) — ${rep.name} ${ex.note ? '— ' + ex.note : ''}`,
        by: actor,
        at: nowIso,
        lines: [
          { accountCode: ex.accountCode || '5150', debit: ex.amount },
          { accountCode: CODES.CASH, credit: ex.amount },
        ],
      });
    }
    if (metrics.commissionDue > 0 && payCommissionNow) {
      books.post({
        ref: `rep-comm:${settlementId}`,
        type: 'rep.commission',
        memo: `عمولة تحصيل (${rep.commissionRate}%) — ${rep.name} تسوية #${settlementNo}`,
        by: actor,
        at: nowIso,
        lines: [
          { accountCode: '5130', debit: metrics.commissionDue },
          { accountCode: CODES.CASH, credit: metrics.commissionDue },
        ],
      });
    }
    if (cashVariance < -0.009) {
      const shortage = Math.abs(cashVariance);
      if (writeOffShortage) {
        books.post({
          ref: `rep-var:${settlementId}`,
          type: 'rep.variance',
          memo: `عجز كاش تسوية #${settlementNo} — ${rep.name}`,
          by: actor,
          at: nowIso,
          lines: [
            { accountCode: CODES.SHRINK, debit: shortage },
            { accountCode: CODES.CASH, credit: shortage },
          ],
        });
      }
    } else if (cashVariance > 0.009) {
      books.post({
        ref: `rep-var:${settlementId}`,
        type: 'rep.variance',
        memo: `زيادة كاش تسوية #${settlementNo} — ${rep.name}`,
        by: actor,
        at: nowIso,
        lines: [
          { accountCode: CODES.CASH, debit: cashVariance },
          { accountCode: CODES.OTHER_INC, credit: cashVariance },
        ],
      });
    }
    const shrinkLoss = r2(stockVariances.filter((v) => v.variance < 0).reduce((a, v) => a + v.valueAtCost, 0));
    if (shrinkLoss > 0) {
      books.post({
        ref: `rep-stockvar:${settlementId}`,
        type: 'rep.stock_variance',
        memo: `عجز جرد عهدة #${settlementNo} — ${rep.name}`,
        by: actor,
        at: nowIso,
        lines: [
          { accountCode: CODES.SHRINK, debit: shrinkLoss },
          { accountCode: CODES.INV, credit: shrinkLoss },
        ],
      });
    }
  }

  // Record variance and unpaid commission on rep profile balance
  if (!writeOffShortage && Math.abs(cashVariance) > 0.009) {
    rep.cashVarianceBalance = r2((Number(rep.cashVarianceBalance) || 0) + cashVariance);
  }
  if (!payCommissionNow && metrics.commissionDue > 0) {
    rep.commissionPayableBalance = r2((Number(rep.commissionPayableBalance) || 0) + metrics.commissionDue);
  }

  // Stamp open records as settled
  for (const sid of metrics.openSalesIds) {
    const s = data.sales.find((x) => x.id === sid);
    if (s) s.repSettlementId = settlementId;
  }
  for (const cid of metrics.openCollectionIds) {
    const c = data.ledgerEntries.find((x) => x.id === cid);
    if (c) c.repSettlementId = settlementId;
  }
  for (const rid of metrics.openReturnIds) {
    const r = data.repReturns.find((x) => x.id === rid);
    if (r) r.repSettlementId = settlementId;
  }
  for (const ex of metrics.openExpenses) {
    ex.status = 'settled';
    ex.repSettlementId = settlementId;
  }

  const settlement = {
    id: settlementId,
    no: settlementNo,
    repId: rep.id,
    repName: rep.name,
    repCode: rep.code,
    periodFrom: rep.lastSettlementAt || rep.createdAt,
    periodTo: nowIso,
    returnMode,
    invoicesCount: metrics.invoicesCount,
    salesTotal: metrics.salesTotal,
    cashSales: metrics.cashSales,
    bankSales: metrics.bankSales,
    creditSales: metrics.creditSales,
    collectionsCash: metrics.collectionsCash,
    collectionsBank: metrics.collectionsBank,
    cashReturns: metrics.cashReturns,
    expensesTotal: metrics.expensesTotal,
    actualCashCollected: metrics.actualCashCollected,
    commissionRate: metrics.commissionRate,
    commissionDue: metrics.commissionDue,
    commissionPaidNow: Boolean(payCommissionNow),
    expectedCash: metrics.expectedCash,
    actualCash: countedCash,
    cashVariance,
    stockVariances,
    returnedItems,
    writeOffShortage: Boolean(writeOffShortage),
    approveVariance: Boolean(approveVariance),
    note: clean(note, 300),
    closedBy: clean(actor, 60),
    closedAt: nowIso,
  };
  data.repSettlements.unshift(settlement);
  rep.lastSettlementAt = nowIso;

  if (hasVariance) {
    pushRepAlert(data, {
      repId: rep.id,
      repName: rep.name,
      kind: 'settlement_variance',
      severity: 'bad',
      message: `فرق في تسوية #${settlementNo} للمندوب ${rep.name}: كاش ${cashVariance} | فروقات أصناف: ${stockVariances.length}`,
      refId: settlement.id,
    });
  }
  recordAudit(data, { action: 'rep.settlement.close', entity: 'repSettlement', entityId: settlement.id, actor, after: { no: settlementNo, repId: rep.id, cashVariance, commissionDue: metrics.commissionDue, returnMode } });
  return { settlement };
}

export function getOwnerRepsDashboard(data) {
  ensureFieldReps(data);
  const riskReport = computeRepRiskReport(data);
  const riskMap = new Map(riskReport.map((r) => [r.repId, r]));
  const reps = data.repProfiles.map((rep) => {
    const metrics = computeRepPeriodMetrics(data, rep);
    const inv = getRepInventorySummary(data, rep.id);
    const dev = (data.syncDevices || []).find((d) => !d.revoked && (d.id === rep.boundDeviceId || d.warehouseId === rep.vanWarehouseId));
    const activeShift = getActiveRepShift(data, rep.id);
    const risk = riskMap.get(rep.id) || { score: 0, level: 'low', levelLabel: 'طبيعي', reasons: [], activeSos: false };
    const pendingCreditRequests = (data.repCreditRequests || []).filter((c) => c.repId === rep.id && c.status === 'pending').length;
    return {
      ...rep,
      metrics: {
        invoicesCount: metrics.invoicesCount,
        salesTotal: metrics.salesTotal,
        cashSales: metrics.cashSales,
        creditSales: metrics.creditSales,
        collectionsCash: metrics.collectionsCash,
        expensesTotal: metrics.expensesTotal,
        actualCashCollected: metrics.actualCashCollected,
        commissionDue: metrics.commissionDue,
        expectedCash: metrics.expectedCash,
        creditWarnings: metrics.creditWarnings,
        pendingStockRequests: metrics.pendingStockRequests,
        pendingDamagedReturns: metrics.pendingDamagedReturns,
        pendingCreditRequests,
        visitsToday: metrics.visitsToday,
        routeStopsCount: metrics.routeStopsCount,
      },
      stockTotals: inv.totals,
      activeShift: activeShift ? { id: activeShift.id, startedAt: activeShift.startedAt, startGeo: activeShift.startGeo } : null,
      lastLocation: rep.lastLocation || null,
      mockLocationLocked: Boolean(rep.mockLocationLocked),
      risk,
      boundDevice: dev && dev.id === rep.boundDeviceId ? {
        id: dev.id,
        label: dev.label,
        boundAt: rep.boundAt || dev.firstSeenAt,
        lastSeenAt: dev.lastSeenAt,
        appVersion: dev.deviceInfo?.appVersion || '',
        model: dev.deviceInfo?.model || '',
      } : null,
      lastSyncAt: dev?.lastSeenAt || null,
    };
  });

  const totals = reps.reduce((a, r) => ({
    repsCount: a.repsCount + (r.active ? 1 : 0),
    activeShiftsCount: a.activeShiftsCount + (r.activeShift ? 1 : 0),
    stockUnitsInField: r3(a.stockUnitsInField + r.stockTotals.remainingGood),
    damagedUnitsInField: r3(a.damagedUnitsInField + r.stockTotals.remainingDamaged),
    stockValueInField: r2(a.stockValueInField + r.stockTotals.stockValueAtCost),
    salesTotal: r2(a.salesTotal + r.metrics.salesTotal),
    expectedCash: r2(a.expectedCash + r.metrics.expectedCash),
    commissionDue: r2(a.commissionDue + r.metrics.commissionDue),
    pendingApprovals: a.pendingApprovals + r.metrics.pendingStockRequests + r.metrics.pendingDamagedReturns + r.metrics.pendingCreditRequests,
    highRiskCount: a.highRiskCount + (r.risk.level === 'high' || r.risk.activeSos ? 1 : 0),
  }), { repsCount: 0, activeShiftsCount: 0, stockUnitsInField: 0, damagedUnitsInField: 0, stockValueInField: 0, salesTotal: 0, expectedCash: 0, commissionDue: 0, pendingApprovals: 0, highRiskCount: 0 });

  const pendingRequests = data.repStockRequests.filter((r) => r.status === 'requested').length;
  const pendingTransfers = data.repTransferRequests.filter((t) => t.status === 'requested').length;
  const pendingReturns = data.repReturns.filter((r) => r.status === 'pending_approval').length;
  const pendingCredits = (data.repCreditRequests || []).filter((c) => c.status === 'pending').length;
  totals.pendingApprovals = pendingRequests + pendingTransfers + pendingReturns + pendingCredits;

  return {
    settings: data.repSettings,
    totals,
    reps,
    riskReport,
    alerts: data.repAlerts.filter((al) => !al.read).slice(0, 30),
    pendingCounts: {
      stockRequests: pendingRequests,
      transfers: pendingTransfers,
      damagedReturns: pendingReturns,
      creditRequests: pendingCredits,
    },
  };
}

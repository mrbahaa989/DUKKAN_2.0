/* Dukkan zero-regression AR/EN UI translator for all 26 inner operational screens & reports.
 * Preserves exact original Arabic text nodes in a WeakMap so switching back to AR is lossless.
 * Never alters user data (input values, code blocks, [data-no-i18n], product/customer names). */
(function () {
  'use strict';
  var I18N = window.DK_I18N;
  if (!I18N) return;

  var PHRASES = {
    // Headings & navigation
    'الرئيسية': 'Home',
    'لوحة المالك': 'Owner Dashboard',
    'الكاشير': 'POS Register',
    'نقطة البيع': 'Point of Sale',
    'فاتورة البيع': 'Sale Invoice',
    'الطلبات': 'Orders',
    'فواتير المبيعات': 'Sales Invoices',
    'فواتير الشراء': 'Purchase Invoices',
    'المشتريات': 'Purchases',
    'المنتجات': 'Products',
    'الأصناف': 'Items',
    'الموردون': 'Suppliers',
    'العملاء والولاء': 'Customers & Loyalty',
    'العملاء': 'Customers',
    'المخازن والتحويلات': 'Warehouses & Transfers',
    'المخازن': 'Warehouses',
    'المصروفات': 'Expenses',
    'الحسابات والمالية': 'Accounting & Finance',
    'الحزمة الضريبية والمحاسبية': 'Tax & Accounting Pack',
    'الفاتورة الإلكترونية ETA': 'ETA E-Invoice',
    'تحليل المبيعات': 'Sales Analytics',
    'تقارير الأرباح': 'Profit Reports',
    'الورديات والمراجعة': 'Shifts & Audit',
    'المساعد الذكي': 'AI Assistant',
    'التنبيهات والواتساب': 'Alerts & WhatsApp',
    'السحابة والتجربة السريعة': 'Cloud & Quick Demo',
    'تجهيز المحل': 'Store Setup',
    'الإطلاق والتراخيص': 'Launch & Licensing',
    'معالج الإعداد السريع': 'Quick Setup Wizard',
    'استوديو الملصقات': 'Label Studio',
    'مصمم الفواتير والإيصالات': 'Receipt Designer',
    'اختبار الطابعات والميزان': 'Hardware & Scale Test',
    'الإعدادات': 'Settings',
    'الموظفون والصلاحيات': 'Staff & Permissions',
    'النسخ الاحتياطي والترخيص': 'Backup & Licensing',
    'المساعدة': 'Help',
    'المناديب والعهدة': 'Field Reps & Custody',
    'واجهة المندوب': 'Rep App',
    'مناطق التوصيل والطيارين': 'Delivery Zones & Couriers',
    'العروض والكوبونات': 'Promotions & Coupons',
    'بوستر العروض وQR': 'Promo Flyer & QR',
    'حملات واتساب والتقييمات': 'WhatsApp Campaigns & Ratings',
    'عروض الأسعار': 'Quotations',
    'فرص البيع': 'Deals Pipeline',
    'صالة الطاولات': 'Floor & Tables',
    'شاشة المطبخ': 'Kitchen Display (KDS)',
    'المطعم والكافيه': 'Restaurant & Cafe',
    'منبّه الصلاحية والتصفية': 'Expiry & Clearance Alerts',
    'أوامر الشراء والمقارنة': 'Purchase Orders',
    'مركز القرار الذكي': 'Command Center',
    'إدارة المنصة': 'Platform Admin',
    'المتجر العام': 'Public Storefront',
    'تسجيل الخروج': 'Sign Out',
    'بيع سريع': 'Quick Sale',
    'المزيد': 'More',
    'كل الصفحات': 'All Pages',
    'البيع والنمو': 'Sales & Growth',
    'المخزون والمشتريات': 'Inventory & Purchasing',
    'المالية والتقارير': 'Finance & Reports',
    'الذكاء والسحابة': 'Intelligence & Cloud',
    'النظام': 'System',

    // Actions & buttons
    'إضافة': 'Add',
    'حفظ': 'Save',
    'إلغاء': 'Cancel',
    'حذف': 'Delete',
    'تعديل': 'Edit',
    'بحث': 'Search',
    'تحديث': 'Refresh',
    'طباعة': 'Print',
    'إغلاق': 'Close',
    'نسخ': 'Copy',
    'تعليق': 'Hold',
    'استيراد': 'Import',
    'تصدير': 'Export',
    'تصدير CSV': 'Export CSV',
    'استيراد منتجات CSV': 'Import Products CSV',
    'تنزيل نسخة كاملة': 'Download Full Backup',
    'أخد نسخة دلوقتي على الجهاز': 'Create Local Backup Now',
    'استرجاع من ملف': 'Restore from File',
    'فتح الوردية': 'Open Shift',
    'إغلاق الوردية': 'Close Shift',
    'تأكيد إغلاق الوردية': 'Confirm Shift Close',
    'توليد مفتاح الترخيص': 'Generate License Key',
    'تحقق من صحة التوقيع': 'Verify Signature',
    'دفع': 'Checkout',
    'تطبيق': 'Apply',
    'مسح': 'Clear',
    'تصفية': 'Filter',
    'عرض الكل': 'View All',
    'التالي': 'Next',
    'السابق': 'Previous',
    'الكل': 'All',
    'رجوع': 'Back',
    'تأكيد': 'Confirm',

    // Status & roles
    'المالك': 'Owner',
    'موظف': 'Staff',
    'مفعّل': 'Active',
    'مفعّل دائمًا': 'Active (Lifetime)',
    'تجريبي': 'Trial',
    'منتهي': 'Expired',
    'مفتوحة': 'Open',
    'مغلقة': 'Closed',
    'جاهز': 'Ready',
    'آمن/أوفلاين': 'Offline / Safe',
    'جزئي': 'Partial',
    'غير مضبوط': 'Not configured',
    'الحالة': 'Status',
    'مطابق بدون فرق': 'Balanced (0 variance)',

    // Accounting, reports & POS labels
    'مبيعات نقدية': 'Cash Sales',
    'مرتجعات نقدية': 'Cash Refunds',
    'مبيعات آجلة': 'Credit Sales',
    'إجمالي المبيعات': 'Total Sales',
    'إجمالي الربح': 'Gross Profit',
    'صافي الربح': 'Net Profit',
    'الإيرادات': 'Revenue',
    'الخصم': 'Discount',
    'الضريبة': 'Tax',
    'الإجمالي': 'Total',
    'المجموع الفرعي': 'Subtotal',
    'المتبقي': 'Balance Due',
    'المدفوع': 'Paid',
    'الباقي': 'Change',
    'رصيد افتتاحي': 'Opening Cash',
    'النقدية المتوقعة': 'Expected Cash',
    'النقدية الفعلية بعد الجرد': 'Counted Cash',
    'تكلفة البضاعة': 'COGS',
    'الهامش': 'Margin',
    'عدد الفواتير': 'Invoices',
    'ميزان المراجعة': 'Trial Balance',
    'قائمة الدخل': 'Income Statement',
    'الميزانية العمومية': 'Balance Sheet',
    'التدفقات النقدية': 'Cash Flow',
    'ديون العملاء': 'Customer Receivables',
    'مستحقات الموردين': 'Supplier Payables',
    'نقدي': 'Cash',
    'بطاقة': 'Card',
    'محفظة': 'Wallet',
    'تحويل بنكي': 'Bank Transfer',
    'آجل': 'Credit',
    'متعدد': 'Mixed',
    'التاريخ': 'Date',
    'الوقت': 'Time',
    'الكمية': 'Qty',
    'السعر': 'Price',
    'التكلفة': 'Cost',
    'الكود': 'Code',
    'الاسم': 'Name',
    'الهاتف': 'Phone',
    'العنوان': 'Address',
    'ملاحظة': 'Note',
    'ملاحظات': 'Notes',
    'الإجراءات': 'Actions',
    'إجراءات': 'Actions',
    'التكامل': 'Integration',
    'المتغيرات الناقصة': 'Missing Env Vars',
    'فحص الجاهزية الحية والمراقبة': 'Live Readiness & Monitoring',
    'تحديث الفحص': 'Refresh Check',
    'سليم': 'Healthy',
    'متأخر': 'Stale',
    'غير موجود': 'Missing',
    'الباقة': 'Plan',
    'المدة': 'Duration',
    'أساسية': 'Starter',
    'احترافية': 'Pro',
    'متكاملة': 'Complete',
    'مدى الحياة': 'Lifetime',
    'سنوي': 'Yearly',
    'شهري': 'Monthly',
    'المحافظة': 'Governorate',
    'المدينة / المنطقة': 'City / Area',
    'رقم المبنى': 'Building No.',
    'كود الفرع': 'Branch Code',
    'رقم التسجيل الضريبي': 'Tax Registration No.',
    'اسم المحل / العميل': 'Store / Customer Name',
    'كود المحل (اختياري)': 'Store Code (optional)',
    'سعر الترخيص': 'License Price',
    'رسوم الدعم السنوي الاختياري': 'Optional Annual Support Fee',
    'مفتاح الترخيص': 'License Key',
    'المحل': 'Store',
    'الدعم السنوي': 'Annual Support',
    'بدون عقد': 'No contract',
    'ابحث باسم المنتج أو الكود أو امسح الباركود': 'Search by product name, SKU, or scan barcode',
    'مفيش مبيعات في الفترة دي': 'No sales found for this period',
    'لا توجد بيانات': 'No data available',
    'تجهيز المحل خطوة بخطوة': 'Step-by-step store setup checklist',
    'فحص جاهزية التشغيل': 'Operational readiness check',
    'النسخ الاحتياطية على الجهاز': 'Local backups',
    'إعدادات الضريبة والفاتورة الإلكترونية': 'Tax & E-Invoice Settings',
    'الطباعة الحرارية': 'Thermal Printing',
    'طابعة 80 مم (عادي)': '80mm Thermal (Standard)',
    '80 مم (عادي)': '80mm (Standard)',
    '58 مم (صغير)': '58mm (Compact)',
    'سياسة الخصوصية': 'Privacy Policy',
    'شروط الاستخدام': 'Terms of Service',
    'سياسة الاسترداد': 'Refund Policy',
    'سنة': 'Year',
    'يوم': 'days',
    'فاتورة': 'invoice',
    'صنف': 'item',
    'شيل من المفضلة': 'Remove from favorites',
    'ثبّت في المفضلة': 'Pin to favorites',
  };

  var origText = new WeakMap();
  var origAttrs = new WeakMap();
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, CODE: 1, PRE: 1, TEXTAREA: 1, INPUT: 1, SVG: 1 };
  var ATTRS = ['placeholder', 'title', 'aria-label'];
  var applying = false;

  function shouldSkipEl(el) {
    if (!el || el.nodeType !== 1) return true;
    if (SKIP_TAGS[el.tagName]) return true;
    if (el.closest && el.closest('[data-no-i18n], .prod-name, .cust-name, .ltr-data')) return true;
    return false;
  }

  function translateExact(raw) {
    var trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    if (Object.prototype.hasOwnProperty.call(PHRASES, trimmed)) {
      return raw.replace(trimmed, PHRASES[trimmed]);
    }
    return null;
  }

  function applyTextNode(node, lang) {
    var parent = node.parentElement;
    if (!parent || shouldSkipEl(parent)) return;
    if (lang === 'en') {
      if (!origText.has(node)) {
        var tr = translateExact(node.nodeValue);
        if (tr !== null) {
          origText.set(node, node.nodeValue);
          node.nodeValue = tr;
        }
      }
    } else if (origText.has(node)) {
      node.nodeValue = origText.get(node);
      origText.delete(node);
    }
  }

  function applyElAttrs(el, lang) {
    if (!el || el.nodeType !== 1 || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return;
    if (lang === 'en') {
      var saved = origAttrs.get(el) || {};
      var changed = false;
      for (var i = 0; i < ATTRS.length; i++) {
        var attr = ATTRS[i];
        var val = el.getAttribute(attr);
        if (val && saved[attr] === undefined) {
          var tr = translateExact(val);
          if (tr !== null) {
            saved[attr] = val;
            el.setAttribute(attr, tr);
            changed = true;
          }
        }
      }
      if (changed) origAttrs.set(el, saved);
    } else if (origAttrs.has(el)) {
      var map = origAttrs.get(el);
      Object.keys(map).forEach(function (attr) {
        el.setAttribute(attr, map[attr]);
      });
      origAttrs.delete(el);
    }
  }

  function walk(root, lang) {
    if (!root || applying) return;
    applying = true;
    try {
      if (root.nodeType === 3) {
        applyTextNode(root, lang);
        return;
      }
      if (root.nodeType === 1) applyElAttrs(root, lang);
      var tw = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      var n;
      while ((n = tw.nextNode())) {
        if (n.nodeType === 3) applyTextNode(n, lang);
        else applyElAttrs(n, lang);
      }
    } finally {
      applying = false;
    }
  }

  var observer = new MutationObserver(function (mutations) {
    if (I18N.getLang() !== 'en' || applying) return;
    mutations.forEach(function (m) {
      if (m.type === 'characterData' && m.target) {
        applyTextNode(m.target, 'en');
      } else if (m.type === 'childList') {
        m.addedNodes.forEach(function (node) { walk(node, 'en'); });
      }
    });
  });

  function startObserver() {
    if (!document.body) return;
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    if (I18N.getLang() === 'en') walk(document.body, 'en');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserver);
  } else {
    startObserver();
  }

  window.addEventListener('dk:langchange', function (ev) {
    var lang = (ev && ev.detail && ev.detail.lang) || I18N.getLang();
    walk(document.body, lang);
  });
})();

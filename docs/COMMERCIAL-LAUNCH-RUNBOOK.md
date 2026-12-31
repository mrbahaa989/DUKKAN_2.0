# دليل الإطلاق التجاري والتشغيل — Dukkan ERP

دليل عملي سريع باللغة العربية والإنجليزية لتجهيز النظام للتشغيل التجاري الفعلي عبر جميع نماذج العمل (مستقل / SaaS / سطح مكتب وموبايل أوفلاين).

## 1. قائمة الفحص قبل التسليم للتاجر (Go-Live Checklist)
- [ ] ضبط كلمة سر المالك ورموز الموظفين وتفعيل الصلاحيات المقيّدة بالفروع.
- [ ] مراجعة بيانات المنشأة: الاسم، الشعار، الرقم الضريبي، العملة، نسبة الضريبة، وطريقة الاحتساب (شاملة/غير شاملة).
- [ ] تفعيل إقفال الفترات المحاسبية بعد مراجعة الميزان الافتتاحي.
- [ ] التحقق من عمل الصفحات القانونية وروابطها: `/privacy` · `/terms` · `/refund`.
- [ ] إجراء فاتورة بيع تجريبية + مرتجع + طباعة حرارية (80mm/58mm) + اختبار باركود الميزان.
- [ ] التحقق من لوحة حالة النظام والنسخ الاحتياطي داخل صفحة «النسخ الاحتياطي والترخيص».

## 2. متغيرات البيئة للتكاملات الخارجية (Secrets Only — Server Side)
| التكامل | المتغيرات المطلوبة | مسار التحقق / Webhook |
|---|---|---|
| Paymob (دفع المتجر + اشتراكات SaaS) | `PAYMOB_SECRET_KEY`, `PAYMOB_PUBLIC_KEY`, `PAYMOB_INTEGRATION_IDS`, `PAYMOB_HMAC_SECRET` | `/api/public/webhooks/paymob` · `/api/saas/webhooks/paymob` |
| مصلحة الضرائب المصرية (ETA) | `ETA_CLIENT_ID`, `ETA_CLIENT_SECRET`, + (`ETA_SIGNER_URL` أو `ETA_CLOUD_HSM_URL` أو مسار شهادة eSeal) | `#eta` داخل لوحة المالك |
| واتساب الأعمال (Meta Cloud API) | `META_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_GRAPH_API_VERSION` | `/webhooks/whatsapp` |
| النسخ السحابي المشفر والمراقبة | `BACKUP_RCLONE_REMOTE`, `BACKUP_ENCRYPTION_KEY`, `MONITOR_ALERT_WEBHOOK_URL` | `GET /api/system/health-deep` (للمالك فقط) |

## 3. أوامر الفحص والصيانة
- `npm test` — تشغيل كامل اختبارات الوحدة والمحاسبة والضغط والأمان.
- `npm run lint` — فحص الأنواع (`TypeScript`) وقواعد الكود (`ESLint`).
- `npm run check:integrations` — فحص جاهزية التكاملات الخارجية دون كشف أي أسرار.
- `npm run preflight:production` — فحص جاهزية بيئة الإنتاج قبل الإطلاق.
- `npm run test:e2e` — تشغيل اختبارات المتصفح التلقائية (Playwright) على المسارات الحرجة.

## 4. النسخ الاحتياطي والتعافي من الكوارث
1. يأخذ النظام نسخة محلية تلقائية يوميًا مع بصمة تحقق `SHA-256`.
2. عند ضبط `BACKUP_RCLONE_REMOTE` و`BACKUP_ENCRYPTION_KEY` (16 حرفًا فأكثر)، تُشفّر النسخ بـ `AES-256-GCM` وتُرفع خارج السيرفر.
3. يُنصح بتجربة استعادة نسخة واحدة شهريًا في مجلد اختبار معزول للتحقق من سلامة الاسترجاع.

## 5. الدعم الفني وحل المشكلات الشائعة
- **الطابعة الحرارية لا تطبع بصمت:** تأكد من اختيار الطابعة الافتراضية في إعدادات تطبيق سطح المكتب وضبط مقاس الورق (58/80 مم).
- **بوابة الدفع الإلكتروني مخفية في المتجر:** تأكد من ضبط متغيرات Paymob الأربعة وإعادة تشغيل السيرفر، ثم تحقق من `GET /api/system/health-deep`.
- **توقف البيع مع بقاء القراءة متاحة:** تحقق من حالة الترخيص أو الاشتراك وتاريخ انتهائه؛ بيانات التاجر تبقى محفوظة وقابلة للتصدير دائمًا.
- **رسائل واتساب لا تصل لعميل معين:** تحقق مما إذا كان العميل أرسل «إلغاء» أو `STOP` (مسجلة في قائمة إلغاء الاشتراك).

---

## English Quick Summary (Operator & Support)
- Verify owner/staff roles, legal pages (`/privacy`, `/terms`, `/refund`), backup health (`GET /api/system/health-deep`), and thermal/scale hardware before handoff.
- Store all API credentials exclusively in server environment variables (never in client code).
- Run `npm test`, `npm run lint`, `npm run check:integrations`, and `npm run test:e2e` before every production release.
- Note: Operational legal pages are ready templates and should be reviewed by qualified counsel before commercial publication.

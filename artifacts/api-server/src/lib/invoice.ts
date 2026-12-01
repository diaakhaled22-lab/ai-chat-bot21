import { db, adminConfigTable, emailLogsTable, chatLogsTable, usersTable, companiesTable, decryptAdminConfigValue, type Company, type User } from "@workspace/db";
import { inArray, sql, and, eq } from "drizzle-orm";
import { getEmailConfig, isSmtpConfigured, buildTransporter } from "./email";
import { getResendConfig } from "./companyNotification";
import { getExchangeRates } from "./currencyRates";
import { sendWhatsAppMessage } from "../routes/whatsapp";
import { logger } from "./logger";
import { escapeHtml } from "./security";

export interface InvoiceData {
  invoiceNumber: string;
  ticketId: number;
  issueDate: string;
  clientName: string;
  clientEmail: string;
  clientPhone: string;
  companyName: string;
  itemType: "plan" | "topup";
  itemNameAr: string;
  itemNameEn: string;
  billingCycleAr: string;
  billingCycleEn: string;
  tokenQuota: number;
  priceUsd: number;
  priceLocal: number;
  currencySymbol: string;
  retentionDays?: number | null;
  channels?: string[];
  tools?: string[];
  dataSources?: string[];
  status: "paid" | "activated" | "pending";
  isPaid?: boolean;
  endDate?: string | null;
  paymentPhone?: string | null;
  paymentInstaPay?: string | null;
  customNotes?: string | null;
  hasImageAttachment?: boolean;
}

/**
 * Fetch platform-configured payment phone number and InstaPay address (IPA)
 */
export async function getInvoicePaymentConfig(): Promise<{ paymentPhone: string; paymentInstaPay: string }> {
  try {
    const rows = await db
      .select()
      .from(adminConfigTable)
      .where(
        inArray(adminConfigTable.key, [
          "invoice_payment_phone",
          "invoice_payment_instapay",
          "payment_phone_number",
          "payment_instapay_ipa",
          "whatsapp_number",
        ])
      );
    const map = new Map(rows.map((r) => [r.key, r.value ?? ""]));
    const paymentPhone = map.get("invoice_payment_phone") || map.get("payment_phone_number") || map.get("whatsapp_number") || "";
    const paymentInstaPay = map.get("invoice_payment_instapay") || map.get("payment_instapay_ipa") || "";
    return { paymentPhone, paymentInstaPay };
  } catch {
    return { paymentPhone: "", paymentInstaPay: "" };
  }
}

/**
 * Render a high-conversion, professional HTML invoice email.
 */
export function generateInvoiceHtml(inv: InvoiceData): string {
  const retentionText =
    inv.retentionDays && inv.retentionDays > 0
      ? `${inv.retentionDays} يوم / Days`
      : "دائم (بدون حذف تلقائي) / Permanent";

  const channelsList = inv.channels && inv.channels.length > 0 ? inv.channels.join(" • ") : "الأساسية / Default";
  const toolsList = inv.tools && inv.tools.length > 0 ? inv.tools.join(" • ") : "تلقائي / Standard";

  return `
<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>فاتورة اشتراك #${inv.invoiceNumber}</title>
</head>
<body style="margin:0;padding:24px;background-color:#f8fafc;font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;color:#1e293b;">
  <div style="max-width:680px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden;box-shadow:0 10px 25px -5px rgba(0,0,0,0.06),0 8px 10px -6px rgba(0,0,0,0.04);border:1px solid #e2e8f0;">
    
    <!-- Header Banner -->
    <div style="background:linear-gradient(135deg, #0f172a 0%, #1e3a8a 100%);padding:36px 32px;color:#ffffff;position:relative;">
      <table style="width:100%;border-collapse:collapse;">
        <tr>
          <td style="vertical-align:middle;">
            <div style="display:inline-block;padding:6px 14px;background:rgba(59,130,246,0.25);border:1px solid rgba(147,197,253,0.3);border-radius:30px;font-size:12px;font-weight:600;letter-spacing:0.5px;color:#bfdbfe;margin-bottom:12px;">
              BOT MANAGER • INVOICE & RECEIPT
            </div>
            <h1 style="margin:0;font-size:24px;font-weight:800;letter-spacing:-0.5px;color:#ffffff;">
              ${inv.itemType === "topup" ? "فاتورة شحن رصيد إضافي" : "فاتورة تفعيل الاشتراك الرسمية"}
            </h1>
            <p style="margin:6px 0 0;font-size:13px;color:#93c5fd;">
              ${
                inv.isPaid === false
                  ? (inv.itemType === "topup"
                      ? "تم إصدار الفاتورة - رصيد الرموز معلّق بانتظار تأكيد استلام السداد"
                      : "تم إصدار الفاتورة بحالة غير مسددة (آجل)")
                  : "تمت الموافقة وتفعيل الباقة بنجاح من قبل إدارة المنصة"
              }
            </p>
          </td>
          <td style="vertical-align:middle;text-align:left;">
            ${
              inv.isPaid === false
                ? `<div style="background:rgba(245,158,11,0.18);border:1px solid rgba(251,191,36,0.4);border-radius:12px;padding:8px 16px;display:inline-block;text-align:center;">
                    <span style="display:block;font-size:11px;color:#fde68a;font-weight:600;text-transform:uppercase;">الحالة / STATUS</span>
                    <strong style="font-size:14px;color:#fbbf24;">⏳ غير مسددة (${inv.itemType === "topup" ? "الرصيد معلّق" : "آجل"})</strong>
                  </div>`
                : `<div style="background:rgba(34,197,94,0.18);border:1px solid rgba(74,222,128,0.4);border-radius:12px;padding:8px 16px;display:inline-block;text-align:center;">
                    <span style="display:block;font-size:11px;color:#86efac;font-weight:600;text-transform:uppercase;">الحالة / STATUS</span>
                    <strong style="font-size:14px;color:#4ade80;">✅ نشط ومفعّل (مسددة)</strong>
                  </div>`
            }
          </td>
        </tr>
      </table>
    </div>

    ${
      inv.customNotes
        ? `<div style="background:#eff6ff;border-bottom:1px solid #bfdbfe;padding:14px 32px;font-size:13px;color:#1e40af;line-height:1.6;text-align:right;">
            <strong style="color:#1d4ed8;">ملاحظة من الإدارة:</strong> ${escapeHtml(inv.customNotes)}
          </div>`
        : ""
    }

    <!-- Meta Bar -->
    <div style="background:#f1f5f9;padding:16px 32px;border-bottom:1px solid #e2e8f0;">
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <tr>
          <td style="color:#64748b;">
            رقم الفاتورة: <strong style="color:#0f172a;">#${escapeHtml(inv.invoiceNumber)}</strong>
          </td>
          <td style="text-align:center;color:#64748b;">
            رقم الطلب: <strong style="color:#0f172a;">#${inv.ticketId}</strong>
          </td>
          <td style="text-align:left;color:#64748b;">
            تاريخ الإصدار: <strong style="color:#0f172a;">${escapeHtml(inv.issueDate)}</strong>
            ${
              inv.endDate
                ? `<div style="margin-top:4px;color:#2563eb;font-weight:700;">
                    تاريخ الانتهاء: <strong style="color:#1d4ed8;">${escapeHtml(inv.endDate)}</strong>
                  </div>`
                : ""
            }
          </td>
        </tr>
      </table>
    </div>

    <!-- Bill To Details -->
    <div style="padding:28px 32px;border-bottom:1px solid #f1f5f9;">
      <h3 style="margin:0 0 14px;font-size:14px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:0.5px;">
        بيانات العميل والشركة / Billed To
      </h3>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <tr>
          <td style="width:50%;vertical-align:top;padding-left:12px;">
            <p style="margin:0 0 4px;color:#64748b;font-size:12px;">اسم العميل / Client Name</p>
            <p style="margin:0 0 12px;font-weight:700;color:#0f172a;">${escapeHtml(inv.clientName)}</p>

            <p style="margin:0 0 4px;color:#64748b;font-size:12px;">الشركة / Organization</p>
            <p style="margin:0;font-weight:600;color:#1e293b;">${escapeHtml(inv.companyName)}</p>
          </td>
          <td style="width:50%;vertical-align:top;padding-right:12px;">
            <p style="margin:0 0 4px;color:#64748b;font-size:12px;">البريد الإلكتروني / Email</p>
            <p style="margin:0 0 12px;font-weight:600;color:#1e293b;">${escapeHtml(inv.clientEmail)}</p>

            <p style="margin:0 0 4px;color:#64748b;font-size:12px;">رقم التواصل / WhatsApp</p>
            <p style="margin:0;font-weight:600;color:#1e293b;direction:ltr;text-align:right;">${escapeHtml(inv.clientPhone || "غير مسجل")}</p>
          </td>
        </tr>
      </table>
    </div>

    <!-- Items Table -->
    <div style="padding:28px 32px;">
      <h3 style="margin:0 0 14px;font-size:14px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:0.5px;">
        تفاصيل الباقة / Subscription Details
      </h3>

      <table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;font-size:14px;">
        <thead>
          <tr style="background:#f8fafc;border-bottom:1px solid #e2e8f0;color:#475569;font-weight:700;font-size:12px;">
            <th style="padding:14px;text-align:right;">البند / Item</th>
            <th style="padding:14px;text-align:center;">الدورة / Cycle</th>
            <th style="padding:14px;text-align:center;">رصيد الرموز / Tokens</th>
            <th style="padding:14px;text-align:left;">المبلغ / Amount</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td style="padding:16px 14px;border-bottom:1px solid #f1f5f9;vertical-align:top;">
              <strong style="color:#0f172a;font-size:15px;display:block;">${escapeHtml(inv.itemNameAr)}</strong>
              <span style="color:#64748b;font-size:12px;display:block;margin-top:2px;">${escapeHtml(inv.itemNameEn)}</span>
              
              <div style="margin-top:10px;font-size:12px;color:#475569;line-height:1.6;">
                <div>• سياسة الاحتفاظ بالسجلات: <strong>${escapeHtml(retentionText)}</strong></div>
                <div>• القنوات النشطة: <span>${escapeHtml(channelsList)}</span></div>
                <div>• الأدوات والتكاملات: <span>${escapeHtml(toolsList)}</span></div>
                ${
                  inv.endDate
                    ? `<div style="margin-top:6px;padding:6px 10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;color:#1e40af;font-weight:600;">
                        📅 تاريخ انتهاء الصلاحية: <strong>${escapeHtml(inv.endDate)}</strong> ${inv.itemType === "topup" ? "(مطابق لنهاية الاشتراك)" : ""}
                      </div>`
                    : ""
                }
              </div>
            </td>
            <td style="padding:16px 14px;text-align:center;border-bottom:1px solid #f1f5f9;vertical-align:top;color:#334155;">
              <strong>${escapeHtml(inv.billingCycleAr)}</strong>
              <span style="display:block;font-size:11px;color:#94a3b8;">${escapeHtml(inv.billingCycleEn)}</span>
            </td>
            <td style="padding:16px 14px;text-align:center;border-bottom:1px solid #f1f5f9;vertical-align:top;color:#2563eb;font-weight:700;">
              ${inv.tokenQuota.toLocaleString()}
            </td>
            <td style="padding:16px 14px;text-align:left;border-bottom:1px solid #f1f5f9;vertical-align:top;direction:ltr;">
              <strong style="color:#0f172a;font-size:16px;">$${inv.priceUsd} USD</strong>
              ${
                inv.currencySymbol && inv.currencySymbol !== "$"
                  ? `<div style="font-size:12px;color:#64748b;margin-top:2px;">≈ ${inv.priceLocal.toLocaleString()} ${escapeHtml(inv.currencySymbol)}</div>`
                  : ""
              }
            </td>
          </tr>
        </tbody>
      </table>

      <!-- Total Summary -->
      <table style="width:100%;margin-top:20px;border-collapse:collapse;">
        <tr>
          <td style="width:55%;vertical-align:top;padding-left:16px;">
            <div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:10px;padding:14px;font-size:12px;color:#475569;line-height:1.6;">
              <strong style="color:#0f172a;display:block;margin-bottom:4px;">
                ${inv.itemType === "topup" ? "ملاحظة شحن الرصيد:" : "ملاحظة التفعيل:"}
              </strong>
              ${
                inv.itemType === "topup" && inv.isPaid === false
                  ? `تم اعتماد طلب الشحن وإصدار الفاتورة. رصيد الرموز الإضافي (+${inv.tokenQuota.toLocaleString()} رمز) معلق حالياً، وسيتم شحنه في حسابكم تلقائياً بمجرد تأكيد استلام السداد.`
                  : inv.isPaid === false
                  ? "تم اعتماد الطلب وإصدار الفاتورة بحالة غير مسددة (آجل). سيتم التفعيل الكامل وتأكيد السداد فور الدفع."
                  : "تم اعتماد هذا الطلب بنجاح بواسطة الإدارة. حساب الذكاء الاصطناعي وكافة القنوات المحددة تعمل الآن بأقصى كفاءة."
              }
            </div>
          </td>
          <td style="width:45%;vertical-align:top;">
            <div style="background:#f1f5f9;border-radius:12px;padding:16px 20px;">
              <table style="width:100%;font-size:13px;border-collapse:collapse;">
                <tr>
                  <td style="color:#64748b;padding-bottom:8px;">السعر الأساسي:</td>
                  <td style="text-align:left;font-weight:600;color:#1e293b;padding-bottom:8px;direction:ltr;">$${inv.priceUsd} USD</td>
                </tr>
                <tr>
                  <td style="color:#64748b;padding-bottom:8px;">الضرائب والرسوم:</td>
                  <td style="text-align:left;font-weight:600;color:#10b981;padding-bottom:8px;">مشمولة (0.00)</td>
                </tr>
                <tr style="border-top:1px solid #cbd5e1;">
                  <td style="padding-top:10px;font-weight:800;font-size:15px;color:#0f172a;">الإجمالي النهائي:</td>
                  <td style="text-align:left;padding-top:10px;font-weight:800;font-size:17px;color:#2563eb;direction:ltr;">
                    $${inv.priceUsd} USD
                  </td>
                </tr>
                ${
                  inv.currencySymbol && inv.currencySymbol !== "$"
                    ? `<tr>
                        <td colspan="2" style="text-align:left;font-size:12px;color:#64748b;padding-top:4px;direction:ltr;">
                          (يعادل تقريباً ${inv.priceLocal.toLocaleString()} ${escapeHtml(inv.currencySymbol)})
                        </td>
                      </tr>`
                    : ""
                }
              </table>
            </div>
          </td>
        </tr>
      </table>
    </div>

    ${
      inv.isPaid === false
        ? `
    <!-- Payment Details Section (Phone Number & InstaPay IPA) -->
    <div style="background:#fffbeb;border-top:1px dashed #fde68a;border-bottom:1px dashed #fde68a;padding:24px 32px;margin-top:20px;">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;">
        <span style="font-size:18px;">💳</span>
        <h4 style="margin:0;font-size:14px;font-weight:800;color:#92400e;text-transform:uppercase;letter-spacing:0.5px;">
          بيانات وطرق السداد المعتمدة / Payment Details
        </h4>
      </div>
      <p style="margin:0 0 16px;font-size:12px;color:#78350f;line-height:1.6;">
        يرجى تحويل قيمة الفاتورة عبر إحدى الوسائل المعتمدة التالية، ثم إرسال إشعار التحويل لتفعيل وشحن الرصيد فوراً:
      </p>

      <table style="width:100%;border-collapse:separate;border-spacing:0;background:#ffffff;border-radius:12px;border:1px solid #fef3c7;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.04);">
        <tr style="border-bottom:1px solid #fef3c7;">
          <td style="padding:14px 18px;width:45%;vertical-align:middle;border-bottom:1px solid #fef3c7;">
            <div style="font-size:11px;font-weight:700;color:#b45309;margin-bottom:3px;text-transform:uppercase;">
              📱 رقم الهاتف / المحفظة الإلكترونية (Phone Number):
            </div>
            <div style="font-size:11px;color:#78350f;">(فودافون كاش / أورنج / اتصالات / وي / Mobile Wallet)</div>
          </td>
          <td style="padding:14px 18px;vertical-align:middle;direction:ltr;text-align:right;border-bottom:1px solid #fef3c7;">
            <span style="font-family:'Courier New',Courier,monospace;font-size:16px;font-weight:800;color:#0f172a;letter-spacing:1px;background:#f8fafc;padding:6px 14px;border-radius:8px;border:1px solid #cbd5e1;display:inline-block;">
              ${escapeHtml(inv.paymentPhone || "01000000000")}
            </span>
          </td>
        </tr>
        <tr>
          <td style="padding:14px 18px;width:45%;vertical-align:middle;">
            <div style="font-size:11px;font-weight:700;color:#b45309;margin-bottom:3px;text-transform:uppercase;">
              ⚡ عنوان إنستاباي / InstaPay Address (IPA):
            </div>
            <div style="font-size:11px;color:#78350f;">(تحويل فوري لحظي بدون رسوم / Instant IPA Transfer)</div>
          </td>
          <td style="padding:14px 18px;vertical-align:middle;direction:ltr;text-align:right;">
            <span style="font-family:'Courier New',Courier,monospace;font-size:15px;font-weight:800;color:#2563eb;letter-spacing:0.5px;background:#eff6ff;padding:6px 14px;border-radius:8px;border:1px solid #bfdbfe;display:inline-block;">
              ${escapeHtml(inv.paymentInstaPay || "username@instapay")}
            </span>
          </td>
        </tr>
      </table>

      <div style="margin-top:12px;font-size:11px;color:#a16207;display:flex;align-items:center;gap:6px;">
        <span>ℹ️</span>
        <span>بمجرد إتمام التحويل، يُرجى إرسال لقطة شاشة أو رقم عملية التحويل لتأكيد السداد وشحن الرصيد تلقائياً.</span>
      </div>
    </div>
    `
        : ""
    }

    ${
      inv.hasImageAttachment
        ? `
    <!-- Embedded Invoice Card Copy -->
    <div style="margin:0;text-align:center;padding:24px 20px;background:#f8fafc;border-top:1px solid #e2e8f0;">
      <p style="font-size:12px;color:#64748b;margin:0 0 12px;font-weight:600;">📷 نسخة طبق الأصل من بطاقة الفاتورة المعتمدة:</p>
      <img src="cid:invoice-copy-image" alt="بطاقة الفاتورة #${escapeHtml(inv.invoiceNumber)}" style="display:block;width:100%;max-width:580px;height:auto;margin:0 auto;border-radius:14px;box-shadow:0 4px 20px rgba(0,0,0,0.08);border:1px solid #e2e8f0;" />
    </div>`
        : ""
    }

    <!-- Footer -->
    <div style="background:#0f172a;color:#94a3b8;padding:24px 32px;font-size:12px;text-align:center;line-height:1.6;">
      <p style="margin:0 0 6px;color:#ffffff;font-weight:600;">شكراً لاختياركم Bot Manager لأنظمة الذكاء الاصطناعي</p>
      <p style="margin:0;">لأي استفسارات أو دعم فني، تواصل معنا عبر لوحة التحكم أو عبر الواتساب مباشرة.</p>
    </div>

  </div>
</body>
</html>
  `.trim();
}

/**
 * Generate formatted text invoice optimized for WhatsApp.
 */
export function generateInvoiceWhatsAppText(inv: InvoiceData): string {
  const retentionText =
    inv.retentionDays && inv.retentionDays > 0 ? `${inv.retentionDays} يوم` : "دائم (بدون حذف)";
  const channelsText =
    inv.channels && inv.channels.length > 0 ? inv.channels.join("، ") : "الأساسية";

  const localPriceText =
    inv.currencySymbol && inv.currencySymbol !== "$"
      ? ` (~ ${inv.priceLocal.toLocaleString()} ${inv.currencySymbol})`
      : "";

  return [
    `🧾 *${inv.itemType === "topup" ? "فاتورة شحن رصيد إضافي" : "فاتورة تفعيل اشتراك معتمدة"} - Bot Manager*`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `🔹 *رقم الفاتورة:* #${inv.invoiceNumber}`,
    `🔹 *تاريخ الإصدار:* ${inv.issueDate}`,
    inv.endDate ? `⏳ *تاريخ انتهاء الصلاحية:* ${inv.endDate}${inv.itemType === "topup" ? " (مطابق لنهاية الاشتراك)" : ""}` : null,
    `👤 *العميل:* ${inv.clientName}`,
    `🏢 *الشركة:* ${inv.companyName}`,
    inv.clientPhone ? `📱 *رقم التواصل:* ${inv.clientPhone}` : null,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    `📦 *تفاصيل الطلب:*`,
    `• البند: *${inv.itemNameAr} (${inv.itemNameEn})*`,
    `• نوع العملية: *${inv.billingCycleAr}*`,
    `• رصيد الرموز: *${inv.tokenQuota.toLocaleString()} Tokens*`,
    inv.itemType !== "topup" ? `• سياسة حفظ السجلات: *${retentionText}*` : null,
    inv.itemType !== "topup" ? `• القنوات المتاحة: *${channelsText}*` : null,
    `• الإجمالي: *$${inv.priceUsd} USD*${localPriceText}`,
    `━━━━━━━━━━━━━━━━━━━━━━`,
    inv.itemType === "topup"
      ? (inv.isPaid === false
          ? `⚡ *الحالة:* ⏳ *غير مسددة (بانتظار السداد - الرصيد معلق)*\n⚠️ *ملاحظة:* تم اعتماد الطلب وإصدار الفاتورة، ورصيد الرموز الإضافي (+${inv.tokenQuota.toLocaleString()} رمز) معلق حالياً وسيتم شحنه في حسابكم تلقائياً فور تأكيد استلام السداد.`
          : `⚡ *الحالة:* ✅ *تمت الموافقة والشحن - مسددة بالكامل*\nتم شحن الرصيد الإضافي (+${inv.tokenQuota.toLocaleString()} رمز) إلى حسابكم بنجاح.`)
      : (inv.isPaid === false
          ? `⚡ *الحالة:* ⏳ *غير مسددة (بانتظار السداد)*`
          : `⚡ *الحالة:* ✅ *تمت الموافقة والتفعيل - مسددة بالكامل*\nتم تفعيل الباقة وتحديث إعدادات الذكاء الاصطناعي الخاصة بكم.`),
    ...(inv.isPaid === false
      ? [
          `━━━━━━━━━━━━━━━━━━━━━━`,
          `💳 *بيانات وطرق السداد المعتمدة / Payment Details:*`,
          `• 📱 رقم الهاتف / المحفظة (Vodafone/Orange/Wallet): *${inv.paymentPhone || "01000000000"}*`,
          `• ⚡ عنوان إنستاباي / InstaPay IPA: *${inv.paymentInstaPay || "username@instapay"}*`,
          `• ℹ️ يُرجى إرسال إشعار التحويل لتأكيد السداد وشحن الرصيد فوراً.`,
        ]
      : []),
    inv.customNotes
      ? `━━━━━━━━━━━━━━━━━━━━━━\n📝 *ملاحظة من الإدارة:* ${inv.customNotes}`
      : null,
    `شكراً لثقتكم بنا! في حال وجود أي استفسار، يسعدنا دائماً خدمتكم.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Clean and normalize phone numbers for WhatsApp API / Click-to-chat.
 */
export function normalizePhoneNumber(rawPhone: string): string {
  if (!rawPhone) return "";
  let cleaned = rawPhone.replace(/[^\d+]/g, "").trim();
  if (cleaned.startsWith("+")) {
    cleaned = cleaned.substring(1);
  }
  // If local Egyptian number like 010..., prepend 20
  if (cleaned.startsWith("01") && cleaned.length === 11) {
    cleaned = `20${cleaned.substring(1)}`;
  }
  // If Saudi number like 05..., prepend 966
  if (cleaned.startsWith("05") && cleaned.length === 10) {
    cleaned = `966${cleaned.substring(1)}`;
  }
  return cleaned;
}

/**
 * Dispatches the invoice to the client via Email and WhatsApp.
 */
export async function sendInvoiceToClient(
  invoice: InvoiceData,
  client: User | { id?: number; name?: string | null; email?: string | null; notificationEmail?: string | null; resendApiKey?: string | null } | null,
  company: Company | null
): Promise<{ emailSent: boolean; whatsappSent: boolean; whatsappUrl: string; emailMethod?: string; error?: string }> {
  let emailSent = false;
  let whatsappSent = false;
  let emailMethod: string | undefined;
  let emailError: string | undefined;

  // Ensure payment details are populated for unpaid invoices
  if (invoice.isPaid === false && (!invoice.paymentPhone || !invoice.paymentInstaPay)) {
    const payCfg = await getInvoicePaymentConfig();
    if (!invoice.paymentPhone) invoice.paymentPhone = payCfg.paymentPhone;
    if (!invoice.paymentInstaPay) invoice.paymentInstaPay = payCfg.paymentInstaPay;
  }

  const recipients: string[] = [];
  const addEmail = (e?: string | null) => {
    if (e && typeof e === "string" && e.includes("@")) {
      const trimmed = e.trim();
      if (trimmed && !recipients.includes(trimmed)) {
        recipients.push(trimmed);
      }
    }
  };

  // 1. Company dedicated notification email
  addEmail(company?.notificationEmail);
  // 2. Invoice client email
  addEmail(invoice.clientEmail);
  // 3. Client notification email
  addEmail(client?.notificationEmail);
  // 4. Client account email
  addEmail(client?.email);

  // 5. Fallback ONLY if no company or client email is found: use system/admin notification email
  if (recipients.length === 0) {
    try {
      const [adminWithNotif] = await db
        .select({ notificationEmail: usersTable.notificationEmail })
        .from(usersTable)
        .where(and(sql`${usersTable.notificationEmail} IS NOT NULL`, sql`${usersTable.notificationEmail} != ''`))
        .limit(1);
      if (adminWithNotif?.notificationEmail) {
        addEmail(adminWithNotif.notificationEmail);
      }
    } catch (err) {
      logger.warn({ err }, "Could not load admin notificationEmail in invoice dispatcher");
    }
  }

  // Auto-sync notification email to company ONLY if it came from the company's client or invoice (never overwrite with admin)
  const clientOrInvoiceEmail = invoice.clientEmail || client?.notificationEmail || client?.email;
  if (company && !company.notificationEmail && clientOrInvoiceEmail && recipients.includes(clientOrInvoiceEmail)) {
    await db
      .update(companiesTable)
      .set({ notificationEmail: clientOrInvoiceEmail })
      .where(eq(companiesTable.id, company.id))
      .catch(() => {});
  }

  const targetEmail = recipients.join(", ");

  const targetPhone = normalizePhoneNumber(invoice.clientPhone || company?.whatsappNumber || "");
  const waText = generateInvoiceWhatsAppText(invoice);
  const waUrl = targetPhone ? `https://api.whatsapp.com/send?phone=${targetPhone}&text=${encodeURIComponent(waText)}` : "";

  // 1. Dispatch Email Invoice (with dual engine: Resend first for cloud hosts like Railway, SMTP fallback)
  if (recipients.length > 0) {
    const html = generateInvoiceHtml(invoice);
    const isUnpaid = invoice.isPaid === false;
    const statusLabel = isUnpaid ? "غير مسددة (معلّقة)" : "مسددة";
    const itemLabel = invoice.itemType === "topup" ? "شحن رصيد إضافي" : "اشتراك";
    const subject = `🧾 فاتورة ${itemLabel} #${invoice.invoiceNumber} [${statusLabel}] - ${invoice.itemNameAr}`;

    // Attempt 1: Try Resend API first (works over HTTPS on Railway without SMTP port timeouts)
    try {
      const companyResendKey = (company as any)?.resendApiKey || (client as any)?.resendApiKey || null;
      const { apiKey: resendKey, fromEmail } = await getResendConfig(companyResendKey);

      if (resendKey) {
        const sender = fromEmail || "Bot Manager Billing <onboarding@resend.dev>";
        // Send individually to each recipient to avoid batch rejection if an address is unverified in Resend testing sandbox
        for (const recipient of recipients) {
          try {
            let resendRes = await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${resendKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                from: sender,
                to: [recipient],
                subject,
                html,
              }),
            });

            if (!resendRes.ok && sender !== "Bot Manager Billing <onboarding@resend.dev>") {
              resendRes = await fetch("https://api.resend.com/emails", {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${resendKey}`,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  from: "Bot Manager Billing <onboarding@resend.dev>",
                  to: [recipient],
                  subject,
                  html,
                }),
              });
            }

            if (resendRes.ok) {
              const rData = (await resendRes.json()) as { id?: string };
              emailSent = true;
              emailMethod = "resend";
              emailError = undefined;
              logger.info({ recipient, invoiceNumber: invoice.invoiceNumber, resendId: rData?.id }, "Invoice email dispatched to client via Resend");
            } else {
              const errBody = await resendRes.text();
              logger.warn({ recipient, errBody }, "Resend invoice email attempt failed for recipient");
              if (!emailSent) {
                emailError = `Resend error: ${errBody}`;
              }
            }
          } catch (singleErr: any) {
            logger.error({ err: singleErr, recipient }, "Resend single recipient dispatch exception");
          }
        }
      }
    } catch (resendErr: any) {
      emailError = resendErr?.message ?? "Resend dispatch failed";
      logger.error({ err: resendErr, recipients }, "Resend invoice email execution error");
    }

    // Attempt 2: Fallback to SMTP if Resend did not succeed or is not configured
    if (!emailSent) {
      try {
        const cfg = await getEmailConfig();
        if (isSmtpConfigured(cfg)) {
          const transporter = buildTransporter(cfg);
          await transporter.sendMail({
            from: `"Bot Manager Billing" <${cfg.smtpUser.trim()}>`,
            to: recipients.join(", "),
            subject,
            html,
          });

          emailSent = true;
          emailMethod = "smtp";
          emailError = undefined;
          logger.info({ recipients, invoiceNumber: invoice.invoiceNumber }, "Invoice email dispatched to client via SMTP");
        } else if (!emailError) {
          emailError = "Neither Resend API nor SMTP is configured";
          logger.warn({ recipients }, "Neither Resend API nor SMTP is configured for client invoice email");
        }
      } catch (smtpErr: any) {
        emailError = (emailError ? emailError + " | " : "") + (smtpErr?.message ?? "SMTP dispatch failed");
        logger.warn({ err: smtpErr, recipients, invoiceNumber: invoice.invoiceNumber }, "SMTP invoice email fallback failed");
      }
    }

    // Record in emailLogsTable
    if (company) {
      await db.insert(emailLogsTable).values({
        companyId: company.id,
        recipientEmail: recipients.join(", "),
        subject,
        eventType: "invoice",
        status: emailSent ? "sent" : "failed",
        error: emailError || null,
      }).catch(() => {});
    }
  }

  // 2. Dispatch WhatsApp Invoice
  if (targetPhone) {
    try {
      // Check if company has WhatsApp Cloud API configured
      const phoneId = company?.whatsappPhoneNumberId;
      const apiToken = company?.whatsappApiToken;

      if (phoneId && apiToken) {
        await sendWhatsAppMessage(phoneId, apiToken, targetPhone, waText);
        whatsappSent = true;
        logger.info({ targetPhone, invoiceNumber: invoice.invoiceNumber }, "Invoice WhatsApp message sent via Cloud API");
      } else {
        // Also check adminConfigTable for platform-level WhatsApp credentials
        const adminRows = await db.select().from(adminConfigTable);
        const adminMap = new Map(adminRows.map((r) => [r.key, decryptAdminConfigValue(r.key, r.value)]));
        const sysPhoneId = adminMap.get("whatsapp_phone_number_id");
        const sysApiToken = adminMap.get("whatsapp_api_token");

        if (sysPhoneId && sysApiToken) {
          await sendWhatsAppMessage(sysPhoneId, sysApiToken, targetPhone, waText);
          whatsappSent = true;
          logger.info({ targetPhone, invoiceNumber: invoice.invoiceNumber }, "Invoice WhatsApp message sent via system Cloud API");
        }
      }
    } catch (err) {
      logger.error({ err, targetPhone, invoiceNumber: invoice.invoiceNumber }, "Failed to dispatch WhatsApp message via Cloud API");
    }

    // Mirror to chatLogsTable so it appears directly in Universal Chat / Inbox
    if (company) {
      await db.insert(chatLogsTable).values({
        companyId: company.id,
        channel: "whatsapp" as any,
        sessionId: `invoice_${invoice.invoiceNumber}`,
        customerMessage: `[طلب اشتراك معتمد #${invoice.ticketId}]`,
        botResponse: waText,
        isRead: false,
        isHandoff: false,
        intent: "invoice",
        sentiment: "positive",
      }).catch((e) => logger.warn({ err: e }, "Failed to mirror invoice to chat logs"));
    }
  }

  return { emailSent, whatsappSent, whatsappUrl: waUrl, emailMethod, error: emailError };
}

export interface StatementInvoiceItem {
  invoiceNumber: string;
  issueDate: string;
  endDate?: string | null;
  titleAr?: string;
  titleEn?: string;
  itemNameAr?: string;
  tokenQuota?: number;
  priceUsd?: number;
  priceLocal?: number;
  currencySymbol?: string;
  isPaid?: boolean;
  status?: string;
}

export interface StatementData {
  companyName: string;
  clientName?: string;
  clientEmail?: string;
  clientPhone?: string;
  issueDate: string;
  invoices: StatementInvoiceItem[];
  totalUsd: number;
  totalLocal: number;
  paidUsd: number;
  unpaidUsd: number;
  currencySymbol: string;
  paymentPhone?: string | null;
  paymentInstaPay?: string | null;
  customNotes?: string | null;
}

/**
 * Render a high-conversion, consolidated HTML Account Statement email for all company invoices.
 */
export function generateStatementHtml(stmt: StatementData): string {
  const isAllPaid = stmt.unpaidUsd <= 0;
  const sym = stmt.currencySymbol || "EGP";

  const rowsHtml = stmt.invoices
    .map((inv, idx) => {
      const isPaid = inv.isPaid || inv.status === "paid" || inv.status === "activated";
      const statusBadge = isPaid
        ? `<span style="background: #dcfce7; color: #166534; padding: 4px 10px; border-radius: 12px; font-size: 11px; font-weight: 700; border: 1px solid #bbf7d0;">✅ مسددة</span>`
        : `<span style="background: #fef3c7; color: #92400e; padding: 4px 10px; border-radius: 12px; font-size: 11px; font-weight: 700; border: 1px solid #fde68a;">⏳ بانتظار السداد</span>`;

      const title = escapeHtml(inv.itemNameAr || inv.titleAr || "فاتورة اشتراك");
      const num = escapeHtml(inv.invoiceNumber);
      const dateStr = escapeHtml(inv.issueDate) + (inv.endDate ? ` → ${escapeHtml(inv.endDate)}` : "");
      const quotaStr = inv.tokenQuota ? `${Number(inv.tokenQuota).toLocaleString()} رمز` : "—";
      const usdStr = `$${Number(inv.priceUsd || 0).toLocaleString()} USD`;
      const localStr = inv.priceLocal ? `≈ ${Number(inv.priceLocal || 0).toLocaleString()} ${escapeHtml(sym)}` : "";

      const bg = idx % 2 === 0 ? "#ffffff" : "#f8fafc";

      return `
        <tr style="background-color: ${bg}; border-bottom: 1px solid #e2e8f0;">
          <td style="padding: 12px 14px; font-family: monospace; font-size: 12px; font-weight: 700; color: #0f172a; text-align: right; white-space: nowrap;">
            #${num}
          </td>
          <td style="padding: 12px 14px; font-size: 12px; color: #1e293b; text-align: right;">
            <div style="font-weight: 700; color: #2563eb;">${title}</div>
            <div style="font-size: 11px; color: #64748b; margin-top: 2px;">${dateStr}</div>
          </td>
          <td style="padding: 12px 14px; font-size: 12px; color: #059669; font-weight: 600; text-align: center;">
            ${quotaStr}
          </td>
          <td style="padding: 12px 14px; font-size: 12px; text-align: left; direction: ltr; white-space: nowrap;">
            <strong style="font-family: monospace; color: #0f172a;">${usdStr}</strong>
            ${localStr ? `<div style="font-size: 10px; color: #64748b;">${localStr}</div>` : ""}
          </td>
          <td style="padding: 12px 14px; text-align: center; white-space: nowrap;">
            ${statusBadge}
          </td>
        </tr>
      `;
    })
    .join("");

  return `
<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>كشف حساب فواتير معتمد — ${escapeHtml(stmt.companyName)}</title>
</head>
<body style="margin: 0; padding: 24px 12px; background-color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; color: #1f2937; text-align: center;">
  <div style="max-width: 720px; margin: 0 auto; background: #ffffff; border-radius: 18px; overflow: hidden; box-shadow: 0 8px 30px rgba(0, 0, 0, 0.08); border: 1px solid #e2e8f0;">
    
    <!-- Header Banner -->
    <div style="background: ${isAllPaid ? "linear-gradient(135deg, #10b981 0%, #059669 100%)" : "linear-gradient(135deg, #d97706 0%, #b45309 100%)"}; padding: 26px 20px; text-align: center; color: #ffffff;">
      <div style="font-size: 32px; margin-bottom: 6px;">📋</div>
      <h1 style="margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">كشف حساب فواتير معتمد</h1>
      <p style="margin: 4px 0 0; font-size: 14px; opacity: 0.95;">${escapeHtml(stmt.companyName)} — Bot Manager Financial Statement</p>
      <div style="margin-top: 10px; display: inline-block; background: rgba(255,255,255,0.22); padding: 5px 16px; border-radius: 20px; font-size: 12px; font-weight: 700;">
        ${isAllPaid ? "✅ الحساب مسدد بالكامل (لا توجد مستحقات معلقة)" : `⏳ بانتظار سداد المستحقات المتبقية: $${stmt.unpaidUsd.toLocaleString()} USD`}
      </div>
    </div>

    ${
      stmt.customNotes
        ? `<div style="padding: 12px 20px; background: #eff6ff; border-bottom: 1px solid #bfdbfe; text-align: right; font-size: 13px; color: #1e40af; line-height: 1.6;">
            <strong style="color: #1d4ed8;">ملاحظة من الإدارة:</strong> ${escapeHtml(stmt.customNotes)}
          </div>`
        : ""
    }

    <!-- Financial KPI Summary Cards -->
    <div style="padding: 18px 20px 8px 20px; background: #ffffff;">
      <table style="width: 100%; border-collapse: separate; border-spacing: 8px; margin-bottom: 8px;">
        <tr>
          <td style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px; text-align: center; width: 25%;">
            <span style="font-size: 11px; color: #64748b; display: block; margin-bottom: 2px;">عدد الفواتير</span>
            <strong style="font-size: 16px; color: #0f172a; font-family: monospace;">${stmt.invoices.length} فواتير</strong>
          </td>
          <td style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px; text-align: center; width: 25%;">
            <span style="font-size: 11px; color: #64748b; display: block; margin-bottom: 2px;">إجمالي المبالغ</span>
            <strong style="font-size: 16px; color: #0f172a; font-family: monospace;">$${stmt.totalUsd.toLocaleString()}</strong>
            <span style="font-size: 10px; color: #64748b; display: block;">≈ ${stmt.totalLocal.toLocaleString()} ${escapeHtml(sym)}</span>
          </td>
          <td style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 12px; padding: 12px; text-align: center; width: 25%;">
            <span style="font-size: 11px; color: #166534; display: block; margin-bottom: 2px;">المسدد (Paid)</span>
            <strong style="font-size: 16px; color: #166534; font-family: monospace;">$${stmt.paidUsd.toLocaleString()}</strong>
          </td>
          <td style="background: ${stmt.unpaidUsd > 0 ? "#fffbeb" : "#f8fafc"}; border: 1px solid ${stmt.unpaidUsd > 0 ? "#fde68a" : "#e2e8f0"}; border-radius: 12px; padding: 12px; text-align: center; width: 25%;">
            <span style="font-size: 11px; color: ${stmt.unpaidUsd > 0 ? "#92400e" : "#64748b"}; display: block; margin-bottom: 2px;">المستحق (Due)</span>
            <strong style="font-size: 16px; color: ${stmt.unpaidUsd > 0 ? "#b45309" : "#0f172a"}; font-family: monospace;">$${stmt.unpaidUsd.toLocaleString()}</strong>
          </td>
        </tr>
      </table>
    </div>

    <!-- Client & Issue Info -->
    <div style="padding: 0 20px 14px 20px; text-align: right;">
      <table style="width: 100%; border-collapse: collapse; background: #f8fafc; border-radius: 10px; border: 1px solid #e2e8f0;">
        <tr>
          <td style="padding: 10px 14px; font-size: 12px; color: #475569; text-align: right;">
            👤 العميل: <strong style="color: #0f172a;">${escapeHtml(stmt.clientName || "—")}</strong>
          </td>
          <td style="padding: 10px 14px; font-size: 12px; color: #475569; text-align: left;">
            📅 تاريخ إصدار الكشف: <strong style="color: #0f172a;">${escapeHtml(stmt.issueDate)}</strong>
          </td>
        </tr>
      </table>
    </div>

    <!-- Invoices Breakdown Table -->
    <div style="padding: 0 20px 18px 20px; text-align: right;">
      <table style="width: 100%; border-collapse: collapse; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
        <thead>
          <tr style="background: #0f172a; color: #ffffff;">
            <th style="padding: 12px 14px; font-size: 12px; font-weight: 700; text-align: right;">رقم الفاتورة</th>
            <th style="padding: 12px 14px; font-size: 12px; font-weight: 700; text-align: right;">البند / الباقة</th>
            <th style="padding: 12px 14px; font-size: 12px; font-weight: 700; text-align: center;">الرصيد</th>
            <th style="padding: 12px 14px; font-size: 12px; font-weight: 700; text-align: left;">المبلغ</th>
            <th style="padding: 12px 14px; font-size: 12px; font-weight: 700; text-align: center;">الحالة</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </div>

    ${
      stmt.unpaidUsd > 0
        ? `<!-- Payment Details Callout -->
        <div style="padding: 0 20px 20px 20px;">
          <div style="background: #fffbeb; border: 1px solid #fcd34d; border-radius: 14px; padding: 18px 20px; text-align: right;">
            <div style="font-weight: 800; color: #92400e; font-size: 14px; margin-bottom: 12px;">
              💳 بيانات وطرق سداد المستحقات المعتمدة (Payment Details):
            </div>
            
            <table style="width: 100%; border-collapse: separate; border-spacing: 8px; margin-bottom: 8px;">
              <tr>
                <td style="background: #ffffff; border: 1px solid #fed7aa; border-radius: 10px; padding: 12px; width: 50%; text-align: right;">
                  <div style="font-size: 11px; color: #c2410c; font-weight: 700; margin-bottom: 4px;">📱 فودافون كاش ومحافظ الهاتف:</div>
                  <div style="font-family: monospace; font-size: 16px; font-weight: 800; color: #0f172a; direction: ltr; text-align: center; background: #fff7ed; padding: 8px; border-radius: 6px; border: 1px solid #ffedd5;">
                    ${escapeHtml(stmt.paymentPhone || "01000000000")}
                  </div>
                </td>
                <td style="background: #ffffff; border: 1px solid #bfdbfe; border-radius: 10px; padding: 12px; width: 50%; text-align: right;">
                  <div style="font-size: 11px; color: #2563eb; font-weight: 700; margin-bottom: 4px;">⚡ عنوان إنستاباي (InstaPay IPA):</div>
                  <div style="font-family: monospace; font-size: 14px; font-weight: 800; color: #1d4ed8; direction: ltr; text-align: center; background: #eff6ff; padding: 8px; border-radius: 6px; border: 1px solid #dbeafe;">
                    ${escapeHtml(stmt.paymentInstaPay || "username@instapay")}
                  </div>
                </td>
              </tr>
            </table>

            <div style="font-size: 11px; color: #92400e; text-align: center; margin-top: 10px;">
              ℹ️ يُرجى إرسال إشعار أو لقطة شاشة التحويل بعد السداد لتأكيد الفواتير المعلقة وتحديث الحساب فوراً.
            </div>
          </div>
        </div>`
        : ""
    }

    <!-- Footer -->
    <div style="padding: 18px 20px; text-align: center; font-size: 11px; color: #94a3b8; border-top: 1px solid #f1f5f9; background: #ffffff; line-height: 1.6;">
      <p style="margin: 0;">تم إصدار كشف الحساب المالي المعتمد من منصة <strong>Bot Manager</strong> إلى بريدك الإلكتروني.</p>
      <p style="margin: 4px 0 0;">لأي استفسارات بخصوص الفواتير، يمكنك التواصل مباشرة مع إدارة الحسابات.</p>
    </div>

  </div>
</body>
</html>
  `.trim();
}

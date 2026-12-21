/**
 * Enterprise PDF & CSV export utilities for Fundora.
 * - PDFKit built-in Helvetica only supports Latin-1 / WinAnsi, so all text passes
 *   through pdfSafe() and INR currency uses "INR " to avoid broken glyph boxes.
 * - CSV output neutralizes spreadsheet formula injection, uses CRLF line endings,
 *   and prepends a UTF-8 BOM so Microsoft Excel renders international characters cleanly.
 */

const BRAND = {
  forest: "#0d1f16",
  forestMid: "#14532d",
  emerald: "#16a34a",
  emeraldSoft: "#ecfdf5",
  emeraldBorder: "#bbf7d0",
  ink: "#0f172a",
  body: "#334155",
  muted: "#64748b",
  line: "#e2e8f0",
  surface: "#f8fafc",
  amberBg: "#fffbeb",
  amberText: "#92400e",
  amberBorder: "#fde68a",
  redBg: "#fef2f2",
  redText: "#991b1b",
  redBorder: "#fecaca",
};

function pdfSafe(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/₹/g, "INR ")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...")
    .replace(/•/g, "|")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[^\x20-\x7E\xA0-\xFF\n]/g, "")
    .replace(/\s+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function formatINR(value, decimals = 2) {
  const num = Number(value) || 0;
  return `INR ${num.toLocaleString("en-IN", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function formatIST(dateValue, includeTime = true) {
  if (!dateValue) return "N/A";
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return "N/A";
  const opts = {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  };
  if (includeTime) {
    opts.hour = "2-digit";
    opts.minute = "2-digit";
    opts.hour12 = true;
  }
  return `${d.toLocaleString("en-IN", opts)} IST`;
}

function buildReceiptNumber(transaction) {
  const d = transaction?.createdAt ? new Date(transaction.createdAt) : new Date();
  const year = Number.isNaN(d.getTime()) ? new Date().getFullYear() : d.getFullYear();
  const suffix = String(transaction?._id || "")
    .slice(-6)
    .toUpperCase()
    .padStart(6, "0");
  return `FDR-${year}-${suffix}`;
}

function numberToWordsINR(rawAmount) {
  const num = Math.floor(Math.max(0, Number(rawAmount) || 0));
  if (num === 0) return "Rupees Zero Only";

  const ones = [
    "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
    "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
    "Seventeen", "Eighteen", "Nineteen",
  ];
  const tens = [
    "", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety",
  ];

  const twoDigits = (n) => {
    if (n < 20) return ones[n];
    return `${tens[Math.floor(n / 10)]}${n % 10 ? ` ${ones[n % 10]}` : ""}`;
  };

  const threeDigits = (n) => {
    const h = Math.floor(n / 100);
    const rem = n % 100;
    const parts = [];
    if (h) parts.push(`${ones[h]} Hundred`);
    if (rem) parts.push(twoDigits(rem));
    return parts.join(" ");
  };

  const parts = [];
  const crores = Math.floor(num / 10000000);
  const lakhs = Math.floor((num % 10000000) / 100000);
  const thousands = Math.floor((num % 100000) / 1000);
  const rest = num % 1000;

  if (crores) parts.push(`${threeDigits(crores)} Crore`);
  if (lakhs) parts.push(`${twoDigits(lakhs)} Lakh`);
  if (thousands) parts.push(`${twoDigits(thousands)} Thousand`);
  if (rest) parts.push(threeDigits(rest));

  return `Rupees ${parts.join(" ")} Only`;
}

function csvEscape(value) {
  const str = String(value ?? "");
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

function buildCsvBuffer(headers, rows) {
  const headerLine = headers.map(csvEscape).join(",");
  const bodyLines = rows.map((row) => row.map(csvEscape).join(","));
  // UTF-8 BOM ensures Excel opens Unicode characters without mojibake
  return Buffer.from("\uFEFF" + [headerLine, ...bodyLines].join("\r\n"), "utf8");
}

function dateStamp() {
  return new Date().toISOString().slice(0, 10);
}

function drawHeaderBand(doc, { label, subtitle, rightTop, rightBottom }) {
  const pageW = doc.page.width;
  doc.rect(0, 0, pageW, 108).fill(BRAND.forest);
  doc.rect(0, 108, pageW, 4).fill(BRAND.emerald);

  doc
    .font("Helvetica-Bold")
    .fontSize(24)
    .fillColor("#ffffff")
    .text("Fund", 48, 32, { continued: true })
    .fillColor("#4ade80")
    .text("ora");

  doc
    .font("Helvetica")
    .fontSize(9.5)
    .fillColor("#cbd5e1")
    .text(pdfSafe(subtitle), 48, 64);

  doc
    .font("Helvetica-Bold")
    .fontSize(10.5)
    .fillColor("#4ade80")
    .text(pdfSafe(label), pageW - 260, 36, { width: 212, align: "right" });

  doc
    .font("Helvetica-Bold")
    .fontSize(11)
    .fillColor("#ffffff")
    .text(pdfSafe(rightTop), pageW - 260, 54, { width: 212, align: "right" });

  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor("#cbd5e1")
    .text(pdfSafe(rightBottom), pageW - 260, 72, { width: 212, align: "right" });
}

function drawFooter(doc, noteText, pageLabel = "Page 1 of 1") {
  const pageW = doc.page.width;
  const pageH = doc.page.height;
  const y = pageH - 58;

  doc
    .moveTo(48, y)
    .lineTo(pageW - 48, y)
    .lineWidth(0.75)
    .strokeColor(BRAND.line)
    .stroke();

  doc
    .font("Helvetica")
    .fontSize(8)
    .fillColor(BRAND.muted)
    .text(pdfSafe(noteText), 48, y + 12, { width: pageW - 180 });

  doc
    .font("Helvetica-Bold")
    .fontSize(8)
    .fillColor(BRAND.muted)
    .text(pdfSafe(pageLabel), pageW - 128, y + 12, { width: 80, align: "right" });
}

function renderContributionReceiptPDF(doc, { transaction, campaign, backer, owner }) {
  const pageW = doc.page.width;
  const contentW = pageW - 96; // 48pt margins left & right
  const receiptNo = buildReceiptNumber(transaction);
  const status = String(transaction?.status || "completed").toLowerCase();

  drawHeaderBand(doc, {
    label: "OFFICIAL CONTRIBUTION RECEIPT",
    subtitle: "Transparent Community Crowdfunding Platform",
    rightTop: receiptNo,
    rightBottom: `Issued ${formatIST(new Date(), false)}`,
  });

  let y = 136;

  // Status Banner Row
  const statusPalette =
    status === "completed"
      ? { bg: BRAND.emeraldSoft, border: BRAND.emeraldBorder, text: BRAND.forestMid, label: "PAYMENT VERIFIED" }
      : status === "failed"
      ? { bg: BRAND.redBg, border: BRAND.redBorder, text: BRAND.redText, label: "PAYMENT FAILED" }
      : { bg: BRAND.amberBg, border: BRAND.amberBorder, text: BRAND.amberText, label: "PAYMENT PENDING" };

  doc
    .roundedRect(48, y, contentW, 42, 8)
    .fillAndStroke(statusPalette.bg, statusPalette.border);

  doc
    .font("Helvetica-Bold")
    .fontSize(9.5)
    .fillColor(statusPalette.text)
    .text(statusPalette.label, 64, y + 15);

  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor(BRAND.body)
    .text(`Transaction Date: ${formatIST(transaction.createdAt)}`, 220, y + 15, {
      width: contentW - 188,
      align: "right",
    });

  y += 62;

  // Two-column Metadata Cards
  const colGap = 16;
  const cardW = (contentW - colGap) / 2;
  const cardH = 104;

  // Left card: Supporter Details
  doc.roundedRect(48, y, cardW, cardH, 8).fillAndStroke(BRAND.surface, BRAND.line);
  doc
    .font("Helvetica-Bold")
    .fontSize(8)
    .fillColor(BRAND.emerald)
    .text("SUPPORTER DETAILS", 62, y + 14);
  doc
    .font("Helvetica-Bold")
    .fontSize(12)
    .fillColor(BRAND.ink)
    .text(pdfSafe(backer?.username || transaction.provider || "Fundora Supporter"), 62, y + 32, {
      width: cardW - 28,
      ellipsis: true,
    });
  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor(BRAND.body)
    .text(pdfSafe(backer?.email || "Verified Account Holder"), 62, y + 52, {
      width: cardW - 28,
      ellipsis: true,
    });
  doc
    .font("Helvetica")
    .fontSize(8)
    .fillColor(BRAND.muted)
    .text(`Account Ref: ${pdfSafe(transaction.user?._id || transaction.user || "N/A")}`, 62, y + 72, {
      width: cardW - 28,
      ellipsis: true,
    });

  // Right card: Payment Details
  const rightX = 48 + cardW + colGap;
  doc.roundedRect(rightX, y, cardW, cardH, 8).fillAndStroke(BRAND.surface, BRAND.line);
  doc
    .font("Helvetica-Bold")
    .fontSize(8)
    .fillColor(BRAND.emerald)
    .text("PAYMENT DETAILS", rightX + 14, y + 14);

  const metaRows = [
    ["Method", "Razorpay (Verified INR)"],
    ["Payment ID", pdfSafe(transaction.paymentId || "N/A")],
    ["Receipt Ref", receiptNo],
    ["Currency", "INR (Indian Rupee)"],
  ];
  let my = y + 32;
  metaRows.forEach(([k, v]) => {
    doc.font("Helvetica").fontSize(8.5).fillColor(BRAND.muted).text(k, rightX + 14, my, { width: 68 });
    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor(BRAND.ink)
      .text(v, rightX + 82, my, { width: cardW - 96, align: "right", ellipsis: true });
    my += 16;
  });

  y += cardH + 24;

  // Contribution Line Items Table
  doc
    .font("Helvetica-Bold")
    .fontSize(9)
    .fillColor(BRAND.ink)
    .text("CONTRIBUTION SUMMARY", 48, y);
  y += 16;

  // Table header
  doc.roundedRect(48, y, contentW, 28, 5).fill(BRAND.forest);
  doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#ffffff");
  doc.text("DESCRIPTION", 62, y + 10, { width: 240 });
  doc.text("CATEGORY", 300, y + 10, { width: 90 });
  doc.text("AMOUNT", pageW - 158, y + 10, { width: 98, align: "right" });

  y += 28;

  const titleText = pdfSafe(campaign?.title || "Campaign Unavailable");
  const organizerText = owner?.username
    ? `Organized by ${pdfSafe(owner.username)}`
    : "Hosted on Fundora";
  const tierLine = transaction.tierTitle
    ? `Selected Perk: ${pdfSafe(transaction.tierTitle)}`
    : "Direct Campaign Contribution";

  const titleHeight = doc.heightOfString(titleText, { width: 228 });
  const rowH = Math.max(66, titleHeight + 42);

  doc.rect(48, y, contentW, rowH).fillAndStroke("#ffffff", BRAND.line);

  doc
    .font("Helvetica-Bold")
    .fontSize(10.5)
    .fillColor(BRAND.ink)
    .text(titleText, 62, y + 14, { width: 228 });

  const subY = y + 16 + titleHeight + 4;
  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor(BRAND.muted)
    .text(tierLine, 62, subY, { width: 228 });
  doc
    .font("Helvetica")
    .fontSize(8)
    .fillColor(BRAND.muted)
    .text(organizerText, 62, subY + 13, { width: 228 });

  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor(BRAND.body)
    .text(pdfSafe(campaign?.category || "General"), 300, y + 16, { width: 90 });

  doc
    .font("Helvetica-Bold")
    .fontSize(10.5)
    .fillColor(BRAND.ink)
    .text(formatINR(transaction.amount), pageW - 158, y + 16, {
      width: 98,
      align: "right",
    });

  y += rowH + 16;

  // Totals Summary Box
  const totalBoxW = 248;
  const totalBoxX = pageW - 48 - totalBoxW;

  doc.font("Helvetica").fontSize(8.5).fillColor(BRAND.muted);
  doc.text("Amount in words", 48, y + 6, { width: contentW - totalBoxW - 24 });
  doc
    .font("Helvetica-Bold")
    .fontSize(9)
    .fillColor(BRAND.body)
    .text(pdfSafe(numberToWordsINR(transaction.amount)), 48, y + 20, {
      width: contentW - totalBoxW - 24,
    });

  doc
    .roundedRect(totalBoxX, y, totalBoxW, 68, 8)
    .fillAndStroke(BRAND.emeraldSoft, BRAND.emeraldBorder);

  doc.font("Helvetica").fontSize(9).fillColor(BRAND.body);
  doc.text("Contribution Subtotal", totalBoxX + 14, y + 12, { width: 120 });
  doc.text(formatINR(transaction.amount), totalBoxX + 126, y + 12, { width: 108, align: "right" });

  doc.moveTo(totalBoxX + 14, y + 32).lineTo(totalBoxX + totalBoxW - 14, y + 32).lineWidth(0.75).strokeColor(BRAND.emeraldBorder).stroke();

  doc.font("Helvetica-Bold").fontSize(10.5).fillColor(BRAND.forestMid);
  doc.text("Total Paid", totalBoxX + 14, y + 42, { width: 100 });
  doc.text(formatINR(transaction.amount), totalBoxX + 106, y + 42, { width: 128, align: "right" });

  y += 92;

  // Optional Supporter Message Callout
  const note = pdfSafe(transaction.message || "");
  if (note) {
    const noteH = Math.max(54, doc.heightOfString(`"${note}"`, { width: contentW - 36 }) + 32);
    doc.roundedRect(48, y, contentW, noteH, 8).fillAndStroke(BRAND.surface, BRAND.line);
    doc.rect(48, y + 10, 3, noteH - 20).fill(BRAND.emerald);
    doc
      .font("Helvetica-Bold")
      .fontSize(8)
      .fillColor(BRAND.muted)
      .text("SUPPORTER MESSAGE", 64, y + 12);
    doc
      .font("Helvetica-Oblique")
      .fontSize(9.5)
      .fillColor(BRAND.body)
      .text(`"${note}"`, 64, y + 27, { width: contentW - 36 });
    y += noteH + 22;
  }

  // Record & Integrity Disclaimer Box
  const noticeText =
    "This receipt confirms that the payment listed above was verified by Fundora against the payment gateway record. Please retain this document for your personal contribution records. This receipt is generated electronically and does not require a physical signature.";
  const noticeTextH = doc
    .font("Helvetica")
    .fontSize(8.2)
    .heightOfString(noticeText, { width: contentW - 28, lineGap: 2 });
  const noticeBoxH = Math.max(66, noticeTextH + 40);

  if (y + noticeBoxH < doc.page.height - 70) {
    doc.roundedRect(48, y, contentW, noticeBoxH, 8).fillAndStroke("#ffffff", BRAND.line);
    doc
      .font("Helvetica-Bold")
      .fontSize(8.5)
      .fillColor(BRAND.ink)
      .text("VERIFICATION & RECORD NOTICE", 62, y + 13);
    doc
      .font("Helvetica")
      .fontSize(8.2)
      .fillColor(BRAND.muted)
      .text(noticeText, 62, y + 27, { width: contentW - 28, lineGap: 2 });
  }

  drawFooter(
    doc,
    `Fundora  |  Ref ${receiptNo}  |  Record ID ${pdfSafe(transaction._id)}`,
    "Page 1 of 1"
  );
}

function renderAnalyticsReportPDF(
  doc,
  { scope, summary, categoryBreakdown, monthlySeries, topCampaigns, user }
) {
  const pageW = doc.page.width;
  const contentW = pageW - 96;
  const isPlatform = scope === "platform";

  drawHeaderBand(doc, {
    label: isPlatform ? "PLATFORM FINANCIAL REPORT" : "CREATOR PERFORMANCE REPORT",
    subtitle: isPlatform
      ? "Aggregated campaign funding & contribution summary"
      : "Funding performance scoped to your campaigns",
    rightTop: formatIST(new Date(), false),
    rightBottom: `Prepared for ${pdfSafe(user?.username || "Account Holder")}`,
  });

  let y = 136;

  // 4-Card KPI Strip
  const kpiGap = 10;
  const kpiW = (contentW - kpiGap * 3) / 4;
  const kpis = [
    { label: "TOTAL RAISED", value: formatINR(summary.totalRaised, 0), sub: `Goal ${formatINR(summary.totalGoal, 0)}` },
    { label: "AVG PLEDGE", value: formatINR(summary.avgPledge, 0), sub: `${summary.totalTransactions} completed txns` },
    { label: "UNIQUE BACKERS", value: String(summary.uniqueSupporters || 0), sub: "Distinct accounts" },
    { label: "CAMPAIGNS", value: String(summary.totalCampaigns || 0), sub: `${summary.activeCampaigns} active | ${summary.completedCampaigns} done` },
  ];

  kpis.forEach((kpi, idx) => {
    const x = 48 + idx * (kpiW + kpiGap);
    doc.roundedRect(x, y, kpiW, 70, 7).fillAndStroke(BRAND.surface, BRAND.line);
    doc.font("Helvetica-Bold").fontSize(7).fillColor(BRAND.muted).text(kpi.label, x + 10, y + 12, { width: kpiW - 20 });
    doc
      .font("Helvetica-Bold")
      .fontSize(idx < 2 ? 12.5 : 16)
      .fillColor(idx === 0 ? BRAND.forestMid : BRAND.ink)
      .text(pdfSafe(kpi.value), x + 10, y + 26, { width: kpiW - 20, ellipsis: true });
    doc.font("Helvetica").fontSize(7.2).fillColor(BRAND.muted).text(pdfSafe(kpi.sub), x + 10, y + 50, { width: kpiW - 20, ellipsis: true });
  });

  y += 94;

  // Monthly Funding Vector Bar Chart
  doc.font("Helvetica-Bold").fontSize(9.5).fillColor(BRAND.ink).text("MONTHLY FUNDING TREND (LAST 6 MONTHS)", 48, y);
  y += 14;

  const chartH = 128;
  doc.roundedRect(48, y, contentW, chartH, 8).fillAndStroke("#ffffff", BRAND.line);

  const series = Array.isArray(monthlySeries) ? monthlySeries : [];
  const maxMonth = Math.max(...series.map((m) => Number(m.amount) || 0), 1);
  const slotW = (contentW - 36) / Math.max(series.length, 1);

  series.forEach((m, idx) => {
    const amt = Number(m.amount) || 0;
    const barW = Math.min(44, slotW - 18);
    const slotX = 66 + idx * slotW;
    const barX = slotX + (slotW - barW) / 2;
    const maxBarH = 74;
    const barH = amt > 0 ? Math.max((amt / maxMonth) * maxBarH, 4) : 2;
    const barY = y + 96 - barH;

    doc.roundedRect(barX, barY, barW, barH, 3).fill(amt > 0 ? BRAND.emerald : BRAND.line);

    doc
      .font("Helvetica-Bold")
      .fontSize(7)
      .fillColor(BRAND.body)
      .text(pdfSafe(amt >= 1000 ? `${(amt / 1000).toFixed(amt >= 10000 ? 0 : 1)}k` : String(amt)), slotX, barY - 12, {
        width: slotW,
        align: "center",
      });

    doc
      .font("Helvetica")
      .fontSize(7.5)
      .fillColor(BRAND.muted)
      .text(pdfSafe(m.month), slotX, y + 104, { width: slotW, align: "center" });
  });

  y += chartH + 24;

  // Funding by Category
  doc.font("Helvetica-Bold").fontSize(9.5).fillColor(BRAND.ink).text("FUNDING BY CATEGORY", 48, y);
  y += 14;

  const cats = Array.isArray(categoryBreakdown) ? categoryBreakdown.slice(0, 7) : [];
  const totalRaisedSafe = Math.max(Number(summary.totalRaised) || 0, 1);
  const catCardH = Math.max(44, cats.length * 26 + 20);
  doc.roundedRect(48, y, contentW, catCardH, 8).fillAndStroke("#ffffff", BRAND.line);

  if (cats.length === 0) {
    doc.font("Helvetica").fontSize(9).fillColor(BRAND.muted).text("No campaign categories recorded yet.", 64, y + 16);
  } else {
    cats.forEach((cat, idx) => {
      const ry = y + 14 + idx * 26;
      const pct = Math.min(Math.round(((Number(cat.raised) || 0) / totalRaisedSafe) * 100), 100);
      doc.font("Helvetica-Bold").fontSize(8.5).fillColor(BRAND.ink).text(`${pdfSafe(cat.category)} (${cat.count})`, 62, ry + 2, { width: 120, ellipsis: true });
      doc.roundedRect(190, ry + 4, 185, 8, 4).fill(BRAND.surface);
      if (pct > 0) {
        doc.roundedRect(190, ry + 4, Math.max((pct / 100) * 185, 6), 8, 4).fill(BRAND.emerald);
      }
      doc.font("Helvetica-Bold").fontSize(8).fillColor(BRAND.body).text(`${formatINR(cat.raised, 0)}  (${pct}%)`, 385, ry + 2, {
        width: contentW - 350,
        align: "right",
      });
    });
  }

  y += catCardH + 24;

  // Top Campaigns Table
  if (y > doc.page.height - 200) {
    drawFooter(doc, `Fundora Analytics Report  |  Generated ${formatIST(new Date())}`, "Page 1 of 2");
    doc.addPage();
    y = 48;
  }

  doc.font("Helvetica-Bold").fontSize(9.5).fillColor(BRAND.ink).text("TOP CAMPAIGNS BY FUNDS RAISED", 48, y);
  y += 14;

  doc.roundedRect(48, y, contentW, 24, 4).fill(BRAND.forest);
  doc.font("Helvetica-Bold").fontSize(7.8).fillColor("#ffffff");
  doc.text("CAMPAIGN", 58, y + 8, { width: 195 });
  doc.text("CATEGORY", 258, y + 8, { width: 72 });
  doc.text("STATUS", 332, y + 8, { width: 58 });
  doc.text("RAISED", 392, y + 8, { width: 76, align: "right" });
  doc.text("PROGRESS", 472, y + 8, { width: 64, align: "right" });
  y += 24;

  const top = Array.isArray(topCampaigns) ? topCampaigns.slice(0, 6) : [];
  if (top.length === 0) {
    doc.rect(48, y, contentW, 34).fillAndStroke("#ffffff", BRAND.line);
    doc.font("Helvetica").fontSize(8.5).fillColor(BRAND.muted).text("No campaigns available.", 58, y + 12);
    y += 34;
  } else {
    top.forEach((c, idx) => {
      const pct = c.goalAmount > 0 ? Math.min(Math.round((c.raisedAmount / c.goalAmount) * 100), 100) : 0;
      doc.rect(48, y, contentW, 28).fillAndStroke(idx % 2 === 1 ? BRAND.surface : "#ffffff", BRAND.line);
      doc.font("Helvetica-Bold").fontSize(8.2).fillColor(BRAND.ink).text(pdfSafe(c.title), 58, y + 9, { width: 194, ellipsis: true });
      doc.font("Helvetica").fontSize(8).fillColor(BRAND.body).text(pdfSafe(c.category || "General"), 258, y + 9, { width: 72, ellipsis: true });
      doc.font("Helvetica").fontSize(8).fillColor(c.status === "active" ? BRAND.forestMid : BRAND.muted).text(pdfSafe(c.status || "—"), 332, y + 9, { width: 58 });
      doc.font("Helvetica-Bold").fontSize(8).fillColor(BRAND.ink).text(formatINR(c.raisedAmount, 0), 392, y + 9, { width: 76, align: "right" });
      doc.font("Helvetica-Bold").fontSize(8).fillColor(BRAND.forestMid).text(`${pct}%`, 472, y + 9, { width: 64, align: "right" });
      y += 28;
    });
  }

  drawFooter(
    doc,
    `Fundora  |  Confidential ${isPlatform ? "Platform" : "Creator"} Summary  |  Generated ${formatIST(new Date())}`,
    doc.bufferedPageRange().count > 1 ? `Page ${doc.bufferedPageRange().count} of ${doc.bufferedPageRange().count}` : "Page 1 of 1"
  );
}

module.exports = {
  pdfSafe,
  formatINR,
  formatIST,
  buildReceiptNumber,
  numberToWordsINR,
  csvEscape,
  buildCsvBuffer,
  dateStamp,
  renderContributionReceiptPDF,
  renderAnalyticsReportPDF,
};

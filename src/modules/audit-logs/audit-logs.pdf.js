const PDFDocument = require('pdfkit');
const { formatDateComponents } = require('./audit-logs.validation');

const PAGE_MARGIN = { top: 34, bottom: 42, left: 34, right: 34 };
const FOOTER_RESERVE = 24;
const CELL_PAD_X = 5;
const CELL_PAD_Y = 4;
const TABLE_HEADER_HEIGHT = 22;
const MIN_ROW_HEIGHT = 18;
const MAX_ROW_HEIGHT = 56;

const COLORS = Object.freeze({
    brandDark: '#2C1810',
    brandMuted: '#6B5B53',
    headerBg: '#2C1810',
    headerText: '#FFFFFF',
    metaBg: '#F8F6F4',
    metaBorder: '#E5DFDA',
    warnBg: '#FEF3C7',
    warnBorder: '#D97706',
    warnText: '#92400E',
    rowAlt: '#F9FAFB',
    rowBorder: '#E5E7EB',
    textPrimary: '#1F2937',
    textMuted: '#6B7280'
});

const sanitizePdfText = (value, maxLen = 200, fallback = '-') => {
    if (value === null || value === undefined) {
        return fallback;
    }
    // Strip ASCII control characters and collapse whitespace
    const cleaned = String(value)
        .replace(/[\x00-\x1F\x7F]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    if (!cleaned) {
        return fallback;
    }
    if (cleaned.length <= maxLen) {
        return cleaned;
    }
    return `${cleaned.slice(0, Math.max(0, maxLen - 3))}...`;
};

const formatTimestamp = (value) => {
    if (!value) {
        return '-';
    }
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) {
            return '-';
        }
        return formatDateComponents({
            year: value.getFullYear(),
            month: value.getMonth() + 1,
            day: value.getDate(),
            hours: value.getHours(),
            minutes: value.getMinutes(),
            seconds: value.getSeconds()
        }).formatted;
    }
    const raw = String(value).trim();
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
        const parsed = new Date(raw);
        if (!Number.isNaN(parsed.getTime())) {
            return formatTimestamp(parsed);
        }
    }
    const isoLike = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(raw);
    if (isoLike) {
        return `${isoLike[1]} ${isoLike[2]}`;
    }
    return sanitizePdfText(raw, 32, '-');
};

const formatDetailsSummary = (details, maxLen = 180) => {
    if (details === null || details === undefined || details === '') {
        return '-';
    }

    let parsed = details;
    if (typeof details === 'string') {
        const trimmed = details.trim();
        if (!trimmed) {
            return '-';
        }
        if (trimmed.length <= 10000 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
            try {
                parsed = JSON.parse(trimmed);
            } catch (_) {
                return sanitizePdfText(trimmed.slice(0, maxLen + 32), maxLen, '-');
            }
        } else {
            return sanitizePdfText(trimmed.slice(0, maxLen + 32), maxLen, '-');
        }
    }

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const parts = [];
        let accLen = 0;
        for (const [key, val] of Object.entries(parsed)) {
            let renderedVal;
            if (val === null || val === undefined) {
                renderedVal = 'null';
            } else if (typeof val === 'object') {
                try {
                    const serialized = JSON.stringify(val);
                    renderedVal = typeof serialized === 'string' ? serialized : '[object]';
                } catch (_) {
                    renderedVal = '[object]';
                }
            } else {
                renderedVal = String(val);
            }
            const chunk = `${key}=${sanitizePdfText(renderedVal.slice(0, 120), 80, '')}`;
            parts.push(chunk);
            accLen += chunk.length + 3;
            if (accLen >= maxLen + 20) {
                break;
            }
        }
        return sanitizePdfText(parts.join(' | '), maxLen, '-');
    }

    try {
        const serialized = JSON.stringify(parsed);
        if (typeof serialized === 'string') {
            return sanitizePdfText(serialized.slice(0, maxLen + 32), maxLen, '-');
        }
        return '-';
    } catch (_) {
        return sanitizePdfText(String(parsed).slice(0, maxLen + 32), maxLen, '-');
    }
};

const formatAppliedFilters = (filters = {}) => {
    const items = [];
    if (filters.userId) items.push(`User ID: ${sanitizePdfText(filters.userId, 20)}`);
    if (filters.action) items.push(`Action: ${sanitizePdfText(filters.action, 50)}`);
    if (filters.tableName) items.push(`Table: ${sanitizePdfText(filters.tableName, 50)}`);
    if (filters.search) items.push(`Search: "${sanitizePdfText(filters.search, 50)}"`);
    return items.length > 0 ? items.join('  |  ') : 'None';
};

const formatExportedBy = (exportedBy) => {
    if (!exportedBy) {
        return 'System';
    }
    const name = sanitizePdfText(exportedBy.name, 60, '');
    const email = sanitizePdfText(exportedBy.email, 80, '');
    if (name && email) {
        return `${name} (${email})`;
    }
    return name || email || (exportedBy.id ? `User #${exportedBy.id}` : 'System');
};

const buildColumns = (contentWidth) => {
    const fixed = [
        { key: 'id', label: 'ID', width: 44, align: 'left' },
        { key: 'createdAt', label: 'Date / Time', width: 102, align: 'left' },
        { key: 'user', label: 'User', width: 118, align: 'left' },
        { key: 'action', label: 'Action', width: 114, align: 'left' },
        { key: 'target', label: 'Table / Record', width: 96, align: 'left' },
        { key: 'ip', label: 'IP Address', width: 80, align: 'left' }
    ];
    const used = fixed.reduce((sum, col) => sum + col.width, 0);
    const detailsWidth = Math.max(140, contentWidth - used);
    return [
        ...fixed,
        { key: 'details', label: 'Details', width: detailsWidth, align: 'left' }
    ];
};

const buildRowCells = (log) => {
    const userName = sanitizePdfText(log.user_name, 48, '');
    const userRole = sanitizePdfText(log.user_role, 16, '');
    let userDisplay = 'System';
    if (userName) {
        userDisplay = userRole ? `${userName} (${userRole})` : userName;
    } else if (log.user_id) {
        userDisplay = `User #${log.user_id}`;
    }

    const tableName = sanitizePdfText(log.table_name, 40, '-');
    const cleanRecordId = sanitizePdfText(log.record_id, 20, '');
    const recordSuffix = cleanRecordId ? ` #${cleanRecordId}` : '';

    return {
        id: sanitizePdfText(log.id, 12, '-'),
        createdAt: formatTimestamp(log.created_at),
        user: sanitizePdfText(userDisplay, 64, 'System'),
        action: sanitizePdfText(log.action, 60, '-'),
        target: sanitizePdfText(`${tableName}${recordSuffix}`, 60, '-'),
        ip: sanitizePdfText(log.ip_address, 45, '-'),
        details: formatDetailsSummary(log.details, 180)
    };
};

// Bounded single-line helper: supplies height in (1x, 2x) lineHeight so PDFKit's
// LineWrapper truncates line 1 with an ellipsis instead of wrapping/overlapping.
const drawSingleLineText = (doc, text, x, y, width, options = {}) => {
    doc.text(text, x, y, {
        width,
        height: doc.currentLineHeight(true) + 1,
        ellipsis: true,
        ...options
    });
};

const drawTableHeader = (doc, columns, startX, y, contentWidth) => {
    doc.save();
    doc.rect(startX, y, contentWidth, TABLE_HEADER_HEIGHT).fill(COLORS.headerBg);
    doc.font('Helvetica-Bold').fontSize(8).fillColor(COLORS.headerText);

    let x = startX;
    for (const col of columns) {
        drawSingleLineText(doc, col.label, x + CELL_PAD_X, y + 6, col.width - CELL_PAD_X * 2, {
            align: col.align
        });
        x += col.width;
    }
    doc.restore();
    return y + TABLE_HEADER_HEIGHT;
};

const drawContinuationHeader = (doc, startX, y, contentWidth, shopName, periodLabel, startDate, endDate) => {
    doc.save();
    doc.font('Helvetica-Bold').fontSize(10).fillColor(COLORS.brandDark);
    drawSingleLineText(doc, `${shopName} — System Audit Logs Report (Continued)`, startX, y, contentWidth * 0.6);
    doc.font('Helvetica').fontSize(8).fillColor(COLORS.brandMuted);
    drawSingleLineText(doc, `${periodLabel}: ${startDate} to ${endDate}`, startX + contentWidth * 0.6, y + 1, contentWidth * 0.4, {
        align: 'right'
    });
    doc.restore();
    return y + 16;
};

const buildAuditLogsPdfBuffer = ({
    logs = [],
    totalCount = 0,
    exportedCount,
    truncated = false,
    maxRows = 5000,
    period = '',
    periodLabel = '',
    startDate = '',
    endDate = '',
    filters = {},
    exportedBy = null,
    shopSettings = null,
    generatedAt = new Date()
} = {}) =>
    new Promise((resolve, reject) => {
        const safeLogs = Array.isArray(logs) ? logs : [];
        const resolvedExportedCount = exportedCount !== undefined ? exportedCount : safeLogs.length;

        const doc = new PDFDocument({
            size: 'A4',
            layout: 'landscape',
            margins: { ...PAGE_MARGIN },
            bufferPages: true,
            autoFirstPage: true,
            info: {
                Title: 'System Audit Logs Report',
                Author: sanitizePdfText(shopSettings?.shop_name, 80, 'Coffee Shop'),
                Subject: `Audit Logs Export (${sanitizePdfText(periodLabel || period, 40, 'Report')})`
            }
        });

        const chunks = [];
        doc.on('data', (chunk) => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        (async () => {
            try {
                const startX = PAGE_MARGIN.left;
                const contentWidth = doc.page.width - PAGE_MARGIN.left - PAGE_MARGIN.right;
                const bottomLimit = doc.page.height - PAGE_MARGIN.bottom - FOOTER_RESERVE;
                const columns = buildColumns(contentWidth);

                const shopName = sanitizePdfText(shopSettings?.shop_name, 80, 'Coffee Shop');
                const contactParts = [];
                const address = sanitizePdfText(shopSettings?.address, 120, '');
                const phone = sanitizePdfText(shopSettings?.phone, 40, '');
                if (address) contactParts.push(address);
                if (phone) contactParts.push(`Tel: ${phone}`);
                const contactLine = contactParts.join('  |  ');

                const resolvedLabel = sanitizePdfText(periodLabel || period, 40, 'Report');
                const resolvedStart = sanitizePdfText(startDate, 32, '-');
                const resolvedEnd = sanitizePdfText(endDate, 32, '-');

                // 1. Report Header
                let currentY = PAGE_MARGIN.top;
                doc.font('Helvetica-Bold').fontSize(16).fillColor(COLORS.brandDark);
                drawSingleLineText(doc, shopName, startX, currentY, contentWidth * 0.58);

                doc.font('Helvetica-Bold').fontSize(13).fillColor(COLORS.textPrimary);
                drawSingleLineText(doc, 'System Audit Logs Report', startX + contentWidth * 0.6, currentY + 2, contentWidth * 0.4, {
                    align: 'right'
                });
                currentY += 20;

                if (contactLine) {
                    doc.font('Helvetica').fontSize(8.5).fillColor(COLORS.brandMuted);
                    drawSingleLineText(doc, contactLine, startX, currentY, contentWidth);
                    currentY += 14;
                }

                // 2. Metadata Summary Box
                const metaBoxHeight = 46;
                doc.save();
                doc.roundedRect(startX, currentY, contentWidth, metaBoxHeight, 4)
                    .fillAndStroke(COLORS.metaBg, COLORS.metaBorder);
                doc.restore();

                const leftColX = startX + 10;
                const rightColX = startX + contentWidth * 0.52;
                const colWidthLeft = contentWidth * 0.48 - 10;
                const colWidthRight = contentWidth * 0.48 - 20;

                const drawMetaField = (label, value, x, y, maxWidth) => {
                    doc.font('Helvetica-Bold').fontSize(8).fillColor(COLORS.textPrimary);
                    const labelWidth = doc.widthOfString(label);
                    doc.text(label, x, y, { lineBreak: false });
                    doc.font('Helvetica').fontSize(8).fillColor(COLORS.textPrimary);
                    drawSingleLineText(doc, value, x + labelWidth, y, Math.max(20, maxWidth - labelWidth));
                };

                drawMetaField('Period: ', `${resolvedLabel} (${resolvedStart} to ${resolvedEnd})`, leftColX, currentY + 8, colWidthLeft);
                drawMetaField('Generated: ', formatTimestamp(generatedAt), rightColX, currentY + 8, colWidthRight);
                drawMetaField('Exported By: ', formatExportedBy(exportedBy), leftColX, currentY + 20, colWidthLeft);
                drawMetaField('Records: ', `Showing ${resolvedExportedCount} of ${totalCount} matching record(s)`, rightColX, currentY + 20, colWidthRight);
                drawMetaField('Filters: ', formatAppliedFilters(filters), leftColX, currentY + 32, contentWidth - 20);

                currentY += metaBoxHeight + 10;

                // 3. Truncation Warning Banner (if capped at MAX_EXPORT_ROWS)
                if (truncated) {
                    const warnHeight = 24;
                    doc.save();
                    doc.roundedRect(startX, currentY, contentWidth, warnHeight, 4)
                        .fillAndStroke(COLORS.warnBg, COLORS.warnBorder);
                    doc.font('Helvetica-Bold').fontSize(8).fillColor(COLORS.warnText);
                    drawSingleLineText(
                        doc,
                        `Notice: Results truncated to the newest ${resolvedExportedCount} of ${totalCount} matching audit logs (cap: ${maxRows}). Narrow the date range or apply filters to export all records.`,
                        startX + 10,
                        currentY + 7,
                        contentWidth - 20
                    );
                    doc.restore();
                    currentY += warnHeight + 8;
                }

                // 4. Data Table
                currentY = drawTableHeader(doc, columns, startX, currentY, contentWidth);

                if (safeLogs.length === 0) {
                    const emptyHeight = 36;
                    doc.save();
                    doc.rect(startX, currentY, contentWidth, emptyHeight)
                        .fillAndStroke('#FFFFFF', COLORS.rowBorder);
                    doc.font('Helvetica-Oblique').fontSize(9.5).fillColor(COLORS.textMuted);
                    drawSingleLineText(doc, 'No audit logs found for the selected period.', startX, currentY + 12, contentWidth, {
                        align: 'center'
                    });
                    doc.restore();
                } else {
                    doc.font('Helvetica').fontSize(7.5);
                    for (let rowIndex = 0; rowIndex < safeLogs.length; rowIndex++) {
                        // Yield periodically so large (up to 5,000-row) exports do not block live POS traffic
                        if (rowIndex > 0 && rowIndex % 200 === 0) {
                            await new Promise((r) => setImmediate(r));
                        }

                        const cells = buildRowCells(safeLogs[rowIndex]);

                        // Measure needed row height across all columns
                        let maxCellTextHeight = 10;
                        for (const col of columns) {
                            const textHeight = doc.heightOfString(cells[col.key], {
                                width: col.width - CELL_PAD_X * 2
                            });
                            if (textHeight > maxCellTextHeight) {
                                maxCellTextHeight = textHeight;
                            }
                        }

                        const rowHeight = Math.max(
                            MIN_ROW_HEIGHT,
                            Math.min(MAX_ROW_HEIGHT, Math.ceil(maxCellTextHeight) + CELL_PAD_Y * 2)
                        );

                        // Break to new page before drawing row if it would collide with footer
                        if (currentY + rowHeight > bottomLimit) {
                            doc.addPage();
                            currentY = PAGE_MARGIN.top;
                            currentY = drawContinuationHeader(
                                doc,
                                startX,
                                currentY,
                                contentWidth,
                                shopName,
                                resolvedLabel,
                                resolvedStart,
                                resolvedEnd
                            );
                            currentY = drawTableHeader(doc, columns, startX, currentY, contentWidth);
                            doc.font('Helvetica').fontSize(7.5);
                        }

                        // Alternating background & bottom row divider
                        if (rowIndex % 2 === 1) {
                            doc.save();
                            doc.rect(startX, currentY, contentWidth, rowHeight).fill(COLORS.rowAlt);
                            doc.restore();
                        }

                        doc.save();
                        doc.moveTo(startX, currentY + rowHeight)
                            .lineTo(startX + contentWidth, currentY + rowHeight)
                            .lineWidth(0.5)
                            .strokeColor(COLORS.rowBorder)
                            .stroke();
                        doc.restore();

                        doc.font('Helvetica').fontSize(7.5).fillColor(COLORS.textPrimary);
                        let x = startX;
                        for (const col of columns) {
                            doc.text(cells[col.key], x + CELL_PAD_X, currentY + CELL_PAD_Y, {
                                width: col.width - CELL_PAD_X * 2,
                                height: rowHeight - CELL_PAD_Y * 2,
                                align: col.align,
                                ellipsis: true
                            });
                            x += col.width;
                        }

                        currentY += rowHeight;
                    }
                }

                // 5. Footers on all pages ("Page X of Y")
                const range = doc.bufferedPageRange();
                for (let i = 0; i < range.count; i++) {
                    doc.switchToPage(range.start + i);
                    const savedBottomMargin = doc.page.margins.bottom;
                    doc.page.margins.bottom = 0;

                    const footerY = doc.page.height - 26;
                    doc.save();
                    doc.moveTo(startX, footerY - 6)
                        .lineTo(startX + contentWidth, footerY - 6)
                        .lineWidth(0.5)
                        .strokeColor(COLORS.rowBorder)
                        .stroke();

                    doc.font('Helvetica').fontSize(7.5).fillColor(COLORS.textMuted);
                    drawSingleLineText(doc, `${shopName} — Confidential System Audit Trail`, startX, footerY, contentWidth * 0.6);
                    drawSingleLineText(doc, `Page ${i + 1} of ${range.count}`, startX + contentWidth * 0.6, footerY, contentWidth * 0.4, {
                        align: 'right'
                    });
                    doc.restore();

                    doc.page.margins.bottom = savedBottomMargin;
                }

                doc.end();
            } catch (err) {
                doc.destroy();
                reject(err);
            }
        })();
    });

module.exports = {
    buildAuditLogsPdfBuffer,
    sanitizePdfText,
    formatTimestamp,
    formatDetailsSummary
};

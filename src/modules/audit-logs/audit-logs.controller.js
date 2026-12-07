const auditLogsService = require('./audit-logs.service');

const getAllAuditLogs = async (req, res, next) => {
    try {
        const result = await auditLogsService.getAllAuditLogs(req.query);
        res.status(200).json({
            success: true,
            message: 'Audit logs retrieved successfully',
            data: result.logs,
            pagination: result.pagination
        });
    } catch (error) {
        next(error);
    }
};

const getAuditLogById = async (req, res, next) => {
    try {
        const log = await auditLogsService.getAuditLogById(req.params.id);
        res.status(200).json({
            success: true,
            message: 'Audit log retrieved successfully',
            data: log
        });
    } catch (error) {
        next(error);
    }
};

const sanitizeDownloadFilename = (rawName, fallback = 'audit-logs.pdf') => {
    const cleaned = String(rawName || '')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/\.{2,}/g, '_')
        .replace(/^[._-]+/, '');
    if (!cleaned) {
        return fallback;
    }
    return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned}.pdf`;
};

const exportAuditLogsPdf = async (req, res, next) => {
    try {
        const result = await auditLogsService.exportAuditLogsPdf({
            query: req.query,
            exportedBy: req.user || null,
            ipAddress: req.ip || null
        });

        const safeFilename = sanitizeDownloadFilename(result.filename);

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
        res.setHeader('Content-Length', result.buffer.length);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
            'Access-Control-Expose-Headers',
            'Content-Disposition, X-Audit-Export-Total, X-Audit-Export-Count, X-Audit-Export-Truncated'
        );
        res.setHeader('X-Audit-Export-Total', String(result.totalCount));
        res.setHeader('X-Audit-Export-Count', String(result.exportedCount));
        res.setHeader('X-Audit-Export-Truncated', String(Boolean(result.truncated)));

        res.status(200).send(result.buffer);
    } catch (error) {
        next(error);
    }
};

module.exports = {
    getAllAuditLogs,
    getAuditLogById,
    exportAuditLogsPdf
};

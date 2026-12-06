const { connection: pool } = require('../../config/db.config');
const ApiError = require('../../utils/api-error');
const { isFkConstraintError } = require('../../utils/db-error.util');

const findAllCategories = async ({ isActive, search } = {}) => {
    let sql = `
        SELECT 
            c.id, 
            c.name, 
            c.sort_order, 
            c.is_active, 
            c.created_at, 
            c.updated_at,
            COUNT(p.id) AS total_products
        FROM categories c
        LEFT JOIN products p ON p.category_id = c.id
        WHERE 1=1
    `;
    const params = [];

    if (isActive !== undefined && isActive !== null && isActive !== '') {
        const activeVal = (isActive === true || isActive === 'true' || isActive === 1 || isActive === '1') ? 1 : 0;
        sql += ` AND c.is_active = ?`;
        params.push(activeVal);
    }

    if (search && search.trim()) {
        sql += ` AND c.name LIKE ?`;
        params.push(`%${search.trim()}%`);
    }

    sql += ` GROUP BY c.id ORDER BY c.sort_order ASC, c.id ASC`;
    const [rows] = await pool.query(sql, params);
    return rows.map((c) => ({
        ...c,
        is_active: Boolean(c.is_active),
        total_products: Number(c.total_products || 0)
    }));
};

const findCategoryByName = async (name) => {
    const [rows] = await pool.query(
        `SELECT id, name, sort_order, is_active, created_at, updated_at 
         FROM categories 
         WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) 
         LIMIT 1`,
        [name]
    );
    if (!rows[0]) return null;
    return {
        ...rows[0],
        is_active: Boolean(rows[0].is_active)
    };
};

const findCategoryByNameExcludeId = async (name, excludeId) => {
    const [rows] = await pool.query(
        `SELECT id, name, sort_order, is_active, created_at, updated_at 
         FROM categories 
         WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id != ? 
         LIMIT 1`,
        [name, excludeId]
    );
    if (!rows[0]) return null;
    return {
        ...rows[0],
        is_active: Boolean(rows[0].is_active)
    };
};

const findCategoryById = async (id) => {
    const [rows] = await pool.query(
        `SELECT 
            c.id, 
            c.name, 
            c.sort_order, 
            c.is_active, 
            c.created_at, 
            c.updated_at,
            COUNT(p.id) AS total_products
         FROM categories c
         LEFT JOIN products p ON p.category_id = c.id
         WHERE c.id = ? 
         GROUP BY c.id
         LIMIT 1`,
        [id]
    );
    if (!rows[0]) return null;
    return {
        ...rows[0],
        is_active: Boolean(rows[0].is_active),
        total_products: Number(rows[0].total_products || 0)
    };
};

const countProductsByCategoryId = async (categoryId) => {
    const [rows] = await pool.query(
        'SELECT COUNT(*) AS total FROM products WHERE category_id = ?',
        [categoryId]
    );
    return rows[0].total;
};

const insertCategory = async ({ name, sort_order = 0, is_active = true }) => {
    const [result] = await pool.query(
        `INSERT INTO categories (name, sort_order, is_active) 
         VALUES (?, ?, ?)`,
        [name.trim(), sort_order, is_active ? 1 : 0]
    );
    return await findCategoryById(result.insertId);
};

const updateCategoryById = async (id, updateData = {}) => {
    const allowedFields = ['name', 'sort_order', 'is_active'];
    const fields = [];
    const values = [];

    for (const key of allowedFields) {
        if (updateData[key] !== undefined) {
            fields.push(`${key} = ?`);
            if (key === 'is_active') {
                values.push(updateData[key] ? 1 : 0);
            } else if (key === 'name') {
                values.push(updateData[key].trim());
            } else {
                values.push(updateData[key]);
            }
        }
    }

    if (fields.length === 0) {
        return await findCategoryById(id);
    }

    values.push(id);
    const sql = `UPDATE categories SET ${fields.join(', ')} WHERE id = ?`;
    await pool.query(sql, values);

    return await findCategoryById(id);
};

const deleteCategoryById = async (id) => {
    const connection = await pool.getConnection();
    let txStarted = false;
    let removedImages = [];
    try {
        await connection.beginTransaction();
        txStarted = true;

        const [catRows] = await connection.query(
            'SELECT id FROM categories WHERE id = ? LIMIT 1 FOR UPDATE',
            [id]
        );
        if (catRows.length === 0) {
            await connection.rollback();
            txStarted = false;
            return { deleted: false, removedImages: [] };
        }

        const usedInOrders = await isCategoryUsedInOrders(id, connection);
        if (usedInOrders) {
            throw ApiError.conflict(
                'Cannot delete category because its products have existing order history. Please deactivate the category instead.'
            );
        }

        const [products] = await connection.query(
            'SELECT id, image FROM products WHERE category_id = ? ORDER BY id ASC FOR UPDATE',
            [id]
        );
        removedImages = products.map((p) => p.image).filter(Boolean);

        if (products.length > 0) {
            const productIds = products.map((p) => p.id);
            await connection.query(
                `DELETE r FROM recipes r
                 JOIN product_variants pv ON pv.id = r.variant_id
                 WHERE pv.product_id IN (?)`,
                [productIds]
            );
            await connection.query(
                'DELETE FROM product_variants WHERE product_id IN (?)',
                [productIds]
            );
            await connection.query(
                'DELETE FROM products WHERE category_id = ?',
                [id]
            );
        }

        const [result] = await connection.query('DELETE FROM categories WHERE id = ?', [id]);
        await connection.commit();
        return {
            deleted: result.affectedRows > 0,
            removedImages
        };
    } catch (error) {
        if (txStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback deleteCategoryById transaction:', rollbackError.message);
            }
        }
        if (isFkConstraintError(error)) {
            throw ApiError.conflict(
                'Cannot delete category because its products have existing order history. Please deactivate the category instead.'
            );
        }
        throw error;
    } finally {
        connection.release();
    }
};

// ==========================================
// PRODUCTS
// ==========================================

const findProducts = async ({ categoryId, productType, isActive, search, limit, offset }) => {
    let sql = `
        SELECT 
            p.id,
            p.category_id,
            c.name AS category_name,
            p.name,
            p.product_type,
            p.description,
            p.image,
            p.is_active,
            p.created_at,
            p.updated_at,
            COALESCE(
                (
                    SELECT JSON_ARRAYAGG(
                        JSON_OBJECT(
                            'id', pv.id,
                            'product_id', pv.product_id,
                            'name', pv.name,
                            'size', pv.size,
                            'temperature', pv.temperature,
                            'price', pv.price,
                            'is_active', pv.is_active
                        )
                    )
                    FROM product_variants pv
                    WHERE pv.product_id = p.id
                ),
                JSON_ARRAY()
            ) AS variants
        FROM products p
        JOIN categories c ON c.id = p.category_id
        WHERE 1=1
    `;
    const params = [];

    if (categoryId) {
        sql += ` AND p.category_id = ?`;
        params.push(categoryId);
    }
    if (productType) {
        sql += ` AND p.product_type = ?`;
        params.push(productType);
    }
    if (isActive !== undefined && isActive !== null && isActive !== '') {
        const activeVal = (isActive === true || isActive === 'true' || isActive === 1 || isActive === '1') ? 1 : 0;
        sql += ` AND p.is_active = ?`;
        params.push(activeVal);
    }
    if (search && search.trim()) {
        sql += ` AND (p.name LIKE ? OR p.description LIKE ? OR c.name LIKE ?)`;
        const s = `%${search.trim()}%`;
        params.push(s, s, s);
    }

    sql += ` ORDER BY c.sort_order ASC, p.id ASC LIMIT ? OFFSET ?`;
    params.push(Number(limit), Number(offset));

    const [rows] = await pool.query(sql, params);
    rows.forEach((p) => {
        if (typeof p.variants === 'string') {
            try {
                p.variants = JSON.parse(p.variants);
            } catch (_) {
                p.variants = [];
            }
        }
        if (Array.isArray(p.variants)) {
            p.variants.sort((a, b) => a.id - b.id);
            p.variants = p.variants.map((v) => ({
                id: v.id,
                product_id: v.product_id,
                name: v.name,
                size: v.size || null,
                temperature: v.temperature || 'NONE',
                price: Number(v.price),
                is_active: Boolean(v.is_active)
            }));
        }
        p.is_active = Boolean(p.is_active);
    });
    return rows;
};

const countProducts = async ({ categoryId, productType, isActive, search }) => {
    let sql = `
        SELECT COUNT(*) AS total
        FROM products p
        JOIN categories c ON c.id = p.category_id
        WHERE 1=1
    `;
    const params = [];

    if (categoryId) {
        sql += ` AND p.category_id = ?`;
        params.push(categoryId);
    }
    if (productType) {
        sql += ` AND p.product_type = ?`;
        params.push(productType);
    }
    if (isActive !== undefined && isActive !== null && isActive !== '') {
        const activeVal = (isActive === true || isActive === 'true' || isActive === 1 || isActive === '1') ? 1 : 0;
        sql += ` AND p.is_active = ?`;
        params.push(activeVal);
    }
    if (search && search.trim()) {
        sql += ` AND (p.name LIKE ? OR p.description LIKE ? OR c.name LIKE ?)`;
        const s = `%${search.trim()}%`;
        params.push(s, s, s);
    }

    const [rows] = await pool.query(sql, params);
    return rows[0].total;
};

const findProductById = async (id) => {
    const sql = `
        SELECT 
            p.id,
            p.category_id,
            c.name AS category_name,
            p.name,
            p.product_type,
            p.description,
            p.image,
            p.is_active,
            p.created_at,
            p.updated_at,
            COALESCE(
                (
                    SELECT JSON_ARRAYAGG(
                        JSON_OBJECT(
                            'id', pv.id,
                            'product_id', pv.product_id,
                            'name', pv.name,
                            'size', pv.size,
                            'temperature', pv.temperature,
                            'price', pv.price,
                            'is_active', pv.is_active
                        )
                    )
                    FROM product_variants pv
                    WHERE pv.product_id = p.id
                ),
                JSON_ARRAY()
            ) AS variants
        FROM products p
        JOIN categories c ON c.id = p.category_id
        WHERE p.id = ?
        LIMIT 1
    `;
    const [rows] = await pool.query(sql, [id]);
    if (rows.length === 0) return null;

    const product = rows[0];
    if (typeof product.variants === 'string') {
        try {
            product.variants = JSON.parse(product.variants);
        } catch (_) {
            product.variants = [];
        }
    }
    if (Array.isArray(product.variants)) {
        product.variants.sort((a, b) => a.id - b.id);
        product.variants = product.variants.map((v) => ({
            id: v.id,
            product_id: v.product_id,
            name: v.name,
            size: v.size || null,
            temperature: v.temperature || 'NONE',
            price: Number(v.price),
            is_active: Boolean(v.is_active)
        }));
    }
    product.is_active = Boolean(product.is_active);
    return product;
};

const findProductByNameAndCategory = async (name, categoryId) => {
    const [rows] = await pool.query(
        `SELECT id, name, category_id 
         FROM products 
         WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND category_id = ? 
         LIMIT 1`,
        [name, categoryId]
    );
    return rows[0] || null;
};

const insertProduct = async ({
    category_id,
    name,
    product_type = 'DRINK',
    description = null,
    image = null,
    is_active = true
}, connection = null) => {
    const db = connection || pool;
    const [result] = await db.query(
        `INSERT INTO products (category_id, name, product_type, description, image, is_active)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [category_id, name.trim(), product_type, description, image, is_active ? 1 : 0]
    );
    return result.insertId;
};

const insertProductVariants = async (variantRows, connection = null) => {
    if (!variantRows || variantRows.length === 0) return 0;
    const db = connection || pool;
    const [result] = await db.query(
        `INSERT INTO product_variants (product_id, name, size, temperature, price, is_active)
         VALUES ?`,
        [variantRows]
    );
    return result.affectedRows;
};

const findProductByNameAndCategoryExcludeId = async (name, categoryId, excludeId) => {
    const [rows] = await pool.query(
        `SELECT id, name, category_id 
         FROM products 
         WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND category_id = ? AND id != ? 
         LIMIT 1`,
        [name, categoryId, excludeId]
    );
    return rows[0] || null;
};

const updateProductById = async (id, data = {}, connection = null) => {
    const allowedFields = ['category_id', 'name', 'product_type', 'description', 'image', 'is_active'];
    const fields = [];
    const params = [];

    for (const key of allowedFields) {
        if (data[key] !== undefined) {
            fields.push(`${key} = ?`);
            params.push(data[key]);
        }
    }

    if (fields.length === 0) return 0;

    params.push(id);
    const db = connection || pool;
    const sql = `UPDATE products SET ${fields.join(', ')} WHERE id = ?`;
    const [result] = await db.query(sql, params);
    return result.affectedRows;
};

const findVariantsByProductId = async (productId, connection = null) => {
    const db = connection || pool;
    const [rows] = await db.query(
        `SELECT id, product_id, name, size, temperature, price, is_active 
         FROM product_variants 
         WHERE product_id = ?`,
        [productId]
    );
    return rows;
};

const updateVariantById = async (id, data = {}, connection = null) => {
    const allowedFields = ['name', 'size', 'temperature', 'price', 'is_active'];
    const fields = [];
    const params = [];

    for (const key of allowedFields) {
        if (data[key] !== undefined) {
            fields.push(`${key} = ?`);
            params.push(data[key]);
        }
    }

    if (fields.length === 0) return 0;

    params.push(id);
    const db = connection || pool;
    const sql = `UPDATE product_variants SET ${fields.join(', ')} WHERE id = ?`;
    const [result] = await db.query(sql, params);
    return result.affectedRows;
};

const deleteVariantById = async (id, connection = null) => {
    const ownConnection = !connection;
    const db = connection || (await pool.getConnection());
    let txStarted = false;
    try {
        if (ownConnection) {
            await db.beginTransaction();
            txStarted = true;
        }

        const [variantRows] = await db.query(
            'SELECT id FROM product_variants WHERE id = ? LIMIT 1 FOR UPDATE',
            [id]
        );
        if (variantRows.length === 0) {
            if (ownConnection) {
                await db.rollback();
                txStarted = false;
            }
            return 0;
        }

        const usedInOrders = await isVariantUsedInOrders(id, db);
        if (usedInOrders) {
            throw ApiError.conflict(
                'Cannot delete variant because it has existing order history. Please deactivate the variant instead.'
            );
        }

        await db.query('DELETE FROM recipes WHERE variant_id = ?', [id]);
        const [result] = await db.query('DELETE FROM product_variants WHERE id = ?', [id]);

        if (ownConnection) {
            await db.commit();
        }
        return result.affectedRows;
    } catch (error) {
        if (ownConnection && txStarted) {
            try {
                await db.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback deleteVariantById transaction:', rollbackError.message);
            }
        }
        if (isFkConstraintError(error)) {
            throw ApiError.conflict(
                'Cannot delete variant because it has existing order history. Please deactivate the variant instead.'
            );
        }
        throw error;
    } finally {
        if (ownConnection) {
            db.release();
        }
    }
};

const isVariantUsedInOrders = async (variantId, connection = null) => {
    const db = connection || pool;
    const [rows] = await db.query(
        `SELECT 
            (SELECT COUNT(*) FROM order_items WHERE variant_id = ?) +
            (SELECT COUNT(*) FROM order_item_addons WHERE addon_variant_id = ?) AS total`,
        [variantId, variantId]
    );
    return Number(rows[0]?.total || 0) > 0;
};

const isVariantUsedInOpenOrders = async (variantId, connection = null) => {
    const db = connection || pool;
    const [rows] = await db.query(
        `SELECT
            (SELECT COUNT(*)
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             WHERE oi.variant_id = ? AND o.status = 'OPEN') +
            (SELECT COUNT(*)
             FROM order_item_addons oia
             JOIN order_items oi ON oi.id = oia.order_item_id
             JOIN orders o ON o.id = oi.order_id
             WHERE oia.addon_variant_id = ? AND o.status = 'OPEN') AS total`,
        [variantId, variantId]
    );
    return Number(rows[0]?.total || 0) > 0;
};

const deleteProductById = async (id, connection = null) => {
    const ownConnection = !connection;
    const db = connection || (await pool.getConnection());
    let txStarted = false;
    try {
        if (ownConnection) {
            await db.beginTransaction();
            txStarted = true;
        }

        const [productRows] = await db.query(
            'SELECT id FROM products WHERE id = ? LIMIT 1 FOR UPDATE',
            [id]
        );
        if (productRows.length === 0) {
            if (ownConnection) {
                await db.rollback();
                txStarted = false;
            }
            return false;
        }

        const usedInOrders = await isProductUsedInOrders(id, db);
        if (usedInOrders) {
            throw ApiError.conflict(
                'Cannot delete product because it has existing order history. Please deactivate the product instead.'
            );
        }

        await db.query(
            `DELETE r FROM recipes r
             JOIN product_variants pv ON pv.id = r.variant_id
             WHERE pv.product_id = ?`,
            [id]
        );
        await db.query('DELETE FROM product_variants WHERE product_id = ?', [id]);
        const [result] = await db.query('DELETE FROM products WHERE id = ?', [id]);

        if (ownConnection) {
            await db.commit();
        }
        return result.affectedRows > 0;
    } catch (error) {
        if (ownConnection && txStarted) {
            try {
                await db.rollback();
            } catch (rollbackError) {
                console.error('Failed to rollback deleteProductById transaction:', rollbackError.message);
            }
        }
        if (isFkConstraintError(error)) {
            throw ApiError.conflict(
                'Cannot delete product because it has existing order history. Please deactivate the product instead.'
            );
        }
        throw error;
    } finally {
        if (ownConnection) {
            db.release();
        }
    }
};

const isProductUsedInOrders = async (productId, connection = null) => {
    const db = connection || pool;
    const [rows] = await db.query(
        `SELECT 
            (SELECT COUNT(*) 
             FROM order_items oi 
             JOIN product_variants pv ON oi.variant_id = pv.id 
             WHERE pv.product_id = ?) +
            (SELECT COUNT(*) 
             FROM order_item_addons oia 
             JOIN product_variants pv ON oia.addon_variant_id = pv.id 
             WHERE pv.product_id = ?) AS total`,
        [productId, productId]
    );
    return Number(rows[0]?.total || 0) > 0;
};

const isProductUsedInOpenOrders = async (productId, connection = null) => {
    const db = connection || pool;
    const [rows] = await db.query(
        `SELECT
            (SELECT COUNT(*)
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             JOIN product_variants pv ON pv.id = oi.variant_id
             WHERE pv.product_id = ? AND o.status = 'OPEN') +
            (SELECT COUNT(*)
             FROM order_item_addons oia
             JOIN order_items oi ON oi.id = oia.order_item_id
             JOIN orders o ON o.id = oi.order_id
             JOIN product_variants pv ON pv.id = oia.addon_variant_id
             WHERE pv.product_id = ? AND o.status = 'OPEN') AS total`,
        [productId, productId]
    );
    return Number(rows[0]?.total || 0) > 0;
};

const isCategoryUsedInOrders = async (categoryId, connection = null) => {
    const db = connection || pool;
    const [rows] = await db.query(
        `SELECT
            (SELECT COUNT(*)
             FROM order_items oi
             JOIN product_variants pv ON pv.id = oi.variant_id
             JOIN products p ON p.id = pv.product_id
             WHERE p.category_id = ?) +
            (SELECT COUNT(*)
             FROM order_item_addons oia
             JOIN product_variants pv ON pv.id = oia.addon_variant_id
             JOIN products p ON p.id = pv.product_id
             WHERE p.category_id = ?) AS total`,
        [categoryId, categoryId]
    );
    return Number(rows[0]?.total || 0) > 0;
};

const isCategoryUsedInOpenOrders = async (categoryId, connection = null) => {
    const db = connection || pool;
    const [rows] = await db.query(
        `SELECT
            (SELECT COUNT(*)
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             JOIN product_variants pv ON pv.id = oi.variant_id
             JOIN products p ON p.id = pv.product_id
             WHERE p.category_id = ? AND o.status = 'OPEN') +
            (SELECT COUNT(*)
             FROM order_item_addons oia
             JOIN order_items oi ON oi.id = oia.order_item_id
             JOIN orders o ON o.id = oi.order_id
             JOIN product_variants pv ON pv.id = oia.addon_variant_id
             JOIN products p ON p.id = pv.product_id
             WHERE p.category_id = ? AND o.status = 'OPEN') AS total`,
        [categoryId, categoryId]
    );
    return Number(rows[0]?.total || 0) > 0;
};

module.exports = {
    findAllCategories,
    findCategoryByName,
    findCategoryByNameExcludeId,
    findCategoryById,
    countProductsByCategoryId,
    insertCategory,
    updateCategoryById,
    deleteCategoryById,
    findProducts,
    countProducts,
    findProductById,
    findProductByNameAndCategory,
    findProductByNameAndCategoryExcludeId,
    insertProduct,
    insertProductVariants,
    updateProductById,
    findVariantsByProductId,
    updateVariantById,
    deleteVariantById,
    isVariantUsedInOrders,
    isVariantUsedInOpenOrders,
    deleteProductById,
    isProductUsedInOrders,
    isProductUsedInOpenOrders,
    isCategoryUsedInOrders,
    isCategoryUsedInOpenOrders
};


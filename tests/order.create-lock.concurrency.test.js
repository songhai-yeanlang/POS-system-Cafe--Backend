const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const dotenv = require('dotenv');

// Stub dotenv.config so tests never read real .env secrets
const originalDotenvConfig = dotenv.config;
const originalJwtSecret = process.env.JWT_SECRET;
const originalNodeEnv = process.env.NODE_ENV;

dotenv.config = () => ({ parsed: {} });
process.env.JWT_SECRET = 'test-only-jwt-secret-placeholder';
process.env.NODE_ENV = 'test';

after(() => {
    dotenv.config = originalDotenvConfig;
    if (originalJwtSecret === undefined) {
        delete process.env.JWT_SECRET;
    } else {
        process.env.JWT_SECRET = originalJwtSecret;
    }
    if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
    } else {
        process.env.NODE_ENV = originalNodeEnv;
    }
});

const { connection: pool } = require('../src/config/db.config');
const orderModel = require('../src/modules/orders/order.model');
const orderService = require('../src/modules/orders/order.service');
const shiftModel = require('../src/modules/shifts/shift.model');
const discountCodeModel = require('../src/modules/discount-codes/discount-code.model');
const auditLogsModel = require('../src/modules/audit-logs/audit-logs.model');

const forbidPoolQuery = (t) => {
    t.mock.method(pool, 'query', async (sql) => {
        throw new Error(`LIVE_DB_POOL_QUERY_FORBIDDEN: ${sql}`);
    });
};

const createTrackedConn = ({
    events = [],
    acquired = 1,
    getLockError = null,
    releaseLockError = null,
    beginTransactionError = null,
    commitError = null,
    rollbackError = null,
    withDestroy = true
} = {}) => {
    const conn = {
        beginCount: 0,
        commitCount: 0,
        rollbackCount: 0,
        releaseCount: 0,
        destroyCount: 0,
        getLockCalls: 0,
        releaseLockCalls: 0,
        async beginTransaction() {
            conn.beginCount += 1;
            events.push('beginTransaction');
            if (beginTransactionError) throw beginTransactionError;
        },
        async query(sql) {
            const clean = String(sql).replace(/\s+/g, ' ').trim();
            if (/SELECT GET_LOCK\('coffee_pos_order_seq', 5\) AS acquired/i.test(clean)) {
                conn.getLockCalls += 1;
                events.push('GET_LOCK');
                if (getLockError) throw getLockError;
                return [[{ acquired }]];
            }
            if (/SELECT RELEASE_LOCK\('coffee_pos_order_seq'\)/i.test(clean)) {
                conn.releaseLockCalls += 1;
                events.push('RELEASE_LOCK');
                if (releaseLockError) throw releaseLockError;
                return [[{ released: 1 }]];
            }
            return [[]];
        },
        async commit() {
            conn.commitCount += 1;
            events.push('commit');
            if (commitError) throw commitError;
        },
        async rollback() {
            conn.rollbackCount += 1;
            events.push('rollback');
            if (rollbackError) throw rollbackError;
        },
        release() {
            conn.releaseCount += 1;
            events.push('release');
        }
    };
    if (withDestroy) {
        conn.destroy = () => {
            conn.destroyCount += 1;
            events.push('destroy');
        };
    }
    return conn;
};

const mockBaseOrderDeps = (t, {
    events = [],
    activeConnRef,
    lockedShift = () => ({ id: 10, user_id: 2, status: 'OPEN' }),
    incrementResult = () => true,
    onInsertItem = async () => 701,
    onInsertAddon = async () => 801
} = {}) => {
    t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
    t.mock.method(shiftModel, 'findShiftForShare', async (id, conn) => {
        assert.equal(conn, activeConnRef());
        events.push(`findShiftForShare:${id}`);
        return lockedShift();
    });
    t.mock.method(orderModel, 'getVariantsDetailsByIds', async () => [
        { variant_id: 100, variant_name: 'Regular', price: 3.00, variant_active: 1, product_id: 50, product_name: 'Latte', product_type: 'DRINK', product_active: 1 },
        { variant_id: 200, variant_name: 'Extra Shot', price: 0.75, variant_active: 1, product_id: 60, product_name: 'Espresso Shot', product_type: 'ADDON', product_active: 1 }
    ]);
    t.mock.method(orderModel, 'getRecipesForVariants', async () => []);
    t.mock.method(orderModel, 'findUserRoleById', async (id) => ({
        id,
        name: 'Shop Owner',
        role: 'OWNER',
        is_active: true
    }));
    t.mock.method(orderModel, 'findAllActiveOwners', async () => ([
        { id: 1, name: 'Shop Owner', role: 'OWNER', is_active: true }
    ]));
    t.mock.method(orderModel, 'generateReceiptNo', async (conn) => {
        assert.equal(conn, activeConnRef());
        events.push('generateReceiptNo');
        return 'RCP-20261206-0001';
    });
    t.mock.method(orderModel, 'getNextQueueNo', async (_prefix, conn) => {
        assert.equal(conn, activeConnRef());
        events.push('getNextQueueNo');
        return 1;
    });
    t.mock.method(discountCodeModel, 'findDiscountCodeByCode', async () => ({
        id: 7,
        code: 'VIP10',
        name: 'VIP 10%',
        discount_type: 'PERCENT',
        discount_value: 10,
        min_order_amount: 0,
        max_uses: 100,
        used_count: 0,
        starts_at: null,
        expires_at: null,
        is_active: true,
        created_by: 1
    }));
    t.mock.method(discountCodeModel, 'incrementUsedCount', async (id, conn) => {
        assert.equal(conn, activeConnRef());
        events.push(`incrementUsedCount:${id}`);
        return incrementResult();
    });
    t.mock.method(orderModel, 'insertOrder', async (_payload, conn) => {
        assert.equal(conn, activeConnRef());
        events.push('insertOrder');
        return 501;
    });
    t.mock.method(orderModel, 'insertOrderItem', async (payload, conn) => {
        assert.equal(conn, activeConnRef());
        events.push('insertOrderItem');
        return await onInsertItem(payload, conn);
    });
    t.mock.method(orderModel, 'insertOrderItemAddon', async (payload, conn) => {
        assert.equal(conn, activeConnRef());
        events.push('insertOrderItemAddon');
        return await onInsertAddon(payload, conn);
    });
    t.mock.method(orderModel, 'findOrderById', async (id) => ({ id, receipt_no: 'RCP-20261206-0001', queue_no: 1 }));
    t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);
};

describe('Critical Finding #9: createOrder holds GET_LOCK until after commit()/rollback() in finally', () => {
    it('acquires GET_LOCK before beginTransaction() and executes RELEASE_LOCK strictly ONCE after insertOrderItem, insertOrderItemAddon, and commit()', async (t) => {
        forbidPoolQuery(t);
        const events = [];
        let activeConn = createTrackedConn({ events });
        mockBaseOrderDeps(t, { events, activeConnRef: () => activeConn });
        t.mock.method(pool, 'getConnection', async () => activeConn);

        const created = await orderService.createOrder({
            user: { id: 2, role: 'STAFF' },
            orderData: {
                order_type: 'TAKEAWAY',
                discount_code: 'VIP10',
                items: [{ variant_id: 100, quantity: 1, addons: [{ addon_variant_id: 200, quantity: 1 }] }]
            },
            ipAddress: '127.0.0.1'
        });

        assert.equal(created.id, 501);
        assert.equal(activeConn.getLockCalls, 1);
        assert.equal(activeConn.releaseLockCalls, 1);
        assert.deepEqual(events, [
            'GET_LOCK',
            'beginTransaction',
            'generateReceiptNo',
            'getNextQueueNo',
            'findShiftForShare:10',
            'incrementUsedCount:7',
            'insertOrder',
            'insertOrderItem',
            'insertOrderItemAddon',
            'commit',
            'RELEASE_LOCK',
            'release'
        ]);
    });

    it('serializes two concurrent createOrder calls across commit() so the second order never reads uncommitted sequence numbers or duplicates receipt_no/queue_no', async (t) => {
        forbidPoolQuery(t);

        // Simulated InnoDB committed state + MySQL session-scoped advisory lock mutex
        let lockOwner = null;
        const lockWaiters = [];
        const acquireAdvisoryLock = async (conn) => {
            if (lockOwner === null || lockOwner === conn) {
                lockOwner = conn;
                return;
            }
            await new Promise((resolve) => lockWaiters.push({ conn, resolve }));
        };
        const releaseAdvisoryLock = (conn) => {
            if (lockOwner !== conn) return;
            if (lockWaiters.length > 0) {
                const next = lockWaiters.shift();
                lockOwner = next.conn;
                next.resolve();
            } else {
                lockOwner = null;
            }
        };

        const committedOrders = [];
        let nextOrderId = 500;
        let order1EnteredCommitResolve;
        const order1EnteredCommit = new Promise((resolve) => {
            order1EnteredCommitResolve = resolve;
        });
        let allowOrder1FinishCommit;
        const order1CommitProceed = new Promise((resolve) => {
            allowOrder1FinishCommit = resolve;
        });

        t.mock.method(shiftModel, 'findActiveShiftByUserId', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
        t.mock.method(shiftModel, 'findShiftForShare', async () => ({ id: 10, user_id: 2, status: 'OPEN' }));
        t.mock.method(orderModel, 'getVariantsDetailsByIds', async () => [
            { variant_id: 100, variant_name: 'Regular', price: 3.00, variant_active: 1, product_id: 50, product_name: 'Latte', product_type: 'DRINK', product_active: 1 }
        ]);
        t.mock.method(orderModel, 'getRecipesForVariants', async () => []);
        t.mock.method(orderModel, 'generateReceiptNo', async () => {
            // Only committed orders are visible to another InnoDB transaction
            const nextSeq = committedOrders.length + 1;
            return `RCP-20261206-${String(nextSeq).padStart(4, '0')}`;
        });
        t.mock.method(orderModel, 'getNextQueueNo', async () => {
            const maxQueue = committedOrders.reduce((m, o) => Math.max(m, o.queue_no), 0);
            return maxQueue + 1;
        });
        t.mock.method(orderModel, 'insertOrder', async (payload, conn) => {
            nextOrderId += 1;
            conn.pendingOrder = { id: nextOrderId, receipt_no: payload.receiptNo, queue_no: payload.queueNo };
            return nextOrderId;
        });
        t.mock.method(orderModel, 'insertOrderItem', async (payload) => payload.orderId * 10);
        t.mock.method(orderModel, 'findOrderById', async (id) => committedOrders.find((o) => o.id === id));
        t.mock.method(auditLogsModel, 'insertAuditLog', async () => 1);

        t.mock.method(pool, 'getConnection', async () => {
            const conn = {
                pendingOrder: null,
                async beginTransaction() {},
                async query(sql) {
                    if (/GET_LOCK/i.test(sql)) {
                        await acquireAdvisoryLock(conn);
                        return [[{ acquired: 1 }]];
                    }
                    if (/RELEASE_LOCK/i.test(sql)) {
                        releaseAdvisoryLock(conn);
                        return [[{ released: 1 }]];
                    }
                    return [[]];
                },
                async commit() {
                    if (conn.pendingOrder?.id === 501) {
                        order1EnteredCommitResolve('entered');
                        await order1CommitProceed;
                    }
                    if (conn.pendingOrder) {
                        committedOrders.push(conn.pendingOrder);
                        conn.pendingOrder = null;
                    }
                },
                async rollback() {
                    conn.pendingOrder = null;
                },
                release() {}
            };
            return conn;
        });

        const p1 = orderService.createOrder({
            user: { id: 2, role: 'STAFF' },
            orderData: { order_type: 'TAKEAWAY', items: [{ variant_id: 100, quantity: 1 }] },
            ipAddress: '127.0.0.1'
        });

        // Race barrier against p1 settling early so a broken mutant cannot hang the test
        const barrierState = await Promise.race([
            order1EnteredCommit,
            p1.then(
                () => 'p1_resolved_early',
                (err) => {
                    throw err;
                }
            )
        ]);
        assert.equal(barrierState, 'entered');

        // Start Order 2 while Order 1 is inside commit() (still uncommitted)
        const p2 = orderService.createOrder({
            user: { id: 2, role: 'STAFF' },
            orderData: { order_type: 'TAKEAWAY', items: [{ variant_id: 100, quantity: 1 }] },
            ipAddress: '127.0.0.1'
        });

        // Drain microtask queue; if RELEASE_LOCK ran anywhere before commit() finished, Order 2 would acquire lock & read stale state
        await new Promise((r) => setImmediate(r));
        assert.equal(lockWaiters.length, 1, 'Order 2 must remain queued on GET_LOCK while Order 1 commit() is in-flight');
        allowOrder1FinishCommit();

        const [order1, order2] = await Promise.all([p1, p2]);
        assert.equal(order1.receipt_no, 'RCP-20261206-0001');
        assert.equal(order1.queue_no, 1);
        assert.equal(order2.receipt_no, 'RCP-20261206-0002');
        assert.equal(order2.queue_no, 2);
        assert.equal(lockOwner, null, 'Advisory lock must be released after both orders finish');
    });

    it('runs rollback() BEFORE RELEASE_LOCK on failures in insertOrderItem, insertOrderItemAddon, commit(), discount increment, closed shift, and handles beginTransaction() failure', async (t) => {
        forbidPoolQuery(t);
        let events = [];
        let activeConn = null;
        let connFactory = () => createTrackedConn({ events });
        let lockedShift = { id: 10, user_id: 2, status: 'OPEN' };
        let incrementOk = true;
        let itemErr = null;
        let addonErr = null;

        mockBaseOrderDeps(t, {
            events,
            activeConnRef: () => activeConn,
            lockedShift: () => lockedShift,
            incrementResult: () => incrementOk,
            onInsertItem: async () => {
                if (itemErr) throw itemErr;
                return 701;
            },
            onInsertAddon: async () => {
                if (addonErr) throw addonErr;
                return 801;
            }
        });
        t.mock.method(pool, 'getConnection', async () => {
            activeConn = connFactory();
            return activeConn;
        });

        const baseInput = () => ({
            user: { id: 2, role: 'STAFF' },
            orderData: {
                order_type: 'TAKEAWAY',
                discount_code: 'VIP10',
                items: [{ variant_id: 100, quantity: 1, addons: [{ addon_variant_id: 200, quantity: 1 }] }]
            },
            ipAddress: '127.0.0.1'
        });

        // 1. insertOrderItem failure -> rollback BEFORE RELEASE_LOCK
        events.length = 0;
        itemErr = new Error('ITEM_INSERT_ERR');
        await assert.rejects(() => orderService.createOrder(baseInput()), /ITEM_INSERT_ERR/);
        assert.deepEqual(events.slice(-3), ['rollback', 'RELEASE_LOCK', 'release']);
        assert.equal(activeConn.releaseLockCalls, 1);
        assert.equal(activeConn.commitCount, 0);
        itemErr = null;

        // 2. insertOrderItemAddon failure -> rollback BEFORE RELEASE_LOCK
        events.length = 0;
        addonErr = new Error('ADDON_INSERT_ERR');
        await assert.rejects(() => orderService.createOrder(baseInput()), /ADDON_INSERT_ERR/);
        assert.deepEqual(events.slice(-3), ['rollback', 'RELEASE_LOCK', 'release']);
        assert.equal(activeConn.releaseLockCalls, 1);
        addonErr = null;

        // 3. commit() failure -> rollback BEFORE RELEASE_LOCK
        events.length = 0;
        connFactory = () => createTrackedConn({ events, commitError: new Error('COMMIT_ERR') });
        await assert.rejects(() => orderService.createOrder(baseInput()), /COMMIT_ERR/);
        assert.deepEqual(events.slice(-3), ['rollback', 'RELEASE_LOCK', 'release']);
        assert.equal(activeConn.releaseLockCalls, 1);

        // 4. discount increment failure -> 400 + rollback -> RELEASE_LOCK -> release
        events.length = 0;
        connFactory = () => createTrackedConn({ events });
        incrementOk = false;
        await assert.rejects(() => orderService.createOrder(baseInput()), (err) => err.statusCode === 400);
        assert.deepEqual(events.slice(-3), ['rollback', 'RELEASE_LOCK', 'release']);
        incrementOk = true;

        // 5. closed shift under FOR SHARE -> 400 + rollback -> RELEASE_LOCK -> release
        events.length = 0;
        lockedShift = { id: 10, user_id: 2, status: 'CLOSED' };
        await assert.rejects(() => orderService.createOrder(baseInput()), (err) => err.statusCode === 400);
        assert.deepEqual(events.slice(-3), ['rollback', 'RELEASE_LOCK', 'release']);
        lockedShift = { id: 10, user_id: 2, status: 'OPEN' };

        // 6. beginTransaction() failure after GET_LOCK -> NO rollback, STILL releases GET_LOCK & connection
        events.length = 0;
        connFactory = () => createTrackedConn({ events, beginTransactionError: new Error('BEGIN_ERR') });
        await assert.rejects(() => orderService.createOrder(baseInput()), /BEGIN_ERR/);
        assert.deepEqual(events, ['GET_LOCK', 'beginTransaction', 'RELEASE_LOCK', 'release']);
        assert.equal(activeConn.rollbackCount, 0);
        assert.equal(activeConn.releaseLockCalls, 1);
        assert.equal(activeConn.releaseCount, 1);

        // 7. rollback() failure still preserves original error AND executes RELEASE_LOCK in finally
        const consoleErrMock = t.mock.method(console, 'error', () => {});
        events.length = 0;
        itemErr = new Error('ORIG_ITEM_ERR');
        connFactory = () => createTrackedConn({ events, rollbackError: new Error('RB_ERR') });
        await assert.rejects(() => orderService.createOrder(baseInput()), /ORIG_ITEM_ERR/);
        assert.deepEqual(events.slice(-3), ['rollback', 'RELEASE_LOCK', 'release']);
        assert.equal(activeConn.releaseLockCalls, 1);
        assert.equal(activeConn.releaseCount, 1);
        assert.equal(consoleErrMock.mock.callCount(), 1);
        itemErr = null;
    });

    it('rejects GET_LOCK contention (0 / null) with 409 before beginTransaction() and destroys pooled connection if RELEASE_LOCK fails', async (t) => {
        forbidPoolQuery(t);
        const events = [];
        let activeConn = null;
        let connFactory = () => createTrackedConn({ events });

        mockBaseOrderDeps(t, { events, activeConnRef: () => activeConn });
        const consoleErrMock = t.mock.method(console, 'error', () => {});
        t.mock.method(pool, 'getConnection', async () => {
            activeConn = connFactory();
            return activeConn;
        });

        const simpleInput = () => ({
            user: { id: 2, role: 'STAFF' },
            orderData: { order_type: 'TAKEAWAY', items: [{ variant_id: 100, quantity: 1 }] },
            ipAddress: '127.0.0.1'
        });

        // 1. GET_LOCK returns 0 or null -> 409, NO beginTransaction, NO rollback, NO RELEASE_LOCK, release() called
        for (const badAcquired of [0, null]) {
            events.length = 0;
            connFactory = () => createTrackedConn({ events, acquired: badAcquired });
            await assert.rejects(
                () => orderService.createOrder(simpleInput()),
                (err) => err.statusCode === 409 && /busy/i.test(err.message)
            );
            assert.deepEqual(events, ['GET_LOCK', 'release']);
            assert.equal(activeConn.beginCount, 0);
            assert.equal(activeConn.rollbackCount, 0);
            assert.equal(activeConn.releaseLockCalls, 0);
            assert.equal(activeConn.releaseCount, 1);
        }

        // 2. GET_LOCK throws DB error -> rethrows, NO beginTransaction/rollback/RELEASE_LOCK, release() called
        events.length = 0;
        connFactory = () => createTrackedConn({ events, getLockError: new Error('LOCK_SQL_ERR') });
        await assert.rejects(() => orderService.createOrder(simpleInput()), /LOCK_SQL_ERR/);
        assert.deepEqual(events, ['GET_LOCK', 'release']);
        assert.equal(activeConn.releaseLockCalls, 0);

        // 3. RELEASE_LOCK fails after commit() -> logs once and calls destroy() (NOT release()) so locked session is evicted from pool
        events.length = 0;
        connFactory = () => createTrackedConn({ events, releaseLockError: new Error('UNLOCK_ERR'), withDestroy: true });
        const created = await orderService.createOrder(simpleInput());
        assert.equal(created.id, 501);
        assert.deepEqual(events.slice(-3), ['commit', 'RELEASE_LOCK', 'destroy']);
        assert.equal(activeConn.destroyCount, 1);
        assert.equal(activeConn.releaseCount, 0);
        assert.equal(consoleErrMock.mock.callCount(), 1);

        // 4. RELEASE_LOCK fails when destroy() unavailable after commit error -> falls back to release() and preserves original error
        events.length = 0;
        connFactory = () => createTrackedConn({
            events,
            commitError: new Error('ORIG_COMMIT_ERR'),
            releaseLockError: new Error('UNLOCK_ERR_2'),
            withDestroy: false
        });
        await assert.rejects(() => orderService.createOrder(simpleInput()), /ORIG_COMMIT_ERR/);
        assert.equal(activeConn.releaseCount, 1);
        assert.equal(consoleErrMock.mock.callCount(), 2);
    });
});

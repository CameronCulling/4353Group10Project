
"use strict";

const { randomUUID } = require("node:crypto");

function registerAdminRoutes(
    app,
    store,
    fail,
    auth,
    db,
    activity
) {

    // -------------------------------------------------
    // ADMIN AUTHORIZATION
    // -------------------------------------------------

    function requireAdmin(req, res, next) {
        if (!req.user || req.user.role !== "admin") {
            return fail(
                res,
                403,
                "Administrator access required."
            );
        }

        next();
    }

    const admin = [auth, requireAdmin];


    // -------------------------------------------------
    // DATABASE HELPERS
    // -------------------------------------------------

    function findService(serviceId) {
        return db.prepare(`
            SELECT
                service_id AS id,
                service_name AS name,
                description,
                expected_duration AS duration,
                priority_level AS priority
            FROM Service
            WHERE service_id = ?
        `).get(serviceId) || null;
    }

    function findQueue(serviceId) {
        return db.prepare(`
            SELECT
                queue_id AS id,
                service_id AS serviceId,
                status
            FROM Queue
            WHERE service_id = ?
            ORDER BY created_date DESC, queue_id DESC
            LIMIT 1
        `).get(serviceId) || null;
    }

    function getServiceQueue(req, res) {
        const serviceId = req.params.serviceId;

        if (
            typeof serviceId !== "string" ||
            serviceId.trim().length === 0 ||
            serviceId.length > 100
        ) {
            fail(res, 400, "Invalid service ID.");
            return null;
        }

        const service = findService(serviceId);

        if (!service) {
            fail(res, 404, "Service not found.");
            return null;
        }

        const queue = findQueue(serviceId);

        if (!queue) {
            fail(res, 404, "Service queue not found.");
            return null;
        }

        return {
            serviceId,
            service: {
                ...service,
                open: queue.status === "open"
            },
            queueId: queue.id
        };
    }

    function getWaitingEntries(queueId) {
        return db.prepare(`
            SELECT
                e.entry_id AS entryId,
                e.queue_id AS queueId,
                e.user_id AS userId,
                e.position,
                CASE WHEN e.priority = 1 THEN 'priority' ELSE 'normal' END AS priority,
                e.join_time AS joinedAt,
                e.status,
                p.full_name AS name
            FROM QueueEntry e
            LEFT JOIN UserProfile p
                ON p.user_id = e.user_id
            WHERE e.queue_id = ?
              AND e.status = 'waiting'
            ORDER BY e.priority DESC, e.arrival_order ASC, e.position ASC, e.join_time ASC
        `).all(queueId);
    }

    function recalculatePositions(queueId) {
        const entries = getWaitingEntries(queueId);

        const updatePosition = db.prepare(`
            UPDATE QueueEntry
            SET position = ?
            WHERE entry_id = ?
        `);

        entries.forEach((entry, index) => {
            updatePosition.run(index + 1, entry.entryId);
        });

        return getWaitingEntries(queueId);
    }

    function getQueueSummary(serviceId, queueId) {
        const waiting = getWaitingEntries(queueId);

        return {
            serviceId,
            count: waiting.length,
            waiting
        };
    }


    // -------------------------------------------------
    // ADMIN DASHBOARD
    // -------------------------------------------------

    app.get(
        "/api/admin/dashboard",
        ...admin,
        (req, res) => {
            try {
                const totalServices = db.prepare(`
                    SELECT COUNT(*) AS count
                    FROM Service
                `).get().count;

                const openQueues = db.prepare(`
                    SELECT COUNT(DISTINCT service_id) AS count
                    FROM Queue
                    WHERE status = 'open'
                `).get().count;

                const peopleWaiting = db.prepare(`
                    SELECT COUNT(*) AS count
                    FROM QueueEntry
                    WHERE status = 'waiting'
                `).get().count;

                return res.json({
                    totalServices,
                    openQueues,
                    peopleWaiting
                });

            } catch (error) {
                console.error("Admin dashboard error:", error);
                return fail(
                    res,
                    500,
                    "Unable to retrieve dashboard statistics."
                );
            }
        }
    );


    // -------------------------------------------------
    // VIEW ALL SERVICE QUEUES
    // -------------------------------------------------

    app.get(
        "/api/admin/queues",
        ...admin,
        (req, res) => {
            try {
                const services = db.prepare(`
                    SELECT
                        service_id AS serviceId,
                        service_name AS serviceName,
                        expected_duration AS duration,
                        priority_level AS priority
                    FROM Service
                    ORDER BY service_name
                `).all();

                const summaries = services.map(service => {
                    const queue = findQueue(service.serviceId);

                    const waiting = queue
                        ? getWaitingEntries(queue.id)
                        : [];

                    return {
                        serviceId: service.serviceId,
                        serviceName: service.serviceName,
                        duration: service.duration,
                        priority: service.priority,
                        open: queue
                            ? queue.status === "open"
                            : false,
                        count: waiting.length,
                        waiting
                    };
                });

                return res.json(summaries);

            } catch (error) {
                console.error("Admin queues error:", error);
                return fail(
                    res,
                    500,
                    "Unable to retrieve queue summaries."
                );
            }
        }
    );


    // -------------------------------------------------
    // SERVE THE NEXT PERSON
    // -------------------------------------------------

    app.delete(
        "/api/admin/queues/:serviceId/next",
        ...admin,
        (req, res) => {
            const serviceId = req.params.serviceId;

            if (
                typeof serviceId !== "string" ||
                serviceId.trim().length === 0 ||
                serviceId.length > 100
            ) {
                return fail(res, 400, "Invalid service ID.");
            }

            const service = findService(serviceId);

            if (!service) {
                return fail(res, 404, "Service not found.");
            }

            const queue = findQueue(serviceId);

            if (!queue) {
                return fail(res, 404, "Service queue not found.");
            }

            let servedEntry;

            try {
                db.exec("BEGIN IMMEDIATE");

                const firstEntry = db.prepare(`
                    SELECT
                        entry_id AS entryId,
                        user_id AS userId,
                        position
                    FROM QueueEntry
                    WHERE queue_id = ?
                      AND status = 'waiting'
                    ORDER BY priority DESC, arrival_order ASC, position ASC, join_time ASC
                    LIMIT 1
                `).get(queue.id);

                if (!firstEntry) {
                    db.exec("ROLLBACK");

                    return fail(
                        res,
                        409,
                        "There is nobody waiting in this queue."
                    );
                }

                db.prepare(`
                    UPDATE QueueEntry
                    SET status = 'served'
                    WHERE entry_id = ?
                `).run(firstEntry.entryId);

                servedEntry = firstEntry;

                const waiting = recalculatePositions(queue.id);

                db.exec("COMMIT");

                // Update activity only after the queue
                // transaction has successfully committed.
                activity.recordServed(
                    servedEntry.userId,
                    serviceId,
                    service.name
                );

                return res.json({
                    message: "Next person served successfully.",
                    served: servedEntry,
                    queue: {
                        serviceId,
                        count: waiting.length,
                        waiting
                    }
                });

            } catch (error) {
                try {
                    db.exec("ROLLBACK");
                } catch {
                    // Transaction may already have ended.
                }

                console.error("Serve next error:", error);

                return fail(
                    res,
                    500,
                    "Unable to serve the next person."
                );
            }
        }
    );


    // -------------------------------------------------
    // SET A WAITING USER'S PRIORITY
    // -------------------------------------------------

    app.patch(
        "/api/admin/queues/:serviceId/users/:userId/priority",
        ...admin,
        (req, res) => {
            const { serviceId, userId } = req.params;
            const priority = req.body?.priority;

            if (
                typeof serviceId !== "string" ||
                !serviceId.trim() ||
                serviceId.length > 100 ||
                typeof userId !== "string" ||
                !userId.trim() ||
                userId.length > 100
            ) {
                return fail(res, 400, "Invalid service or user ID.");
            }

            if (!["normal", "priority"].includes(priority)) {
                return fail(res, 400, "Priority must be 'normal' or 'priority'.");
            }

            const service = findService(serviceId);
            if (!service) return fail(res, 404, "Service not found.");

            const queue = findQueue(serviceId);
            if (!queue) return fail(res, 404, "Service queue not found.");

            try {
                db.exec("BEGIN IMMEDIATE");

                const entry = db.prepare(`
                    SELECT entry_id AS entryId
                    FROM QueueEntry
                    WHERE queue_id = ?
                      AND user_id = ?
                      AND status = 'waiting'
                    LIMIT 1
                `).get(queue.id, userId);

                if (!entry) {
                    db.exec("ROLLBACK");
                    return fail(res, 404, "User is not waiting in this queue.");
                }

                db.prepare(`
                    UPDATE QueueEntry
                    SET priority = ?
                    WHERE entry_id = ?
                `).run(priority === "priority" ? 1 : 0, entry.entryId);

                const waiting = recalculatePositions(queue.id);
                db.exec("COMMIT");

                return res.json({
                    message: `User priority set to ${priority}.`,
                    updated: waiting.find(item => item.userId === userId),
                    queue: { serviceId, count: waiting.length, waiting }
                });
            } catch (error) {
                try { db.exec("ROLLBACK"); } catch {}
                console.error("Set queue priority error:", error);
                return fail(res, 500, "Unable to update queue priority.");
            }
        }
    );


    // -------------------------------------------------
    // REMOVE A SPECIFIC USER FROM A QUEUE
    // -------------------------------------------------

    app.delete(
        "/api/admin/queues/:serviceId/users/:userId",
        ...admin,
        (req, res) => {
            const { serviceId, userId } = req.params;

            if (
                typeof serviceId !== "string" ||
                serviceId.trim().length === 0 ||
                serviceId.length > 100 ||
                typeof userId !== "string" ||
                userId.trim().length === 0 ||
                userId.length > 100
            ) {
                return fail(
                    res,
                    400,
                    "Invalid service or user ID."
                );
            }

            const service = findService(serviceId);

            if (!service) {
                return fail(res, 404, "Service not found.");
            }

            const queue = findQueue(serviceId);

            if (!queue) {
                return fail(res, 404, "Service queue not found.");
            }

            let removedEntry;
            let waiting;

            try {
                db.exec("BEGIN IMMEDIATE");

                removedEntry = db.prepare(`
                    SELECT
                        entry_id AS entryId,
                        user_id AS userId,
                        position
                    FROM QueueEntry
                    WHERE queue_id = ?
                      AND user_id = ?
                      AND status = 'waiting'
                    LIMIT 1
                `).get(queue.id, userId);

                if (!removedEntry) {
                    db.exec("ROLLBACK");

                    return fail(
                        res,
                        404,
                        "User is not waiting in this queue."
                    );
                }

                db.prepare(`
                    UPDATE QueueEntry
                    SET status = 'canceled'
                    WHERE entry_id = ?
                `).run(removedEntry.entryId);

                waiting = recalculatePositions(queue.id);

                db.exec("COMMIT");

                // Record cancellation after the queue
                // transaction has committed.
                activity.recordCanceled(
                    removedEntry.userId,
                    serviceId,
                    service.name
                );

                return res.json({
                    message: "User removed from queue.",
                    removed: removedEntry,
                    queue: {
                        serviceId,
                        count: waiting.length,
                        waiting
                    }
                });

            } catch (error) {
                try {
                    db.exec("ROLLBACK");
                } catch {
                    // Transaction may already have ended.
                }

                console.error("Remove queue user error:", error);

                return fail(
                    res,
                    500,
                    "Unable to remove user from queue."
                );
            }
        }
    );


    // -------------------------------------------------
    // OPEN OR CLOSE A SERVICE QUEUE
    // -------------------------------------------------

    app.patch(
        "/api/admin/services/:serviceId/queue-status",
        ...admin,
        (req, res) => {
            const serviceId = req.params.serviceId;

            if (
                typeof serviceId !== "string" ||
                serviceId.trim().length === 0 ||
                serviceId.length > 100
            ) {
                return fail(res, 400, "Invalid service ID.");
            }

            if (
                !req.body ||
                typeof req.body !== "object" ||
                Array.isArray(req.body) ||
                typeof req.body.open !== "boolean"
            ) {
                return fail(
                    res,
                    400,
                    "Queue status must be a boolean."
                );
            }

            const service = findService(serviceId);

            if (!service) {
                return fail(res, 404, "Service not found.");
            }

            try {
                db.exec("BEGIN IMMEDIATE");

                const queue = findQueue(serviceId);

                if (req.body.open) {
                    // Close any other open queues for this service.
                    db.prepare(`
                        UPDATE Queue
                        SET status = 'closed'
                        WHERE service_id = ?
                          AND status = 'open'
                    `).run(serviceId);

                    if (queue) {
                        db.prepare(`
                            UPDATE Queue
                            SET status = 'open'
                            WHERE queue_id = ?
                        `).run(queue.id);
                    } else {
                        db.prepare(`
                            INSERT INTO Queue (
                                queue_id,
                                service_id,
                                status
                            )
                            VALUES (?, ?, 'open')
                        `).run(randomUUID(), serviceId);
                    }

                } else {
                    db.prepare(`
                        UPDATE Queue
                        SET status = 'closed'
                        WHERE service_id = ?
                    `).run(serviceId);
                }

                db.exec("COMMIT");

                const updatedQueue = findQueue(serviceId);

                return res.json({
                    message: req.body.open
                        ? "Queue opened successfully."
                        : "Queue closed successfully.",
                    service: {
                        ...service,
                        open: updatedQueue
                            ? updatedQueue.status === "open"
                            : false
                    }
                });

            } catch (error) {
                try {
                    db.exec("ROLLBACK");
                } catch {
                    // Transaction may already have ended.
                }

                console.error("Queue status update error:", error);

                return fail(
                    res,
                    500,
                    "Unable to update queue status."
                );
            }
        }
    );
    // -------------------------------------------------
    // ADMIN REPORT EXPORT (CSV)
    // -------------------------------------------------

    app.get(
        "/api/admin/reports/csv",
        ...admin,
        (req, res) => {
            try {
                const generatedAt = new Date().toISOString();
                const headers = [
                    "Report Type",
                    "Generated At",
                    "User ID",
                    "Customer Name",
                    "Email",
                    "Service ID",
                    "Service Name",
                    "Description",
                    "Expected Duration (Minutes)",
                    "Priority",
                    "Queue ID",
                    "Queue Status",
                    "Currently Waiting",
                    "Users Served",
                    "Average Wait (Minutes)",
                    "History ID",
                    "Joined At",
                    "Ended At",
                    "Wait Minutes",
                    "Outcome",
                    "Queue Entry Status",
                    "Position"
                ];

                const services = db.prepare(`
                    SELECT
                        s.service_id AS serviceId,
                        s.service_name AS serviceName,
                        s.description,
                        s.expected_duration AS duration,
                        s.priority_level AS priority,
                        q.queue_id AS queueId,
                        COALESCE(q.status, 'closed') AS queueStatus,
                        (SELECT COUNT(*)
                         FROM QueueEntry qe
                         JOIN Queue q2 ON q2.queue_id = qe.queue_id
                         WHERE q2.service_id = s.service_id
                           AND qe.status = 'waiting') AS waitingCount,
                        (SELECT COUNT(*)
                         FROM History h
                         WHERE h.service_id = s.service_id
                           AND h.outcome = 'served') AS servedCount,
                        (SELECT ROUND(AVG(h.wait_minutes), 2)
                         FROM History h
                         WHERE h.service_id = s.service_id
                           AND h.outcome = 'served') AS averageWait
                    FROM Service s
                    LEFT JOIN Queue q ON q.queue_id = (
                        SELECT queue_id
                        FROM Queue
                        WHERE service_id = s.service_id
                        ORDER BY created_date DESC, queue_id DESC
                        LIMIT 1
                    )
                    ORDER BY s.service_name COLLATE NOCASE
                `).all();

                const serviceById = new Map(
                    services.map(service => [service.serviceId, service])
                );

                const history = db.prepare(`
                    SELECT
                        h.history_id AS historyId,
                        h.user_id AS userId,
                        c.email,
                        p.full_name AS customerName,
                        h.service_id AS serviceId,
                        h.service_name AS serviceName,
                        h.joined_at AS joinedAt,
                        h.ended_at AS endedAt,
                        h.wait_minutes AS waitMinutes,
                        h.outcome
                    FROM History h
                    LEFT JOIN UserCredentials c ON c.user_id = h.user_id
                    LEFT JOIN UserProfile p ON p.user_id = h.user_id
                    ORDER BY h.joined_at DESC, h.history_id DESC
                `).all();

                const currentWaiting = db.prepare(`
                    SELECT
                        e.entry_id AS entryId,
                        e.queue_id AS queueId,
                        e.user_id AS userId,
                        c.email,
                        p.full_name AS customerName,
                        s.service_id AS serviceId,
                        s.service_name AS serviceName,
                        q.status AS queueStatus,
                        e.join_time AS joinedAt,
                        e.position
                    FROM QueueEntry e
                    JOIN Queue q ON q.queue_id = e.queue_id
                    JOIN Service s ON s.service_id = q.service_id
                    LEFT JOIN UserCredentials c ON c.user_id = e.user_id
                    LEFT JOIN UserProfile p ON p.user_id = e.user_id
                    WHERE e.status = 'waiting'
                    ORDER BY s.service_name, e.position
                `).all();

                const rows = [];

                // Customer participation history rows.
                for (const item of history) {
                    const service = serviceById.get(item.serviceId) || {};
                    rows.push([
                        "participation",
                        generatedAt,
                        item.userId,
                        item.customerName,
                        item.email,
                        item.serviceId,
                        item.serviceName,
                        service.description,
                        service.duration,
                        service.priority,
                        "",
                        service.queueStatus,
                        service.waitingCount,
                        service.servedCount,
                        service.averageWait,
                        item.historyId,
                        item.joinedAt,
                        item.endedAt,
                        item.waitMinutes,
                        item.outcome,
                        "",
                        ""
                    ]);
                }

                // Current queue entries, including users still waiting.
                for (const item of currentWaiting) {
                    const service = serviceById.get(item.serviceId) || {};
                    rows.push([
                        "current_queue",
                        generatedAt,
                        item.userId,
                        item.customerName,
                        item.email,
                        item.serviceId,
                        item.serviceName,
                        service.description,
                        service.duration,
                        service.priority,
                        item.queueId,
                        item.queueStatus,
                        service.waitingCount,
                        service.servedCount,
                        service.averageWait,
                        "",
                        item.joinedAt,
                        "",
                        "",
                        "",
                        "waiting",
                        item.position
                    ]);
                }

                // One summary row per service, even if it has no history.
                for (const service of services) {
                    rows.push([
                        "service_summary",
                        generatedAt,
                        "",
                        "",
                        "",
                        service.serviceId,
                        service.serviceName,
                        service.description,
                        service.duration,
                        service.priority,
                        service.queueId,
                        service.queueStatus,
                        service.waitingCount,
                        service.servedCount,
                        service.averageWait,
                        "",
                        "",
                        "",
                        "",
                        "",
                        "",
                        ""
                    ]);
                }

                // CSV escaping and spreadsheet formula protection.
                function csvCell(value) {
                    if (value === null || value === undefined) return "";
                    let text = String(value);
                    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
                    return `"${text.replace(/"/g, '""')}"`;
                }

                const csv = [headers, ...rows]
                    .map(row => row.map(csvCell).join(","))
                    .join("\r\n");

                const filename = `queuesmart-report-${generatedAt.slice(0, 10)}.csv`;
                res.setHeader("Content-Type", "text/csv; charset=utf-8");
                res.setHeader(
                    "Content-Disposition",
                    `attachment; filename="${filename}"`
                );

                return res.send("\uFEFF" + csv);

            } catch (error) {
                console.error("Admin report error:", error);
                return fail(res, 500, "Unable to generate report.");
            }
        }
    );

}

module.exports = { registerAdminRoutes };

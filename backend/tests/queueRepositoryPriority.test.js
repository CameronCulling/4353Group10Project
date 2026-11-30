"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createDatabase } = require("../db");
const { createQueueRepository } = require("../queueRepository");

function setupPriorityQueue() {
    const db = createDatabase(":memory:");
    db.prepare(`
        INSERT INTO Service (
            service_id, service_name, expected_duration, priority_level
        ) VALUES ('priority-test', 'Priority Test', 10, 'normal')
    `).run();
    db.prepare(`
        INSERT INTO Queue (queue_id, service_id, status)
        VALUES ('priority-queue', 'priority-test', 'open')
    `).run();

    for (const userId of ["u1", "u2", "u3", "u4", "u5"]) {
        db.prepare(`
            INSERT INTO UserCredentials (user_id, email, password_hash, role)
            VALUES (?, ?, 'test-hash', 'user')
        `).run(userId, `${userId}@example.test`);
        db.prepare(`
            INSERT INTO UserProfile (user_id, full_name)
            VALUES (?, ?)
        `).run(userId, userId);
    }

    return { db, queue: createQueueRepository(db) };
}

function setPriorityAndReorder(db, queue, userId, priority) {
    db.prepare(`
        UPDATE QueueEntry
        SET priority = ?
        WHERE queue_id = 'priority-queue'
          AND user_id = ?
          AND status = 'waiting'
    `).run(priority === "priority" ? 1 : 0, userId);

    const entries = queue.getQueueEntries("priority-queue");
    const updatePosition = db.prepare(`
        UPDATE QueueEntry
        SET position = ?
        WHERE entry_id = ?
    `);
    entries.forEach((entry, index) => updatePosition.run(index + 1, entry.entryId));
}

test("Queue repository keeps priority customers first and FIFO within groups", () => {
    const { db, queue } = setupPriorityQueue();
    try {
        queue.joinQueue("priority-test", "u1");
        queue.joinQueue("priority-test", "u2");
        queue.joinQueue("priority-test", "u3");

        setPriorityAndReorder(db, queue, "u2", "priority");
        const fourth = queue.joinQueue("priority-test", "u4");
        assert.equal(fourth.position, 4);

        setPriorityAndReorder(db, queue, "u3", "priority");
        const waiting = queue.getQueueEntries("priority-queue");
        assert.deepEqual(waiting.map(entry => entry.userId), ["u2", "u3", "u1", "u4"]);
        assert.deepEqual(waiting.map(entry => entry.position), [1, 2, 3, 4]);
        assert.deepEqual(waiting.map(entry => entry.priority), ["priority", "priority", "normal", "normal"]);
    } finally {
        db.close();
    }
});

test("A new normal customer is estimated behind all current queue entries", () => {
    const { db, queue } = setupPriorityQueue();
    try {
        queue.joinQueue("priority-test", "u1");
        queue.joinQueue("priority-test", "u2");
        setPriorityAndReorder(db, queue, "u2", "priority");

        const estimate = queue.getEstimatedPosition("priority-test", "u5");
        assert.equal(estimate.position, 3);
        assert.equal(estimate.estimatedWait, 20);
    } finally {
        db.close();
    }
});

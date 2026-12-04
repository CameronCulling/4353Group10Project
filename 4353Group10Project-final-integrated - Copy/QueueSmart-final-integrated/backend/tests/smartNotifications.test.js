
const test = require("node:test");
const assert = require("node:assert/strict");

const {
    getSmartAlert,
    getSmartMessage
} = require("../smartNotifications");

// first customer is ready
test("first customer receives a your-turn alert", () => {
    assert.deepEqual(getSmartAlert(1, 5), {
        type: "your-turn",
        position: 1,
        wait: 0
    });
});

// customer is within notification window
test("customers within ten minutes receive an alert", () => {
    assert.deepEqual(getSmartAlert(3, 5), {
        type: "near-turn",
        position: 3,
        wait: 10
    });
});

// customer is outside notification window
test("customers waiting over ten minutes receive no alert", () => {
    assert.equal(getSmartAlert(4, 5), null);
});

// check different service durations
test("notification timing depends on service duration", () => {
    assert.equal(getSmartAlert(2, 15), null);
    assert.equal(getSmartAlert(2, 5).type, "near-turn");
});

// check shorter services
test("short services allow earlier notifications", () => {
    assert.equal(getSmartAlert(6, 2).type, "near-turn");
    assert.equal(getSmartAlert(7, 2), null);
});

// check queue advancement
test("advancing in the queue triggers alert eligibility", () => {
    assert.equal(getSmartAlert(4, 5), null);
    assert.equal(getSmartAlert(3, 5).type, "near-turn");
    assert.equal(getSmartAlert(1, 5).type, "your-turn");
});

// check ready message
test("your-turn message includes service name", () => {
    const message = getSmartMessage(
        getSmartAlert(1, 5),
        "DMV Services"
    );

    assert.match(message, /It's your turn/);
    assert.match(message, /DMV Services/);
});

// check approaching message
test("approaching alert includes position and wait time", () => {
    const message = getSmartMessage(
        getSmartAlert(3, 5),
        "DMV Services"
    );

    assert.match(message, /position 3/);
    assert.match(message, /10 minutes/);
    assert.match(message, /DMV Services/);
});


"use strict";

const { estimateWait } = require("./queueLogic");

const NOTIFY_MINUTES = 10;

// determine notification type from estimated wait
function getSmartAlert(position, duration) {
    const wait = estimateWait(position, duration);

    if (position === 1) {
        return {
            type: "your-turn",
            position,
            wait
        };
    }

    if (wait <= NOTIFY_MINUTES) {
        return {
            type: "near-turn",
            position,
            wait
        };
    }

    return null;
}

// generate notification message
function getSmartMessage(alert, serviceName) {
    if (alert.type === "your-turn") {
        return `It's your turn in the ${serviceName} queue! Please proceed to your service.`;
    }

    return `Your turn in the ${serviceName} queue is approaching. You are at position ${alert.position} with an estimated wait of ${alert.wait} minutes.`;
}

module.exports = {
    NOTIFY_MINUTES,
    getSmartAlert,
    getSmartMessage
};

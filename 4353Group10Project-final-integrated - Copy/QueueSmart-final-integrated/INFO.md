# QueueSmart Final Project

This is the integrated QueueSmart project for the final assignment. It combines the A2 frontend, A3 Express APIs, A4 SQLite persistence, the smart-notification feature, and the administrator reporting module.

## Requirements

- Node.js 22.13+ (tested with Node.js 22.16.0)
- npm

## Start the application

```sh
cd backend
npm ci
npm start
```

Then open `http://localhost:3000` and sign in. The server creates the SQLite database and seeds the default services/queues when no database exists.

To create an administrator if one is not already present, use the environment variables documented in `backend/scripts/createAdmin.js` and run `npm run create-admin` from `backend/`.

## Tests and coverage

```sh
cd backend
npm test
npm run coverage
node --test tests/final-report-contract.js
```

## Smart notification behavior

The rules-based smart notification feature uses the existing estimated-wait calculation:

- Position 1: send a `your-turn` notification.
- Estimated wait of 10 minutes or less: send a `near-turn` notification.
- Estimated wait above 10 minutes: do not send a smart alert yet.

The app checks eligibility when users join/leave and when administrators serve or remove someone from a queue. `SmartNotification` records prevent duplicate alerts of the same type for a queue visit.

## Administrator reporting

Open **Reports** from the admin navigation. Reports include user participation history, service activity, and queue overview statistics. Optional filters are start date, end date, and service. Each report can be exported as CSV.

All report APIs are under `/api/admin/reports/` and require an authenticated administrator.

Sessions are held in memory, so users must sign in again after a server restart; application records remain in SQLite.

// Public URL of the EmoGo backend (FastAPI on Render). No trailing slash.
export const API_URL = 'https://emogo-backend.onrender.com';

// Daily experience-sampling reminders (24h clock, local time).
export const REMINDERS = [
  { hour: 9, minute: 0 },
  { hour: 14, minute: 0 },
  { hour: 21, minute: 0 },
];

// Max vlog length in seconds (the homework only needs a few seconds).
export const VLOG_SECONDS = 5;

-- Flexible-shift "Pause shift" gets its own events and total instead of being stored as a break.
ALTER TYPE "AttendanceEventType" ADD VALUE IF NOT EXISTS 'PAUSE_START';
ALTER TYPE "AttendanceEventType" ADD VALUE IF NOT EXISTS 'PAUSE_END';

ALTER TABLE "Attendance" ADD COLUMN "pausedMinutes" INTEGER NOT NULL DEFAULT 0;

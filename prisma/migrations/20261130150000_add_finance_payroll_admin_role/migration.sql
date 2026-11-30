-- Dedicated finance/payroll operator role for payroll, statutory, claims and shoot settlements.
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'FINANCE_PAYROLL_ADMIN';

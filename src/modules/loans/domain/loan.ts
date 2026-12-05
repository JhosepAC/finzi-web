import { z } from "zod";
import { decimalMoney, openingMinor } from "@/shared/money";

export const loanStates = {
  pending: "Pendiente",
  partial: "Parcialmente pagado",
  paid: "Pagado",
  overdue: "Vencido",
} as const;

const moneyPositive = z
  .string()
  .refine((v) => {
    try {
      return openingMinor(v) > 0n;
    } catch {
      return false;
    }
  }, "Escribe un importe mayor que cero, sin miles y con hasta 2 decimales.")
  .transform((v) => decimalMoney(openingMinor(v)));

const moneyNonNegative = z
  .string()
  .refine((v) => {
    try {
      return openingMinor(v) >= 0n;
    } catch {
      return false;
    }
  }, "Escribe un importe válido, sin miles y con hasta 2 decimales.")
  .transform((v) => decimalMoney(openingMinor(v)));

const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v && v >= "1900-01-01";
  }, "Elige una fecha válida, desde 1900.");

const baseFields = {
  borrowerName: z.string().trim().min(1, "Ingresa el nombre de la persona.").max(150),
  description: z.string().trim().min(1, "Ingresa una descripción o motivo.").max(200),
  notes: z.string().trim().max(2000),
  currency: z.enum(["PEN", "USD"]),
  amount: moneyPositive,
  loanDate: dateSchema,
  dueDate: dateSchema.nullable(),
};

const identity = { id: z.uuid() };
const version = { ...identity, expectedVersion: z.number().int().min(1).max(2147483646) };

export const loanCommandSchema = z.union([
  z
    .object({
      action: z.literal("create"),
      requestId: z.uuid(),
      ...baseFields,
      mode: z.enum(["new", "existing"]),
      accountId: z.uuid().nullable().optional(),
      occurredAt: z.string().datetime({ offset: true }).nullable().optional(),
      movementId: z.uuid().nullable().optional(),
    })
    .strict()
    .refine((d) => !d.dueDate || d.dueDate >= d.loanDate, {
      message: "La fecha de vencimiento no puede ser anterior a la fecha del préstamo.",
      path: ["dueDate"],
    })
    .refine(
      (d) =>
        d.mode === "new"
          ? Boolean(d.accountId) && !d.movementId
          : Boolean(d.movementId) && !d.accountId && !d.occurredAt,
      {
        message: "Elige una cuenta para la salida nueva o un movimiento existente, no ambos.",
        path: ["mode"],
      }
    ),
  z
    .object({
      action: z.literal("update"),
      ...version,
      ...baseFields,
    })
    .strict()
    .refine((d) => !d.dueDate || d.dueDate >= d.loanDate, {
      message: "La fecha de vencimiento no puede ser anterior a la fecha del préstamo.",
      path: ["dueDate"],
    }),
  z.object({ action: z.literal("delete"), ...version }).strict(),
  z
    .object({
      action: z.literal("repay"),
      ...identity,
      requestId: z.uuid(),
      mode: z.literal("new"),
      accountId: z.uuid(),
      categoryId: z.uuid(),
      principalAmount: moneyNonNegative,
      interestAmount: moneyNonNegative,
      occurredAt: z.string().datetime({ offset: true }).nullable(),
      note: z.string().trim().max(1000),
    })
    .strict()
    .refine((d) => openingMinor(d.principalAmount) + openingMinor(d.interestAmount) > 0n, {
      message: "El abono total (capital + interés) debe ser mayor que cero.",
      path: ["principalAmount"],
    }),
  z
    .object({
      action: z.literal("repay"),
      ...identity,
      requestId: z.uuid(),
      mode: z.literal("existing"),
      movementId: z.uuid(),
      principalAmount: moneyNonNegative,
      interestAmount: moneyNonNegative,
      note: z.string().trim().max(1000),
    })
    .strict()
    .refine((d) => openingMinor(d.principalAmount) + openingMinor(d.interestAmount) > 0n, {
      message: "El abono total (capital + interés) debe ser mayor que cero.",
      path: ["principalAmount"],
    }),
  z.object({ action: z.literal("unlink"), ...identity, repaymentId: z.uuid() }).strict(),
  z.object({ action: z.literal("voidrepay"), ...identity, repaymentId: z.uuid() }).strict(),
]);

export type LoanCommand = z.infer<typeof loanCommandSchema>;

const minor = z.string().regex(/^\d+$/);

export const loanRepaymentSchema = z.object({
  id: z.uuid(),
  origin_id: z.uuid(),
  effective_id: z.uuid(),
  account_id: z.uuid().nullable(),
  principal_minor: minor,
  interest_minor: minor,
  amount_minor: minor,
  active: z.boolean(),
  created_income: z.boolean(),
  note: z.string(),
  occurred_at: z.string(),
  description: z.string(),
});

export const loanSchema = z.object({
  id: z.uuid(),
  borrower_name: z.string(),
  description: z.string(),
  notes: z.string(),
  currency_code: z.enum(["PEN", "USD"]),
  amount_minor: minor,
  recovered_principal_minor: minor,
  recovered_interest_minor: minor,
  loan_date: dateSchema,
  due_date: dateSchema.nullable(),
  disbursement_transaction_id: z.uuid().nullable(),
  version: z.number().int().positive(),
  deleted_at: z.string().nullable(),
  created_at: z.string(),
  repayments: z.array(loanRepaymentSchema).max(2000),
});

export const loanCatalogSchema = z.object({
  today: dateSchema,
  loans: z.array(loanSchema).max(200),
  occupied_movements: z.array(z.uuid()).max(10000).default([]),
});

export type LoanRepayment = z.infer<typeof loanRepaymentSchema>;
export type Loan = z.infer<typeof loanSchema>;
export type LoanCatalog = z.infer<typeof loanCatalogSchema>;

export function remainingPrincipal(loan: Loan): bigint {
  const diff = BigInt(loan.amount_minor) - BigInt(loan.recovered_principal_minor);
  return diff > 0n ? diff : 0n;
}

export function loanState(loan: Loan, today: string): keyof typeof loanStates {
  if (remainingPrincipal(loan) === 0n) return "paid";
  if (loan.due_date && loan.due_date < today) return "overdue";
  if (BigInt(loan.recovered_principal_minor) > 0n) return "partial";
  return "pending";
}

export function loanDeadline(loan: Loan, today: string): "paid" | "none" | "overdue" | "upcoming" | "later" {
  if (remainingPrincipal(loan) === 0n) return "paid";
  if (!loan.due_date) return "none";
  if (loan.due_date < today) return "overdue";
  const diffMs = new Date(`${loan.due_date}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime();
  return diffMs <= 7 * 86400000 ? "upcoming" : "later";
}

export type CurrencyLoanStats = {
  currency: "PEN" | "USD";
  totalLentMinor: bigint;
  totalPendingMinor: bigint;
  totalRecoveredPrincipalMinor: bigint;
  totalRecoveredInterestMinor: bigint;
  activeCount: number;
  overdueCount: number;
  upcomingCount: number;
  recoveryPercent: number;
};

export function computeLoanStats(loans: Loan[], today: string): Record<"PEN" | "USD", CurrencyLoanStats> {
  const init = (currency: "PEN" | "USD"): CurrencyLoanStats => ({
    currency,
    totalLentMinor: 0n,
    totalPendingMinor: 0n,
    totalRecoveredPrincipalMinor: 0n,
    totalRecoveredInterestMinor: 0n,
    activeCount: 0,
    overdueCount: 0,
    upcomingCount: 0,
    recoveryPercent: 0,
  });

  const stats = { PEN: init("PEN"), USD: init("USD") };

  for (const loan of loans) {
    if (loan.deleted_at) continue;
    const bucket = stats[loan.currency_code];
    const amount = BigInt(loan.amount_minor);
    const recoveredPrincipal = BigInt(loan.recovered_principal_minor);
    const recoveredInterest = BigInt(loan.recovered_interest_minor);
    const pending = remainingPrincipal(loan);

    bucket.totalLentMinor += amount;
    bucket.totalRecoveredPrincipalMinor += recoveredPrincipal;
    bucket.totalRecoveredInterestMinor += recoveredInterest;
    bucket.totalPendingMinor += pending;

    if (pending > 0n) {
      bucket.activeCount += 1;
      const dl = loanDeadline(loan, today);
      if (dl === "overdue") bucket.overdueCount += 1;
      if (dl === "upcoming") bucket.upcomingCount += 1;
    }
  }

  for (const currency of ["PEN", "USD"] as const) {
    const bucket = stats[currency];
    if (bucket.totalLentMinor > 0n) {
      bucket.recoveryPercent = Number((bucket.totalRecoveredPrincipalMinor * 10000n) / bucket.totalLentMinor) / 100;
    }
  }

  return stats;
}

export type LoanMonthlyPoint = {
  month: string;
  lentMinor: bigint;
  recoveredMinor: bigint;
};

export function computeLoanMonthlySeries(loans: Loan[], currency: "PEN" | "USD"): LoanMonthlyPoint[] {
  const map = new Map<string, { lentMinor: bigint; recoveredMinor: bigint }>();

  for (const loan of loans) {
    if (loan.deleted_at || loan.currency_code !== currency) continue;
    const loanMonth = loan.loan_date.slice(0, 7);
    const current = map.get(loanMonth) ?? { lentMinor: 0n, recoveredMinor: 0n };
    current.lentMinor += BigInt(loan.amount_minor);
    map.set(loanMonth, current);

    for (const rep of loan.repayments) {
      if (!rep.active) continue;
      const repMonth = rep.occurred_at.slice(0, 7);
      const repEntry = map.get(repMonth) ?? { lentMinor: 0n, recoveredMinor: 0n };
      repEntry.recoveredMinor += BigInt(rep.principal_minor);
      map.set(repMonth, repEntry);
    }
  }

  return Array.from(map.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-6)
    .map(([month, v]) => ({ month, ...v }));
}

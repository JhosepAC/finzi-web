import { describe, expect, it } from "vitest";
import {
  computeLoanMonthlySeries,
  computeLoanStats,
  loanCommandSchema,
  loanDeadline,
  loanState,
  remainingPrincipal,
  type Loan,
} from "@/modules/loans";

const baseLoan: Loan = {
  id: "11111111-1111-4111-8111-111111111111",
  borrower_name: "Ana Torres",
  description: "Préstamo emergencia",
  notes: "",
  currency_code: "PEN",
  amount_minor: "100000",
  recovered_principal_minor: "0",
  recovered_interest_minor: "0",
  loan_date: "2026-11-01",
  due_date: "2026-12-10",
  disbursement_transaction_id: null,
  version: 1,
  deleted_at: null,
  created_at: "2026-11-01T10:00:00Z",
  repayments: [],
};

describe("loans domain", () => {
  it("validates create and repay commands with Zod", () => {
    const createOk = loanCommandSchema.safeParse({
      action: "create",
      requestId: "22222222-2222-4222-8222-222222222222",
      borrowerName: "Carlos",
      description: "Préstamo corto",
      notes: "",
      currency: "PEN",
      amount: "250.50",
      loanDate: "2026-11-10",
      dueDate: "2026-12-01",
      mode: "new",
      accountId: "44444444-4444-4444-8444-444444444444",
    });
    expect(createOk.success).toBe(true);

    const createExistingOk = loanCommandSchema.safeParse({
      action: "create",
      requestId: "22222222-2222-4222-8222-222222222223",
      borrowerName: "Carlos",
      description: "Préstamo corto",
      notes: "",
      currency: "PEN",
      amount: "250.50",
      loanDate: "2026-11-10",
      dueDate: "2026-12-01",
      mode: "existing",
      movementId: "66666666-6666-4666-8666-666666666666",
    });
    expect(createExistingOk.success).toBe(true);

    expect(
      loanCommandSchema.safeParse({
        action: "create",
        requestId: "22222222-2222-4222-8222-222222222224",
        borrowerName: "Carlos",
        description: "Préstamo corto",
        notes: "",
        currency: "PEN",
        amount: "250.50",
        loanDate: "2026-11-10",
        dueDate: "2026-12-01",
        mode: "existing",
        movementId: "66666666-6666-4666-8666-666666666666",
        accountId: "44444444-4444-4444-8444-444444444444",
      }).success
    ).toBe(false);

    expect(
      loanCommandSchema.safeParse({
        action: "create",
        requestId: "22222222-2222-4222-8222-222222222225",
        borrowerName: "Carlos",
        description: "Préstamo corto",
        notes: "",
        currency: "PEN",
        amount: "250.50",
        loanDate: "2026-11-10",
        dueDate: "2026-12-01",
        mode: "new",
      }).success
    ).toBe(false);

    const repayZero = loanCommandSchema.safeParse({
      action: "repay",
      id: "11111111-1111-4111-8111-111111111111",
      requestId: "33333333-3333-4333-8333-333333333333",
      mode: "new",
      accountId: "44444444-4444-4444-8444-444444444444",
      categoryId: "55555555-5555-4555-8555-555555555555",
      principalAmount: "0.00",
      interestAmount: "0.00",
      occurredAt: "2026-11-15T12:00:00Z",
      note: "",
    });
    expect(repayZero.success).toBe(false);
  });

  it("computes remaining principal, state, and deadline", () => {
    expect(remainingPrincipal(baseLoan)).toBe(100000n);
    expect(loanState(baseLoan, "2026-12-04")).toBe("pending");
    expect(loanDeadline(baseLoan, "2026-12-04")).toBe("upcoming");
    expect(loanState(baseLoan, "2026-12-11")).toBe("overdue");

    const partial: Loan = { ...baseLoan, recovered_principal_minor: "40000" };
    expect(remainingPrincipal(partial)).toBe(60000n);
    expect(loanState(partial, "2026-12-04")).toBe("partial");

    const paid: Loan = { ...baseLoan, recovered_principal_minor: "100000" };
    expect(remainingPrincipal(paid)).toBe(0n);
    expect(loanState(paid, "2026-12-15")).toBe("paid");
  });

  it("computes currency-separated stats and monthly series", () => {
    const usdLoan: Loan = {
      ...baseLoan,
      id: "66666666-6666-4666-8666-666666666666",
      currency_code: "USD",
      amount_minor: "50000",
      recovered_principal_minor: "25000",
      recovered_interest_minor: "5000",
      due_date: "2026-11-20",
      repayments: [
        {
          id: "77777777-7777-4777-8777-777777777777",
          origin_id: "88888888-8888-4888-8888-888888888888",
          effective_id: "88888888-8888-4888-8888-888888888888",
          account_id: null,
          principal_minor: "25000",
          interest_minor: "5000",
          amount_minor: "30000",
          active: true,
          created_income: true,
          note: "",
          occurred_at: "2026-11-15T12:00:00Z",
          description: "Devolución",
        },
      ],
    };

    const stats = computeLoanStats([baseLoan, usdLoan], "2026-12-04");
    expect(stats.PEN.totalLentMinor).toBe(100000n);
    expect(stats.PEN.totalPendingMinor).toBe(100000n);
    expect(stats.USD.totalLentMinor).toBe(50000n);
    expect(stats.USD.totalRecoveredPrincipalMinor).toBe(25000n);
    expect(stats.USD.totalRecoveredInterestMinor).toBe(5000n);
    expect(stats.USD.overdueCount).toBe(1);
    expect(stats.USD.recoveryPercent).toBe(50);

    const series = computeLoanMonthlySeries([usdLoan], "USD");
    expect(series).toEqual([
      { month: "2026-11", lentMinor: 50000n, recoveredMinor: 25000n },
    ]);
  });
});

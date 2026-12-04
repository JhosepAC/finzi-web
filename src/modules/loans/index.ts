export { LoansWorkspace } from "./presentation/loans-workspace";
export {
  loanStates,
  loanCommandSchema,
  loanSchema,
  loanCatalogSchema,
  remainingPrincipal,
  loanState,
  loanDeadline,
  computeLoanStats,
  computeLoanMonthlySeries,
  type LoanCommand,
  type Loan,
  type LoanRepayment,
  type LoanCatalog,
  type CurrencyLoanStats,
  type LoanMonthlyPoint,
} from "./domain/loan";

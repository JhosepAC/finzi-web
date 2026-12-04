"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Plus, Search, ArrowUpRight, Pencil, Trash2, Coins, History } from "lucide-react";
import type { Account } from "@/modules/accounts";
import { formatMoney, decimalMoney } from "@/shared/money";
import {
  computeLoanMonthlySeries,
  computeLoanStats,
  loanDeadline,
  loanState,
  loanStates,
  remainingPrincipal,
  type Loan,
  type LoanCatalog,
} from "../domain/loan";
import "./loans.css";

type Currency = "PEN" | "USD";
type CategoryOption = { id: string; name: string; kind: "income" | "expense"; status: string };

export function LoansWorkspace({
  accounts,
  preferredCurrency,
  timezone,
  onChanged,
  setGuard,
  onMovement,
}: {
  accounts: Account[];
  preferredCurrency: Currency;
  timezone: string;
  onChanged: () => Promise<boolean>;
  setGuard: (guard: () => boolean) => void;
  onMovement: (id: string, currency: Currency) => void;
}) {
  const [catalog, setCatalog] = useState<LoanCatalog | null>(null);
  const [categories, setCategories] = useState<CategoryOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [currencyTab, setCurrencyTab] = useState<Currency>(preferredCurrency);

  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState<string>("all");
  const [dueFilter, setDueFilter] = useState<string>("all");
  const [sortBy, setSortBy] = useState<"date" | "amount" | "due">("date");

  const [showCreate, setShowCreate] = useState(false);
  const [editingLoan, setEditingLoan] = useState<Loan | null>(null);
  const [repayingLoan, setRepayingLoan] = useState<Loan | null>(null);
  const [expandedLoanId, setExpandedLoanId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [loansRes, catsRes] = await Promise.all([
        fetch("/api/v1/loans", { cache: "no-store", signal: AbortSignal.timeout(15000) }),
        fetch("/api/v1/categories", { cache: "no-store", signal: AbortSignal.timeout(15000) }),
      ]);
      const loansJson = await loansRes.json();
      if (!loansRes.ok || !loansJson.ok) {
        throw new Error(loansJson.message ?? "No pudimos cargar tus préstamos.");
      }
      setCatalog({ today: loansJson.today, loans: loansJson.loans });
      if (catsRes.ok) {
        const catsJson = await catsRes.json();
        if (Array.isArray(catsJson.categories)) {
          setCategories(catsJson.categories.filter((c: CategoryOption) => c.status === "active"));
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "No pudimos cargar tus préstamos.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch("/api/v1/loans", { cache: "no-store", signal: AbortSignal.timeout(15000) }),
      fetch("/api/v1/categories", { cache: "no-store", signal: AbortSignal.timeout(15000) }),
    ])
      .then(async ([loansRes, catsRes]) => {
        const loansJson = await loansRes.json();
        if (!loansRes.ok || !loansJson.ok) {
          throw new Error(loansJson.message ?? "No pudimos cargar tus préstamos.");
        }
        if (cancelled) return;
        setCatalog({ today: loansJson.today, loans: loansJson.loans });
        if (catsRes.ok) {
          const catsJson = await catsRes.json();
          if (!cancelled && Array.isArray(catsJson.categories)) {
            setCategories(catsJson.categories.filter((c: CategoryOption) => c.status === "active"));
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "No pudimos cargar tus préstamos.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setGuard(() => !submitting);
    return () => setGuard(() => true);
  }, [setGuard, submitting]);

  const activeLoans = useMemo(() => (catalog?.loans ?? []).filter((l) => !l.deleted_at), [catalog]);
  const today = catalog?.today ?? new Date().toISOString().slice(0, 10);

  const statsByCurrency = useMemo(() => computeLoanStats(activeLoans, today), [activeLoans, today]);
  const currentStats = statsByCurrency[currencyTab];
  const monthlySeries = useMemo(() => computeLoanMonthlySeries(activeLoans, currencyTab), [activeLoans, currencyTab]);

  const filteredLoans = useMemo(() => {
    const q = query.trim().toLowerCase();
    return activeLoans
      .filter((l) => l.currency_code === currencyTab)
      .filter((l) => {
        if (!q) return true;
        return l.borrower_name.toLowerCase().includes(q) || l.description.toLowerCase().includes(q);
      })
      .filter((l) => (stateFilter === "all" ? true : loanState(l, today) === stateFilter))
      .filter((l) => {
        if (dueFilter === "all") return true;
        return loanDeadline(l, today) === dueFilter;
      })
      .sort((a, b) => {
        if (sortBy === "amount") {
          return Number(BigInt(b.amount_minor) - BigInt(a.amount_minor));
        }
        if (sortBy === "due") {
          if (!a.due_date && !b.due_date) return 0;
          if (!a.due_date) return 1;
          if (!b.due_date) return -1;
          return a.due_date.localeCompare(b.due_date);
        }
        return b.loan_date.localeCompare(a.loan_date);
      });
  }, [activeLoans, currencyTab, query, stateFilter, dueFilter, sortBy, today]);

  async function sendCommand(payload: Record<string, unknown>, successMsg: string) {
    setSubmitting(true);
    setStatusMessage("");
    setError("");
    try {
      const res = await fetch("/api/v1/loans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json.message ?? "No pudimos completar la operación.");
      }
      setStatusMessage(successMsg);
      await loadData();
      await onChanged();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Ocurrió un error al guardar.");
      return false;
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCreateOrUpdate(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const borrowerName = String(fd.get("borrowerName") ?? "");
    const description = String(fd.get("description") ?? "");
    const notes = String(fd.get("notes") ?? "");
    const currency = String(fd.get("currency") ?? currencyTab) as Currency;
    const amount = String(fd.get("amount") ?? "");
    const loanDate = String(fd.get("loanDate") ?? today);
    const dueDateRaw = String(fd.get("dueDate") ?? "").trim();
    const dueDate = dueDateRaw ? dueDateRaw : null;
    const accountIdRaw = String(fd.get("accountId") ?? "").trim();
    const categoryIdRaw = String(fd.get("categoryId") ?? "").trim();

    if (editingLoan) {
      const ok = await sendCommand(
        {
          action: "update",
          id: editingLoan.id,
          expectedVersion: editingLoan.version,
          borrowerName,
          description,
          notes,
          currency: editingLoan.currency_code,
          amount,
          loanDate,
          dueDate,
        },
        "Préstamo actualizado correctamente."
      );
      if (ok) setEditingLoan(null);
    } else {
      const ok = await sendCommand(
        {
          action: "create",
          requestId: crypto.randomUUID(),
          borrowerName,
          description,
          notes,
          currency,
          amount,
          loanDate,
          dueDate,
          accountId: accountIdRaw || null,
          categoryId: categoryIdRaw || null,
          occurredAt: accountIdRaw ? new Date(`${loanDate}T12:00:00Z`).toISOString() : null,
        },
        "Préstamo registrado correctamente."
      );
      if (ok) setShowCreate(false);
    }
  }

  async function handleRepay(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!repayingLoan) return;
    const fd = new FormData(e.currentTarget);
    const accountId = String(fd.get("accountId") ?? "");
    const categoryId = String(fd.get("categoryId") ?? "");
    const principalAmount = String(fd.get("principalAmount") ?? "0");
    const interestAmount = String(fd.get("interestAmount") ?? "0");
    const note = String(fd.get("note") ?? "");
    const occurredDate = String(fd.get("occurredDate") ?? today);

    const ok = await sendCommand(
      {
        action: "repay",
        id: repayingLoan.id,
        requestId: crypto.randomUUID(),
        mode: "new",
        accountId,
        categoryId,
        principalAmount,
        interestAmount,
        occurredAt: new Date(`${occurredDate}T12:00:00Z`).toISOString(),
        note,
      },
      "Devolución registrada correctamente."
    );
    if (ok) setRepayingLoan(null);
  }

  const activeAccountsForCurrency = (cur: Currency) =>
    accounts.filter((a) => a.status === "active" && a.currency_code === cur);
  const expenseCategories = categories.filter((c) => c.kind === "expense");
  const incomeCategories = categories.filter((c) => c.kind === "income");

  return (
    <section className="loans-workspace" aria-label="Préstamos por cobrar">
      <div className="loans-header">
        <div className="loans-currency-tabs" role="group" aria-label="Moneda de préstamos">
          {(["PEN", "USD"] as const).map((cur) => (
            <button
              key={cur}
              type="button"
              aria-pressed={currencyTab === cur}
              onClick={() => setCurrencyTab(cur)}
            >
              {cur}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="button button-primary"
          onClick={() => {
            setEditingLoan(null);
            setShowCreate((v) => !v);
          }}
        >
          <Plus size={16} aria-hidden="true" />
          Nuevo préstamo
        </button>
      </div>

      {error && (
        <div role="alert" className="overview-error">
          {error}
        </div>
      )}
      {statusMessage && (
        <div role="status" className="home-status">
          {statusMessage}
        </div>
      )}

      <div className="loans-stats-grid">
        <article className="loans-stat-card">
          <span>Total prestado ({currencyTab})</span>
          <strong>{formatMoney(currentStats.totalLentMinor, currencyTab)}</strong>
          <small>{currentStats.activeCount} préstamos activos</small>
        </article>
        <article className="loans-stat-card">
          <span>Pendiente por recuperar</span>
          <strong>{formatMoney(currentStats.totalPendingMinor, currencyTab)}</strong>
          <small>
            {currentStats.overdueCount} vencidos · {currentStats.upcomingCount} próximos
          </small>
        </article>
        <article className="loans-stat-card">
          <span>Capital recuperado</span>
          <strong>{formatMoney(currentStats.totalRecoveredPrincipalMinor, currencyTab)}</strong>
          <small>{currentStats.recoveryPercent.toFixed(1)}% recuperado</small>
        </article>
        <article className="loans-stat-card">
          <span>Intereses cobrados</span>
          <strong>{formatMoney(currentStats.totalRecoveredInterestMinor, currencyTab)}</strong>
          <small>Diferenciado del capital</small>
        </article>
      </div>

      {monthlySeries.length > 0 && (
        <section className="home-panel loans-evolution" aria-label="Evolución de préstamos y recuperaciones">
          <h2>Evolución mensual ({currencyTab})</h2>
          <div className="loans-evolution-bars">
            {monthlySeries.map((pt) => (
              <div key={pt.month} className="loans-evolution-item">
                <strong>{pt.month}</strong>
                <span>Prestado: {formatMoney(pt.lentMinor, currencyTab)}</span>
                <span>Recuperado: {formatMoney(pt.recoveredMinor, currencyTab)}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {(showCreate || editingLoan) && (
        <form className="loans-form" onSubmit={handleCreateOrUpdate}>
          <h2>{editingLoan ? `Editar préstamo a ${editingLoan.borrower_name}` : "Registrar nuevo préstamo"}</h2>
          <div className="loans-form-grid">
            <label>
              Persona que recibe el dinero
              <input
                name="borrowerName"
                required
                maxLength={150}
                defaultValue={editingLoan?.borrower_name ?? ""}
                placeholder="Ej. Carlos Pérez"
              />
            </label>
            <label>
              Motivo o descripción
              <input
                name="description"
                required
                maxLength={200}
                defaultValue={editingLoan?.description ?? ""}
                placeholder="Ej. Préstamo personal"
              />
            </label>
            <label>
              Moneda
              <select name="currency" defaultValue={editingLoan?.currency_code ?? currencyTab} disabled={Boolean(editingLoan)}>
                <option value="PEN">PEN (Soles)</option>
                <option value="USD">USD (Dólares)</option>
              </select>
            </label>
            <label>
              Importe
              <input
                name="amount"
                required
                inputMode="decimal"
                defaultValue={editingLoan ? decimalMoney(BigInt(editingLoan.amount_minor)) : ""}
                placeholder="0.00"
              />
            </label>
            <label>
              Fecha del préstamo
              <input name="loanDate" type="date" required defaultValue={editingLoan?.loan_date ?? today} />
            </label>
            <label>
              Fecha de vencimiento (opcional)
              <input name="dueDate" type="date" defaultValue={editingLoan?.due_date ?? ""} />
            </label>
          </div>

          {!editingLoan && (
            <div className="loans-form-grid">
              <label>
                Cuenta de salida (opcional)
                <select name="accountId" defaultValue="">
                  <option value="">Sin vincular cuenta</option>
                  {activeAccountsForCurrency(currencyTab).map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.name} ({formatMoney(BigInt(acc.balance_minor), acc.currency_code)})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Categoría de salida (si vinculas cuenta)
                <select name="categoryId" defaultValue="">
                  <option value="">Elige una categoría</option>
                  {expenseCategories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          <label>
            Notas adicionales
            <textarea name="notes" rows={2} maxLength={2000} defaultValue={editingLoan?.notes ?? ""} />
          </label>

          <div className="loans-card-actions">
            <button type="submit" className="button button-primary" disabled={submitting}>
              {submitting ? "Guardando..." : editingLoan ? "Guardar cambios" : "Registrar préstamo"}
            </button>
            <button
              type="button"
              className="button button-secondary"
              onClick={() => {
                setShowCreate(false);
                setEditingLoan(null);
              }}
            >
              Cancelar
            </button>
          </div>
        </form>
      )}

      {repayingLoan && (
        <form className="loans-form" onSubmit={handleRepay}>
          <h2>Registrar devolución de {repayingLoan.borrower_name}</h2>
          <p>
            Saldo pendiente de capital:{" "}
            <strong>{formatMoney(remainingPrincipal(repayingLoan), repayingLoan.currency_code)}</strong>
          </p>
          <div className="loans-form-grid">
            <label>
              Cuenta de ingreso
              <select name="accountId" required defaultValue="">
                <option value="">Elige una cuenta</option>
                {activeAccountsForCurrency(repayingLoan.currency_code).map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name} ({formatMoney(BigInt(acc.balance_minor), acc.currency_code)})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Categoría de ingreso
              <select name="categoryId" required defaultValue="">
                <option value="">Elige una categoría</option>
                {incomeCategories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Capital devuelto
              <input
                name="principalAmount"
                required
                inputMode="decimal"
                defaultValue={decimalMoney(remainingPrincipal(repayingLoan))}
              />
            </label>
            <label>
              Interés cobrado (opcional)
              <input name="interestAmount" required inputMode="decimal" defaultValue="0.00" />
            </label>
            <label>
              Fecha de devolución
              <input name="occurredDate" type="date" required defaultValue={today} />
            </label>
          </div>
          <label>
            Observaciones
            <input name="note" maxLength={1000} placeholder="Ej. Transferencia Yape / Plin" />
          </label>
          <div className="loans-card-actions">
            <button type="submit" className="button button-primary" disabled={submitting}>
              {submitting ? "Registrando..." : "Confirmar devolución"}
            </button>
            <button type="button" className="button button-secondary" onClick={() => setRepayingLoan(null)}>
              Cancelar
            </button>
          </div>
        </form>
      )}

      <section className="home-panel loans-filters" aria-label="Filtros de préstamos">
        <label>
          Buscar persona o motivo
          <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Nombre o descripción..."
            />
          </div>
        </label>
        <label>
          Estado
          <select value={stateFilter} onChange={(e) => setStateFilter(e.target.value)}>
            <option value="all">Todos</option>
            <option value="pending">Pendiente</option>
            <option value="partial">Parcialmente pagado</option>
            <option value="overdue">Vencido</option>
            <option value="paid">Pagado</option>
          </select>
        </label>
        <label>
          Vencimiento
          <select value={dueFilter} onChange={(e) => setDueFilter(e.target.value)}>
            <option value="all">Todos</option>
            <option value="overdue">Vencidos</option>
            <option value="upcoming">Próximos 7 días</option>
            <option value="later">Posteriores</option>
            <option value="none">Sin fecha</option>
          </select>
        </label>
        <label>
          Ordenar por
          <select value={sortBy} onChange={(e) => setSortBy(e.target.value as "date" | "amount" | "due")}>
            <option value="date">Fecha del préstamo</option>
            <option value="amount">Importe</option>
            <option value="due">Próximo vencimiento</option>
          </select>
        </label>
      </section>

      {loading ? (
        <p role="status">Cargando préstamos...</p>
      ) : filteredLoans.length === 0 ? (
        <p className="home-empty">No hay préstamos registrados en {currencyTab} con los filtros actuales.</p>
      ) : (
        <div className="loans-list">
          {filteredLoans.map((loan) => {
            const st = loanState(loan, today);
            const pending = remainingPrincipal(loan);
            const isExpanded = expandedLoanId === loan.id;
            return (
              <article key={loan.id} className="loans-card">
                <div className="loans-card-top">
                  <div className="loans-card-title">
                    <strong>{loan.borrower_name}</strong>
                    <span>{loan.description}</span>
                    <div className="loans-card-meta">
                      <span>Prestado: {loan.loan_date}</span>
                      <span>Vence: {loan.due_date ?? "Sin fecha"}</span>
                      <span>Original: {formatMoney(BigInt(loan.amount_minor), loan.currency_code)}</span>
                      <span>Recuperado: {formatMoney(BigInt(loan.recovered_principal_minor), loan.currency_code)}</span>
                      <span>Pendiente: {formatMoney(pending, loan.currency_code)}</span>
                    </div>
                  </div>
                  <span className={`loans-badge loans-badge-${st}`}>{loanStates[st]}</span>
                </div>

                {loan.notes && <p style={{ fontSize: "0.86rem", opacity: 0.85 }}>{loan.notes}</p>}

                <div className="loans-card-actions">
                  {pending > 0n && (
                    <button
                      type="button"
                      className="button button-primary"
                      onClick={() => setRepayingLoan(loan)}
                    >
                      <Coins size={15} aria-hidden="true" />
                      Registrar devolución
                    </button>
                  )}
                  <button
                    type="button"
                    className="button button-secondary"
                    onClick={() => {
                      setShowCreate(false);
                      setEditingLoan(loan);
                    }}
                  >
                    <Pencil size={15} aria-hidden="true" />
                    Editar
                  </button>
                  <button
                    type="button"
                    className="button button-secondary"
                    onClick={() => setExpandedLoanId(isExpanded ? null : loan.id)}
                  >
                    <History size={15} aria-hidden="true" />
                    {isExpanded ? "Ocultar abonos" : `Abonos (${loan.repayments.length})`}
                  </button>
                  {loan.disbursement_transaction_id && (
                    <button
                      type="button"
                      className="button button-secondary"
                      onClick={() => onMovement(loan.disbursement_transaction_id!, loan.currency_code)}
                    >
                      <ArrowUpRight size={15} aria-hidden="true" />
                      Ver salida
                    </button>
                  )}
                  <button
                    type="button"
                    className="button button-secondary"
                    onClick={() => {
                      void sendCommand(
                        { action: "delete", id: loan.id, expectedVersion: loan.version },
                        "Préstamo eliminado."
                      );
                    }}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                    Eliminar
                  </button>
                </div>

                {isExpanded && (
                  <div className="loans-repayments">
                    {loan.repayments.length === 0 ? (
                      <p style={{ fontSize: "0.84rem", opacity: 0.75 }}>Aún no hay devoluciones registradas.</p>
                    ) : (
                      loan.repayments.map((rep) => (
                        <div key={rep.id} className="loans-repayment-row">
                          <div>
                            <strong>
                              {formatMoney(BigInt(rep.amount_minor), loan.currency_code)}
                            </strong>{" "}
                            (Capital: {formatMoney(BigInt(rep.principal_minor), loan.currency_code)} · Interés:{" "}
                            {formatMoney(BigInt(rep.interest_minor), loan.currency_code)})
                            <div style={{ fontSize: "0.78rem", opacity: 0.78 }}>
                              {new Intl.DateTimeFormat("es-PE", { dateStyle: "medium", timeZone: timezone }).format(
                                new Date(rep.occurred_at)
                              )}
                              {rep.note ? ` · ${rep.note}` : ""}
                              {!rep.active ? " · Anulado" : ""}
                            </div>
                          </div>
                          <div className="loans-card-actions">
                            <button
                              type="button"
                              className="button button-secondary"
                              onClick={() => onMovement(rep.effective_id, loan.currency_code)}
                            >
                              Ver movimiento
                            </button>
                            {rep.active && rep.created_income && (
                              <button
                                type="button"
                                className="button button-secondary"
                                onClick={() =>
                                  void sendCommand(
                                    { action: "voidrepay", id: loan.id, repaymentId: rep.id },
                                    "Devolución anulada."
                                  )
                                }
                              >
                                Anular
                              </button>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

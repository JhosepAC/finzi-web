"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  CalendarDays,
  Check,
  LayoutGrid,
  List,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { Account } from "@/modules/accounts";
import { Toast } from "@/shared/ui";
import { formatMoney, type Currency } from "@/shared/money";
import {
  computeLoanMonthlySeries,
  computeLoanStats,
  loanCatalogSchema,
  loanCommandSchema,
  loanDeadline,
  loanState,
  loanStates,
  remainingPrincipal,
  type Loan,
  type LoanCatalog,
} from "../domain/loan";
import { LoanEditor } from "./loan-editor";
import { LoanRepaymentForm } from "./loan-repayment";
import "./loans.css";

const formatShortDate = (value: string) =>
  new Intl.DateTimeFormat("es-PE", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${value}T00:00:00Z`));

function initials(name: string) {
  return name
    .trim()
    .split(/\s+/)
    .map((p) => Array.from(p)[0] ?? "")
    .slice(0, 2)
    .join("")
    .toUpperCase() || "P";
}

type DialogState =
  | { kind: "editor"; loan: Loan | null }
  | { kind: "repay"; loan: Loan }
  | { kind: "delete"; loan: Loan };

export function LoansWorkspace({
  accounts,
  preferredCurrency,
  timezone,
  onChanged,
  setGuard,
  onMovement,
  onAccounts,
  onCategories,
}: {
  accounts: Account[];
  preferredCurrency: Currency;
  timezone: string;
  onChanged: () => Promise<boolean>;
  setGuard: (guard: () => boolean) => void;
  onMovement: (id: string, currency: Currency) => void;
  onAccounts: () => void;
  onCategories: () => void;
}) {
  const [catalog, setCatalog] = useState<LoanCatalog | null>(null);
  const [currency, setCurrency] = useState<Currency>(preferredCurrency);
  const [statusFilter, setStatusFilter] = useState("");
  const [dueFilter, setDueFilter] = useState("");
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<"due" | "date" | "amount" | "name">("due");
  const [view, setView] = useState<"cards" | "list">("cards");
  const [visible, setVisible] = useState(12);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState<unknown>(null);

  const submitting = useRef(false);
  const formDialog = useRef<HTMLDialogElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const dirty = useRef(false);

  const busy = pending || uncertain !== null;

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const options = {
        cache: "no-store" as const,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      };
      const res = await fetch("/api/v1/loans", options);
      if (!res.ok) throw new Error();
      const parsed = loanCatalogSchema.parse(await res.json());
      if (signal?.aborted) return false;
      setCatalog(parsed);
      setError("");
      return true;
    } catch {
      if (!signal?.aborted) {
        setError("No pudimos actualizar tus préstamos. Se conservan los últimos datos; reintenta antes de registrar devoluciones.");
      }
      return false;
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void load(controller.signal);
    });
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (error) feedback.current?.focus();
  }, [error]);

  useEffect(() => {
    if (dialog) {
      if (!formDialog.current?.open) formDialog.current?.showModal();
    } else {
      formDialog.current?.close();
    }
  }, [dialog]);

  useEffect(() => {
    const hasUnsaved = Boolean(dialog) || busy;
    const guard = () =>
      busy
        ? false
        : !hasUnsaved ||
          window.confirm("Hay un formulario de préstamo sin guardar. ¿Quieres salir y descartar los cambios?");
    setGuard(guard);
    const unload = (event: BeforeUnloadEvent) => {
      if (hasUnsaved) event.preventDefault();
    };
    const onFocus = () => {
      if (!hasUnsaved) void load();
    };
    window.addEventListener("beforeunload", unload);
    window.addEventListener("focus", onFocus);
    return () => {
      setGuard(() => true);
      window.removeEventListener("beforeunload", unload);
      window.removeEventListener("focus", onFocus);
    };
  }, [dialog, busy, load, setGuard]);

  function openDialog(next: DialogState) {
    if (busy || loading) return;
    if (dialog && dirty.current && !window.confirm("¿Descartar el formulario sin guardar?")) return;
    opener.current = document.activeElement as HTMLElement;
    dirty.current = false;
    setError("");
    setMessage("");
    setDialog(next);
  }

  function closeDialog(force = false) {
    if (!force && (busy || (dirty.current && !window.confirm("¿Descartar los cambios sin guardar?")))) return;
    setDialog(null);
    setError("");
    setUncertain(null);
    dirty.current = false;
    requestAnimationFrame(() => opener.current?.isConnected && opener.current.focus({ preventScroll: true }));
  }

  async function execute(input: unknown) {
    if (submitting.current) return;
    const parsed = loanCommandSchema.safeParse(input);
    if (!parsed.success) {
      setError(
        parsed.error.issues[0]?.message ??
          "Revisa los datos del formulario antes de guardar."
      );
      return;
    }

    submitting.current = true;
    setPending(true);
    setError("");
    setMessage("");
    try {
      const res = await fetch("/api/v1/loans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed.data),
        signal: AbortSignal.timeout(20000),
      });
      const body = await res.json();
      if (!res.ok) {
        if (res.status >= 500) {
          setUncertain(parsed.data);
          setError(body.message ?? "No pudimos confirmar el guardado. Reintenta la misma operación.");
        } else {
          setUncertain(null);
          setError(body.message ?? "Revisa los datos e inténtalo de nuevo.");
        }
        return;
      }

      setUncertain(null);
      setDialog(null);
      dirty.current = false;
      if ("currency" in parsed.data) setCurrency(parsed.data.currency);
      setMessage(
        {
          create: "Préstamo registrado y vinculado al movimiento de salida.",
          update: "Préstamo actualizado.",
          delete: "Préstamo eliminado de la lista. Los movimientos asociados se conservan.",
          repay: "Devolución registrada y saldo pendiente actualizado.",
          unlink: "Devolución desvinculada. El ingreso y el saldo de cuenta se conservan.",
          voidrepay: "Ingreso anulado. El importe vuelve a estar pendiente por recuperar.",
        }[parsed.data.action]
      );
      await load();
      await onChanged();
    } catch {
      setUncertain(parsed.data);
      setError("No pudimos confirmar el guardado. Reintenta la misma operación; no se duplicará.");
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  const today = catalog?.today ?? new Date().toISOString().slice(0, 10);
  const activeLoans = useMemo(
    () => (catalog?.loans ?? []).filter((l) => !l.deleted_at),
    [catalog]
  );
  const currencyLoans = useMemo(
    () => activeLoans.filter((l) => l.currency_code === currency),
    [activeLoans, currency]
  );

  const statsByCurrency = useMemo(
    () => computeLoanStats(activeLoans, today),
    [activeLoans, today]
  );
  const stats = statsByCurrency[currency];
  const monthlySeries = useMemo(
    () => computeLoanMonthlySeries(activeLoans, currency),
    [activeLoans, currency]
  );

  const occupiedMovements = useMemo(
    () =>
      new Set([
        ...(catalog?.occupied_movements ?? []),
        ...(catalog?.loans ?? []).flatMap((l) =>
          l.repayments.filter((r) => r.active).map((r) => r.effective_id)
        ),
      ]),
    [catalog]
  );

  const matches = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("es");
    return currencyLoans
      .filter((l) => {
        if (!q) return true;
        return `${l.borrower_name} ${l.description}`.toLocaleLowerCase("es").includes(q);
      })
      .filter((l) => (!statusFilter ? true : loanState(l, today) === statusFilter))
      .filter((l) => (!dueFilter ? true : loanDeadline(l, today) === dueFilter))
      .sort((a, b) => {
        if (sortBy === "amount") {
          const ra = remainingPrincipal(a);
          const rb = remainingPrincipal(b);
          return ra > rb ? -1 : ra < rb ? 1 : a.id.localeCompare(b.id);
        }
        if (sortBy === "name") {
          return a.borrower_name.localeCompare(b.borrower_name, "es");
        }
        if (sortBy === "date") {
          return b.loan_date.localeCompare(a.loan_date) || b.created_at.localeCompare(a.created_at);
        }
        return (
          (a.due_date ?? "9999-12-31").localeCompare(b.due_date ?? "9999-12-31") ||
          a.borrower_name.localeCompare(b.borrower_name, "es")
        );
      });
  }, [currencyLoans, query, statusFilter, dueFilter, sortBy, today]);

  const overdueAmount = useMemo(
    () =>
      currencyLoans
        .filter((l) => loanDeadline(l, today) === "overdue")
        .reduce((sum, l) => sum + remainingPrincipal(l), 0n),
    [currencyLoans, today]
  );

  function resetFilters() {
    setQuery("");
    setStatusFilter("");
    setDueFilter("");
    setVisible(12);
  }

  return (
    <div className="loan-workspace" aria-busy={pending}>
      <div className="loan-toolbar">
        <div className="loan-currency">
          <label htmlFor="loan-currency">Mostrar en</label>
          <select
            id="loan-currency"
            value={currency}
            disabled={Boolean(dialog) || busy}
            onChange={(e) => {
              setCurrency(e.target.value as Currency);
              setVisible(12);
            }}
          >
            <option value="PEN">Soles · PEN</option>
            <option value="USD">Dólares · USD</option>
          </select>
        </div>

        <button
          type="button"
          className="button button-secondary"
          disabled={loading || Boolean(dialog) || busy}
          onClick={() => {
            setLoading(true);
            void load();
          }}
        >
          <RefreshCw size={16} aria-hidden="true" />
          Actualizar
        </button>

        <button
          type="button"
          className="button"
          disabled={loading || busy || Boolean(dialog)}
          onClick={() => openDialog({ kind: "editor", loan: null })}
        >
          <Plus size={18} aria-hidden="true" />
          Registrar préstamo
        </button>
      </div>

      <Toast message={message} type="success" onClose={() => setMessage("")} />

      {!dialog && error && (
        <div role="alert" tabIndex={-1} ref={feedback} className="loan-error">
          {error}{" "}
          {uncertain !== null ? (
            <button type="button" disabled={pending} onClick={() => void execute(uncertain)}>
              Reintentar el mismo guardado
            </button>
          ) : (
            <button
              type="button"
              disabled={loading}
              onClick={() => {
                setLoading(true);
                void load();
              }}
            >
              Reintentar actualización
            </button>
          )}
        </div>
      )}

      <dialog
        ref={formDialog}
        className="finzi-dialog loan-dialog"
        aria-labelledby={
          dialog?.kind === "repay"
            ? "loan-repay-title"
            : dialog?.kind === "delete"
              ? "loan-delete-title"
              : "loan-editor-title"
        }
        onChangeCapture={() => {
          dirty.current = true;
        }}
        onCancel={(e) => {
          e.preventDefault();
          closeDialog();
        }}
      >
        <button
          type="button"
          className="home-icon-button loan-dialog-close"
          aria-label="Cerrar formulario de préstamo"
          disabled={busy}
          onClick={() => closeDialog()}
        >
          <X size={20} />
        </button>

        {dialog?.kind === "editor" && (
          <LoanEditor
            key={dialog.loan?.id ?? "create"}
            loan={dialog.loan}
            accounts={accounts}
            occupied={occupiedMovements}
            currency={currency}
            today={today}
            timezone={timezone}
            locked={busy}
            onSave={(cmd) => void execute(cmd)}
            onCancel={() => closeDialog()}
            onAccounts={() => {
              closeDialog(true);
              onAccounts();
            }}
          />
        )}

        {dialog?.kind === "repay" && (
          <LoanRepaymentForm
            key={dialog.loan.id}
            loan={dialog.loan}
            accounts={accounts}
            occupied={occupiedMovements}
            timezone={timezone}
            locked={busy}
            onSave={(cmd) => void execute(cmd)}
            onCancel={() => closeDialog()}
            onAccounts={() => {
              closeDialog(true);
              onAccounts();
            }}
            onCategories={() => {
              closeDialog(true);
              onCategories();
            }}
          />
        )}

        {dialog?.kind === "delete" && (
          <section className="loan-editor" aria-labelledby="loan-delete-title">
            <div className="loan-section-heading">
              <h2 id="loan-delete-title">Eliminar préstamo</h2>
            </div>
            <p style={{ fontSize: "14px", lineHeight: 1.7, margin: "0 0 18px" }}>
              ¿Eliminar el préstamo a <strong>{dialog.loan.borrower_name}</strong> ({dialog.loan.description})? El
              movimiento de salida se conservará como préstamo en tus cuentas.
            </p>
            <div className="loan-actions">
              <button type="button" className="button button-secondary" onClick={() => closeDialog(true)}>
                Cancelar
              </button>
              <button
                type="button"
                className="button button-danger"
                disabled={busy}
                onClick={() =>
                  void execute({
                    action: "delete",
                    id: dialog.loan.id,
                    expectedVersion: dialog.loan.version,
                  })
                }
              >
                Eliminar préstamo
              </button>
            </div>
          </section>
        )}

        {dialog && error && (
          <div role="alert" tabIndex={-1} ref={feedback} className="loan-error">
            {error}{" "}
            {uncertain !== null && (
              <button type="button" disabled={pending} onClick={() => void execute(uncertain)}>
                Reintentar el mismo guardado
              </button>
            )}
          </div>
        )}
        {pending && (
          <p role="status" className="loan-dialog-saving">
            Guardando…
          </p>
        )}
      </dialog>

      {loading && !catalog ? (
        <div className="loan-loading" role="status">
          Cargando tus préstamos por cobrar…
        </div>
      ) : (
        catalog && (
          <>
            <div className="loan-overview">
              <section className="loan-summary" aria-label={`Resumen de préstamos en ${currency}`}>
                <div className="loan-summary-main">
                  <div className="loan-summary-head">
                    <h2>Pendiente por recuperar</h2>
                    <span className="loan-summary-pill">
                      <ArrowUpRight size={14} aria-hidden="true" />
                      {stats.activeCount} {stats.activeCount === 1 ? "activo" : "activos"}
                    </span>
                  </div>
                  <strong>{formatMoney(stats.totalPendingMinor, currency)}</strong>
                  <p>
                    {currencyLoans.length}{" "}
                    {currencyLoans.length === 1 ? "préstamo registrado" : "préstamos registrados"} en {currency} ·
                    recuperar capital no se mezcla con ingresos ordinarios.
                  </p>
                </div>

                <dl>
                  <div>
                    <dt>Total prestado</dt>
                    <dd>{formatMoney(stats.totalLentMinor, currency)}</dd>
                  </div>
                  <div>
                    <dt>Capital recuperado</dt>
                    <dd>
                      {formatMoney(stats.totalRecoveredPrincipalMinor, currency)}
                      <small>{stats.recoveryPercent.toFixed(1)}% del capital</small>
                    </dd>
                  </div>
                  <div>
                    <dt>Intereses cobrados</dt>
                    <dd>
                      {formatMoney(stats.totalRecoveredInterestMinor, currency)}
                      <small>Separado del capital</small>
                    </dd>
                  </div>
                  <div>
                    <dt>Vencidos</dt>
                    <dd>
                      {stats.overdueCount}
                      <small>
                        {formatMoney(overdueAmount, currency)} · {stats.upcomingCount} en 7 días
                      </small>
                    </dd>
                  </div>
                </dl>
              </section>

              <section className="loan-recovery-panel" aria-label="Evolución y recuperación">
                <div>
                  <h2>Recuperación de cartera</h2>
                  <div className="loan-recovery-rate">
                    <strong>{stats.recoveryPercent.toFixed(1)}%</strong>
                    <span>{stats.upcomingCount} próximos a vencer</span>
                  </div>
                </div>

                {monthlySeries.length > 0 ? (
                  <ul className="loan-evolution-list" aria-label="Evolución mensual de préstamos y recuperaciones">
                    {monthlySeries.slice(-4).map((pt) => (
                      <li key={pt.month}>
                        <strong>{pt.month}</strong>
                        <div className="loan-evolution-values">
                          <span>Prestado: {formatMoney(pt.lentMinor, currency)}</span>
                          <span>Rec.: {formatMoney(pt.recoveredMinor, currency)}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="loan-evolution-empty">
                    Cuando registres préstamos y devoluciones en {currency}, aquí verás la evolución mensual de salidas y
                    capital recuperado.
                  </p>
                )}
              </section>
            </div>

            <section aria-labelledby="loan-list-title">
              <div className="loan-section-heading">
                <h2 id="loan-list-title">Tus préstamos</h2>
                <div className="loan-list-tools">
                  <span>
                    {matches.length} de {currencyLoans.length}
                  </span>
                  <div className="loan-view-switch" role="group" aria-label="Vista de préstamos">
                    <button
                      type="button"
                      aria-label="Vista de tarjetas"
                      aria-pressed={view === "cards"}
                      onClick={() => setView("cards")}
                    >
                      <LayoutGrid size={17} />
                    </button>
                    <button
                      type="button"
                      aria-label="Vista de lista"
                      aria-pressed={view === "list"}
                      onClick={() => setView("list")}
                    >
                      <List size={17} />
                    </button>
                  </div>
                </div>
              </div>

              <div className="loan-filters">
                <label className="loan-field">
                  Buscar
                  <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                    <Search
                      size={15}
                      aria-hidden="true"
                      style={{ position: "absolute", left: "12px", opacity: 0.6, pointerEvents: "none" }}
                    />
                    <input
                      type="search"
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setVisible(12);
                      }}
                      placeholder="Persona o motivo"
                      style={{ paddingLeft: "36px", width: "100%" }}
                    />
                  </div>
                </label>

                <label className="loan-field">
                  Estado
                  <select
                    value={statusFilter}
                    onChange={(e) => {
                      setStatusFilter(e.target.value);
                      setVisible(12);
                    }}
                  >
                    <option value="">Todos</option>
                    {Object.entries(loanStates).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="loan-field">
                  Vencimiento
                  <select
                    value={dueFilter}
                    onChange={(e) => {
                      setDueFilter(e.target.value);
                      setVisible(12);
                    }}
                  >
                    <option value="">Todos</option>
                    <option value="overdue">Vencidos</option>
                    <option value="upcoming">Hoy y próximos 7 días</option>
                    <option value="later">Más adelante</option>
                    <option value="none">Sin fecha</option>
                  </select>
                </label>

                <label className="loan-field">
                  Ordenar
                  <select
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value as "due" | "date" | "amount" | "name")}
                  >
                    <option value="due">Próximo vencimiento</option>
                    <option value="date">Fecha del préstamo</option>
                    <option value="amount">Mayor saldo pendiente</option>
                    <option value="name">Persona (A–Z)</option>
                  </select>
                </label>

                {(statusFilter || dueFilter || query) && (
                  <button type="button" className="loan-text-button" onClick={resetFilters}>
                    Limpiar filtros
                  </button>
                )}
              </div>

              {!currencyLoans.length ? (
                <div className="loan-empty">
                  <ArrowUpRight size={34} aria-hidden="true" />
                  <h3>Lleva el control de lo que te deben.</h3>
                  <p>
                    Registra cada préstamo con su fecha y vencimiento, registra la salida como un movimiento nuevo o
                    vincula un gasto existente, y registra abonos diferenciando capital e intereses.
                  </p>
                  <button
                    type="button"
                    className="button"
                    disabled={loading || busy || Boolean(dialog)}
                    onClick={() => openDialog({ kind: "editor", loan: null })}
                  >
                    Registrar tu primer préstamo en {currency}
                  </button>
                </div>
              ) : !matches.length ? (
                <div className="loan-empty">
                  <h3>No hay préstamos con estos filtros.</h3>
                  <p>Prueba cambiando el estado, el vencimiento o la búsqueda por persona.</p>
                  <button type="button" className="button button-secondary" onClick={resetFilters}>
                    Limpiar filtros
                  </button>
                </div>
              ) : (
                <>
                  <div className={`loan-grid ${view}`}>
                    {matches.slice(0, visible).map((loan) => {
                      const state = loanState(loan, today);
                      const timing = loanDeadline(loan, today);
                      const pending = remainingPrincipal(loan);
                      const expanded = expandedId === loan.id;
                      const progress = Number(
                        (BigInt(loan.recovered_principal_minor) * 10000n) / BigInt(loan.amount_minor)
                      );

                      return (
                        <article className={`loan-card ${state}`} key={loan.id}>
                          <div className="loan-card-heading">
                            <span className="loan-avatar" aria-hidden="true">
                              {initials(loan.borrower_name)}
                            </span>
                            <div>
                              <h3>{loan.borrower_name}</h3>
                              <p>{loan.description}</p>
                            </div>
                            <span className={`loan-badge ${state}`}>
                              {state === "paid" && <Check size={13} aria-hidden="true" />}
                              {loanStates[state]}
                            </span>
                          </div>

                          <div className="loan-amount">
                            <span>Pendiente por cobrar</span>
                            <strong>{formatMoney(pending, currency)}</strong>
                            <small>
                              de {formatMoney(BigInt(loan.amount_minor), currency)} · recuperado{" "}
                              {formatMoney(BigInt(loan.recovered_principal_minor), currency)}
                              {BigInt(loan.recovered_interest_minor) > 0n
                                ? ` · interés ${formatMoney(BigInt(loan.recovered_interest_minor), currency)}`
                                : ""}
                            </small>
                          </div>

                          <progress
                            className="loan-progress"
                            max={10000}
                            value={progress}
                            aria-label={`Capital recuperado de ${loan.borrower_name}`}
                          />

                          <div className={`loan-deadline ${timing}`}>
                            <CalendarDays size={16} aria-hidden="true" />
                            <span>
                              {loan.due_date
                                ? `${
                                    timing === "overdue"
                                      ? "Vencido desde el "
                                      : timing === "upcoming"
                                        ? "Vence el "
                                        : "Vencimiento: "
                                  }${formatShortDate(loan.due_date)}`
                                : "Sin fecha de vencimiento"}
                            </span>
                          </div>

                          <div className="loan-card-dates">
                            <span>Prestado el {formatShortDate(loan.loan_date)}</span>
                            <span>
                              {loan.repayments.length}{" "}
                              {loan.repayments.length === 1 ? "abono" : "abonos"}
                            </span>
                          </div>

                          <div className="loan-card-actions">
                            <button
                              type="button"
                              className="button button-secondary"
                              aria-expanded={expanded}
                              aria-controls={`loan-detail-${loan.id}`}
                              onClick={() => setExpandedId(expanded ? null : loan.id)}
                            >
                              {expanded ? "Cerrar detalle" : "Ver detalle"}
                            </button>
                            {pending > 0n && (
                              <button
                                type="button"
                                className="button"
                                disabled={busy || loading || Boolean(error)}
                                onClick={() => openDialog({ kind: "repay", loan })}
                              >
                                Registrar devolución
                              </button>
                            )}
                          </div>

                          {expanded && (
                            <div className="loan-detail" id={`loan-detail-${loan.id}`}>
                              <dl>
                                <div>
                                  <dt>Importe original</dt>
                                  <dd>{formatMoney(BigInt(loan.amount_minor), currency)}</dd>
                                </div>
                                <div>
                                  <dt>Capital recuperado</dt>
                                  <dd>{formatMoney(BigInt(loan.recovered_principal_minor), currency)}</dd>
                                </div>
                                <div>
                                  <dt>Interés cobrado</dt>
                                  <dd>{formatMoney(BigInt(loan.recovered_interest_minor), currency)}</dd>
                                </div>
                              </dl>

                              {loan.notes && <p className="loan-notes">{loan.notes}</p>}

                              <div className="loan-detail-actions">
                                <div className="loan-detail-actions-group">
                                  <button
                                    type="button"
                                    disabled={busy || loading}
                                    onClick={() => openDialog({ kind: "editor", loan })}
                                  >
                                    Editar préstamo
                                  </button>
                                  {loan.disbursement_transaction_id && (
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => onMovement(loan.disbursement_transaction_id!, currency)}
                                    >
                                      Ver salida en Movimientos
                                    </button>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  className="loan-danger"
                                  disabled={busy || loading}
                                  onClick={() => openDialog({ kind: "delete", loan })}
                                >
                                  Eliminar préstamo
                                </button>
                              </div>

                              <h4>Historial de devoluciones</h4>
                              {!loan.repayments.length ? (
                                <p>Todavía no registraste devoluciones para este préstamo.</p>
                              ) : (
                                <ol className="loan-repayments">
                                  {loan.repayments.map((rep) => (
                                    <li key={rep.id}>
                                      <div>
                                        <strong>{formatMoney(BigInt(rep.amount_minor), currency)}</strong>
                                        <span>
                                          {rep.active ? "Aplicado" : "Sin efecto en el préstamo"}
                                        </span>
                                        <p>
                                          Capital: {formatMoney(BigInt(rep.principal_minor), currency)} · Interés:{" "}
                                          {formatMoney(BigInt(rep.interest_minor), currency)}
                                        </p>
                                        <time dateTime={rep.occurred_at}>
                                          {new Intl.DateTimeFormat("es-PE", {
                                            timeZone: timezone,
                                            dateStyle: "medium",
                                            timeStyle: "short",
                                          }).format(new Date(rep.occurred_at))}
                                        </time>
                                        {rep.note && <p>{rep.note}</p>}
                                      </div>

                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => onMovement(rep.effective_id, currency)}
                                      >
                                        Ver movimiento
                                      </button>

                                      {rep.active && (
                                        <>
                                          <button
                                            type="button"
                                            disabled={busy || loading || Boolean(dialog)}
                                            onClick={() => {
                                              if (
                                                window.confirm(
                                                  "¿Desvincular esta devolución? El capital volverá a quedar pendiente, conservando el ingreso en la cuenta."
                                                )
                                              ) {
                                                void execute({
                                                  action: "unlink",
                                                  id: loan.id,
                                                  repaymentId: rep.id,
                                                });
                                              }
                                            }}
                                          >
                                            Desvincular
                                          </button>
                                          {rep.created_income && (
                                            <button
                                              type="button"
                                              className="loan-danger"
                                              disabled={busy || loading || Boolean(dialog)}
                                              onClick={() => {
                                                if (
                                                  window.confirm(
                                                    "¿Anular este ingreso en la cuenta? Se revertirá el saldo y el capital volverá a quedar pendiente."
                                                  )
                                                ) {
                                                  void execute({
                                                    action: "voidrepay",
                                                    id: loan.id,
                                                    repaymentId: rep.id,
                                                  });
                                                }
                                              }}
                                            >
                                              Anular ingreso
                                            </button>
                                          )}
                                        </>
                                      )}
                                    </li>
                                  ))}
                                </ol>
                              )}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>

                  {matches.length > visible && (
                    <button
                      type="button"
                      className="button button-secondary loan-load-more"
                      onClick={() => setVisible((n) => n + 12)}
                    >
                      Mostrar más préstamos
                    </button>
                  )}
                </>
              )}
            </section>
          </>
        )
      )}
    </div>
  );
}

"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { Account } from "@/modules/accounts";
import { catalogSchema, type Category } from "@/modules/classification/domain/category";
import { movementPageSchema, type Movement, type MovementPage } from "@/modules/transactions/domain/movement";
import { decimalMoney, formatMoney, openingMinor } from "@/shared/money";
import { localDateTime, wallTimeToUtc } from "@/shared/time";
import { remainingPrincipal, type Loan } from "../domain/loan";

export function LoanRepaymentForm({
  loan,
  accounts,
  occupied,
  timezone,
  locked,
  onSave,
  onCancel,
  onAccounts,
  onCategories,
}: {
  loan: Loan;
  accounts: Account[];
  occupied: Set<string>;
  timezone: string;
  locked: boolean;
  onSave: (command: unknown) => void;
  onCancel: () => void;
  onAccounts: () => void;
  onCategories: () => void;
}) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [mode, setMode] = useState<"new" | "existing">("new");
  const pending = remainingPrincipal(loan);

  const [principalAmount, setPrincipalAmount] = useState(() => decimalMoney(pending));
  const [interestAmount, setInterestAmount] = useState("0.00");
  const [accountId, setAccountId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [selectedMovementId, setSelectedMovementId] = useState("");
  const [now, setNow] = useState(true);
  const [dateError, setDateError] = useState("");

  const [categories, setCategories] = useState<Category[]>([]);
  const [incomes, setIncomes] = useState<Movement[]>([]);
  const [page, setPage] = useState<MovementPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const eligibleAccounts = accounts.filter((a) => a.status === "active" && a.currency_code === loan.currency_code);
  const selectedAccount = eligibleAccounts.find((a) => a.id === accountId);
  const selectedIncome = incomes.find((m) => m.id === selectedMovementId);

  async function loadDependencies(more = false, signal?: AbortSignal) {
    setLoading(true);
    setLoadError("");
    try {
      const params = new URLSearchParams({
        currency: loan.currency_code,
        kind: "income",
        status: "posted",
        limit: "50",
      });
      if (more && page?.next_cursor) {
        params.set("cursorAt", page.next_cursor.at);
        params.set("cursorId", page.next_cursor.id);
      }
      const [catRes, movRes] = await Promise.all([
        fetch("/api/v1/categories", { cache: "no-store", signal }),
        fetch(`/api/v1/movements?${params}`, { cache: "no-store", signal }),
      ]);
      if (!catRes.ok || !movRes.ok) throw new Error();
      const catalog = catalogSchema.parse(await catRes.json());
      const movPage = movementPageSchema.parse(await movRes.json());
      if (signal?.aborted) return;
      setCategories(catalog.categories.filter((c) => c.kind === "income" && !c.effective_archived));
      setPage(movPage);
      setIncomes((old) => (more ? [...old, ...movPage.movements] : movPage.movements));
    } catch {
      if (!signal?.aborted) {
        setLoadError("No pudimos cargar las categorías o los ingresos. Reintenta antes de registrar la devolución.");
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void loadDependencies(false, controller.signal);
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  let parsedPrincipal = 0n;
  let parsedInterest = 0n;
  try {
    parsedPrincipal = openingMinor(principalAmount);
  } catch {
    /* Inline validation handles malformed money on submit */
  }
  try {
    parsedInterest = openingMinor(interestAmount);
  } catch {
    /* Inline validation handles malformed money on submit */
  }

  const totalRepayment = parsedPrincipal + parsedInterest;
  const incomeMismatch =
    mode === "existing" &&
    selectedIncome &&
    totalRepayment !== BigInt(selectedIncome.amount_minor);
  const exceedsPending = parsedPrincipal > pending;

  function handleSelectExisting(id: string) {
    setSelectedMovementId(id);
    const mov = incomes.find((m) => m.id === id);
    if (!mov) return;
    const movMinor = BigInt(mov.amount_minor);
    const capMinor = movMinor <= pending ? movMinor : pending;
    const intMinor = movMinor - capMinor;
    setPrincipalAmount(decimalMoney(capMinor));
    setInterestAmount(decimalMoney(intMinor));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading || loadError) return;
    setDateError("");
    const values = new FormData(event.currentTarget);

    if (mode === "existing") {
      onSave({
        action: "repay",
        id: loan.id,
        requestId,
        mode: "existing",
        movementId: selectedMovementId,
        principalAmount,
        interestAmount,
        note: values.get("note"),
      });
      return;
    }

    try {
      const occurredAt = now ? null : wallTimeToUtc(String(values.get("occurredAt") ?? ""), timezone);
      onSave({
        action: "repay",
        id: loan.id,
        requestId,
        mode: "new",
        accountId,
        categoryId,
        principalAmount,
        interestAmount,
        occurredAt,
        note: values.get("note"),
      });
    } catch (err) {
      setDateError(err instanceof Error ? err.message : "Revisa la fecha de la devolución.");
    }
  }

  return (
    <section className="loan-editor" aria-labelledby="loan-repay-title">
      <div className="loan-section-heading">
        <div>
          <h2 id="loan-repay-title">Registrar devolución de {loan.borrower_name}</h2>
        </div>
      </div>

      <form onSubmit={submit}>
        <fieldset disabled={locked}>
          <div className="loan-mode" role="group" aria-label="Origen de la devolución">
            <button type="button" aria-pressed={mode === "new"} onClick={() => setMode("new")}>
              Registrar ingreso en cuenta
            </button>
            <button type="button" aria-pressed={mode === "existing"} onClick={() => setMode("existing")}>
              Vincular ingreso existente
            </button>
          </div>

          {loading && <p role="status">Cargando cuentas, categorías e ingresos…</p>}
          {loadError && (
            <div role="alert" className="loan-error">
              {loadError}
              <button type="button" onClick={() => void loadDependencies()}>
                Reintentar carga
              </button>
            </div>
          )}

          {mode === "new" ? (
            <>
              {!eligibleAccounts.length && (
                <p className="loan-prerequisite">
                  Necesitas una cuenta activa en {loan.currency_code}.{" "}
                  <button type="button" onClick={onAccounts}>
                    Ir a Cuentas
                  </button>
                </p>
              )}
              {!loading && !loadError && !categories.length && (
                <p className="loan-prerequisite">
                  Necesitas una categoría de ingreso activa.{" "}
                  <button type="button" onClick={onCategories}>
                    Ir a Categorías
                  </button>
                </p>
              )}
              <div className="loan-form-grid">
                <label className="loan-field">
                  Cuenta donde ingresa
                  <select required value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                    <option value="">Elige una cuenta</option>
                    {eligibleAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} · {formatMoney(BigInt(a.balance_minor), a.currency_code)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="loan-field">
                  Categoría del movimiento
                  <select required value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
                    <option value="">Elige una categoría</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.parent_id ? `${categories.find((p) => p.id === c.parent_id)?.name ?? ""} / ` : ""}
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </>
          ) : (
            <div className="loan-form-grid" style={{ marginBottom: "16px" }}>
              <label className="loan-field loan-wide">
                Ingreso registrado en {loan.currency_code}
                <select required value={selectedMovementId} onChange={(e) => handleSelectExisting(e.target.value)}>
                  <option value="">Elige un ingreso</option>
                  {incomes
                    .filter((m) => !occupied.has(m.id) && !m.replaced_by_id)
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.description} · {formatMoney(BigInt(m.amount_minor), m.currency_code)} ·{" "}
                        {new Intl.DateTimeFormat("es-PE", { timeZone: timezone, dateStyle: "short" }).format(
                          new Date(m.occurred_at)
                        )}
                      </option>
                    ))}
                </select>
              </label>
              {page?.has_more && (
                <div className="loan-wide">
                  <button
                    type="button"
                    className="button button-secondary"
                    disabled={loading}
                    onClick={() => void loadDependencies(true)}
                  >
                    Cargar más ingresos
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="loan-form-grid" style={{ marginTop: mode === "new" ? "16px" : "0" }}>
            <label className="loan-field">
              Capital recuperado
              <input
                required
                inputMode="decimal"
                value={principalAmount}
                onChange={(e) => setPrincipalAmount(e.target.value)}
                placeholder="0.00"
              />
              <small>Pendiente actual: {formatMoney(pending, loan.currency_code)}.</small>
            </label>
            <label className="loan-field">
              Interés cobrado (opcional)
              <input
                required
                inputMode="decimal"
                value={interestAmount}
                onChange={(e) => setInterestAmount(e.target.value)}
                placeholder="0.00"
              />
              <small>Se contabiliza separado del capital devuelto.</small>
            </label>

            {mode === "new" && (
              <div className="loan-wide">
                <label className="loan-check">
                  <input
                    type="checkbox"
                    checked={now}
                    onChange={(e) => {
                      setNow(e.target.checked);
                      setDateError("");
                    }}
                  />
                  Registrar con fecha y hora actuales
                </label>
                {!now && (
                  <label className="loan-field">
                    Fecha y hora de la devolución ({timezone})
                    <input
                      name="occurredAt"
                      type="datetime-local"
                      required
                      max={localDateTime(new Date(), timezone)}
                      onChange={() => setDateError("")}
                      aria-invalid={!!dateError}
                      aria-describedby={dateError ? "loan-date-error" : undefined}
                    />
                  </label>
                )}
                {dateError && (
                  <p id="loan-date-error" role="alert" className="loan-error">
                    {dateError}
                  </p>
                )}
              </div>
            )}
          </div>

          <label className="loan-field loan-repayment-note">
            Observaciones (opcional)
            <textarea name="note" maxLength={1000} rows={2} placeholder="Ej. Transferencia o efectivo recibido" />
          </label>

          {totalRepayment > 0n && (
            <div className={`loan-preview ${exceedsPending || incomeMismatch ? "warning" : ""}`}>
              <p>
                Capital pendiente tras este abono{" "}
                <strong>
                  {formatMoney(pending > parsedPrincipal ? pending - parsedPrincipal : 0n, loan.currency_code)}
                </strong>
              </p>
              <p>
                Total recibido en cuenta{" "}
                <strong>{formatMoney(totalRepayment, loan.currency_code)}</strong>
              </p>
              {mode === "new" && selectedAccount && (
                <p>
                  Saldo resultante de {selectedAccount.name}{" "}
                  <strong>{formatMoney(BigInt(selectedAccount.balance_minor) + totalRepayment, loan.currency_code)}</strong>
                </p>
              )}
              {exceedsPending && (
                <p>El capital devuelto supera el saldo pendiente. Si recibiste un extra por intereses, colócalo en «Interés cobrado».</p>
              )}
              {incomeMismatch && selectedIncome && (
                <p>
                  La suma de capital + interés ({formatMoney(totalRepayment, loan.currency_code)}) debe coincidir con el
                  ingreso seleccionado ({formatMoney(BigInt(selectedIncome.amount_minor), loan.currency_code)}).
                </p>
              )}
            </div>
          )}

          <div className="loan-actions">
            <button type="button" className="button button-secondary" onClick={onCancel}>
              Cancelar
            </button>
            <button
              type="submit"
              className="button"
              disabled={
                loading ||
                Boolean(loadError) ||
                totalRepayment <= 0n ||
                exceedsPending ||
                Boolean(incomeMismatch) ||
                (mode === "new" && (!selectedAccount || !categoryId)) ||
                (mode === "existing" && !selectedIncome)
              }
            >
              Confirmar devolución
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

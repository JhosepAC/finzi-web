"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { Account } from "@/modules/accounts";
import { movementPageSchema, type Movement, type MovementPage } from "@/modules/transactions/domain/movement";
import { decimalMoney, formatMoney, openingMinor, type Currency } from "@/shared/money";
import { localDateTime, wallTimeToUtc } from "@/shared/time";
import type { Loan } from "../domain/loan";

export function LoanEditor({
  loan,
  accounts,
  occupied,
  currency: defaultCurrency,
  today,
  timezone,
  locked,
  onSave,
  onCancel,
  onAccounts,
}: {
  loan: Loan | null;
  accounts: Account[];
  occupied: Set<string>;
  currency: Currency;
  today: string;
  timezone: string;
  locked: boolean;
  onSave: (command: unknown) => void;
  onCancel: () => void;
  onAccounts: () => void;
}) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [currency, setCurrency] = useState<Currency>(loan?.currency_code ?? defaultCurrency);
  const [amount, setAmount] = useState(loan ? decimalMoney(BigInt(loan.amount_minor)) : "");
  const [accountId, setAccountId] = useState("");
  const [selectedMovementId, setSelectedMovementId] = useState("");
  const [loanDate, setLoanDate] = useState(loan?.loan_date ?? today);
  const [now, setNow] = useState(true);
  const [dateError, setDateError] = useState("");
  const [formError, setFormError] = useState("");
  const [movements, setMovements] = useState<Movement[]>([]);
  const [page, setPage] = useState<MovementPage | null>(null);
  const [loadingMovements, setLoadingMovements] = useState(false);
  const [movementError, setMovementError] = useState("");

  const eligibleAccounts = accounts.filter((a) => a.status === "active" && a.currency_code === currency);
  const selectedAccount = eligibleAccounts.find((a) => a.id === accountId);
  const selectedMovement = movements.find((m) => m.id === selectedMovementId);

  async function loadMovements(more = false, signal?: AbortSignal) {
    setLoadingMovements(true);
    setMovementError("");
    try {
      const params = new URLSearchParams({
        currency,
        kind: "expense",
        status: "posted",
        limit: "50",
      });
      if (more && page?.next_cursor) {
        params.set("cursorAt", page.next_cursor.at);
        params.set("cursorId", page.next_cursor.id);
      }
      const res = await fetch(`/api/v1/movements?${params}`, { cache: "no-store", signal });
      if (!res.ok) throw new Error();
      const movPage = movementPageSchema.parse(await res.json());
      if (signal?.aborted) return;
      setPage(movPage);
      setMovements((old) => (more ? [...old, ...movPage.movements] : movPage.movements));
    } catch {
      if (!signal?.aborted) {
        setMovementError("No pudimos cargar los gastos existentes. Reintenta antes de vincular el préstamo.");
      }
    } finally {
      if (!signal?.aborted) setLoadingMovements(false);
    }
  }

  useEffect(() => {
    if (loan || mode !== "existing") return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void loadMovements(false, controller.signal);
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loan, mode, currency]);

  const eligibleMovements = movements.filter(
    (m) =>
      m.kind === "expense" &&
      m.currency_code === currency &&
      m.status === "posted" &&
      !m.replaced_by_id &&
      !m.replaces_id &&
      !occupied.has(m.id)
  );

  let parsedAmount = 0n;
  try {
    parsedAmount = openingMinor(amount);
  } catch {
    /* Validation is handled on submit */
  }

  function changeMode(next: "new" | "existing") {
    setMode(next);
    setFormError("");
    setDateError("");
    setSelectedMovementId("");
    setAmount("");
    setPage(null);
    setMovements([]);
  }

  function changeCurrency(next: Currency) {
    setCurrency(next);
    setAccountId("");
    setSelectedMovementId("");
    setAmount("");
    setPage(null);
    setMovements([]);
  }

  function handleSelectExisting(id: string) {
    setSelectedMovementId(id);
    setFormError("");
    const movement = movements.find((m) => m.id === id);
    if (!movement) return;
    setAmount(decimalMoney(BigInt(movement.amount_minor)));
    setLoanDate(localDateTime(movement.occurred_at, timezone).slice(0, 10));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setDateError("");
    setFormError("");
    const values = new FormData(event.currentTarget);
    const dueDate = String(values.get("dueDate") ?? "").trim() || null;

    if (loan) {
      onSave({
        action: "update",
        id: loan.id,
        expectedVersion: loan.version,
        borrowerName: values.get("borrowerName"),
        description: values.get("description"),
        notes: values.get("notes"),
        currency: loan.currency_code,
        amount,
        loanDate,
        dueDate,
      });
      return;
    }

    if (mode === "existing") {
      if (!selectedMovement) {
        setFormError("Elige el gasto que quieres convertir en préstamo.");
        return;
      }
      onSave({
        action: "create",
        requestId,
        mode: "existing",
        movementId: selectedMovement.id,
        borrowerName: values.get("borrowerName"),
        description: values.get("description"),
        notes: values.get("notes"),
        currency,
        amount,
        loanDate,
        dueDate,
      });
      return;
    }

    if (!accountId) {
      setFormError("Elige la cuenta desde la que salió el dinero.");
      return;
    }

    let occurredAt: string | null = null;
    try {
      occurredAt = now ? null : wallTimeToUtc(String(values.get("occurredAt") ?? ""), timezone);
    } catch (err) {
      setDateError(err instanceof Error ? err.message : "Revisa la fecha de salida.");
      return;
    }

    onSave({
      action: "create",
      requestId,
      mode: "new",
      borrowerName: values.get("borrowerName"),
      description: values.get("description"),
      notes: values.get("notes"),
      currency,
      amount,
      loanDate,
      dueDate,
      accountId,
      occurredAt,
    });
  }

  const editing = Boolean(loan);
  const linkedAccountSelected = !editing && mode === "new" && Boolean(accountId);
  const negativeAfterDisbursement =
    linkedAccountSelected && selectedAccount && parsedAmount > 0n && BigInt(selectedAccount.balance_minor) < parsedAmount;
  const canSubmit =
    !locked &&
    parsedAmount > 0n &&
    (editing ||
      (mode === "new" ? Boolean(selectedAccount) : Boolean(selectedMovement)));

  return (
    <section className="loan-editor" aria-labelledby="loan-editor-title">
      <div className="loan-section-heading">
        <div>
          <h2 id="loan-editor-title">{loan ? "Editar préstamo" : "Registrar préstamo"}</h2>
          {!loan && (
            <p style={{ margin: "6px 0 0", fontSize: "13px", color: "var(--tone-text-53617a, #53617a)" }}>
              Todo préstamo se vincula a un movimiento para que la salida afecte tu cuenta.
            </p>
          )}
        </div>
      </div>

      <form onSubmit={submit}>
        <fieldset disabled={locked}>
          {!editing && (
            <div className="loan-mode" role="group" aria-label="Origen del movimiento de préstamo">
              <button type="button" aria-pressed={mode === "new"} onClick={() => changeMode("new")}>
                Registrar salida nueva
              </button>
              <button type="button" aria-pressed={mode === "existing"} onClick={() => changeMode("existing")}>
                Vincular gasto existente
              </button>
            </div>
          )}

          <div className="loan-form-grid">
            <label className="loan-field">
              Persona que recibe el dinero
              <input
                name="borrowerName"
                autoFocus
                required
                maxLength={150}
                defaultValue={loan?.borrower_name ?? ""}
                placeholder="Por ejemplo, Carlos Pérez"
              />
            </label>
            <label className="loan-field">
              Motivo o concepto
              <input
                name="description"
                required
                maxLength={200}
                defaultValue={loan?.description ?? ""}
                placeholder="Por ejemplo, adelanto de viaje"
              />
            </label>
            <label className="loan-field">
              Importe prestado
              <input
                name="amount"
                inputMode="decimal"
                required
                value={amount}
                readOnly={editing || mode === "existing"}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00"
              />
              <small>
                {editing || mode === "existing"
                  ? "El importe proviene del movimiento vinculado y no se edita aquí."
                  : "Sin separadores de miles. Hasta 2 decimales."}
              </small>
            </label>
            <label className="loan-field">
              Moneda
              <select
                name="currency"
                value={currency}
                disabled={editing}
                onChange={(e) => changeCurrency(e.target.value as Currency)}
              >
                <option value="PEN">Soles · PEN</option>
                <option value="USD">Dólares · USD</option>
              </select>
              {editing && <small>La moneda se conserva para proteger las devoluciones.</small>}
            </label>
            <label className="loan-field">
              Fecha del préstamo
              <input
                name="loanDate"
                type="date"
                required
                min="1900-01-01"
                max="9999-12-31"
                value={loanDate}
                onChange={(e) => setLoanDate(e.target.value)}
              />
            </label>
            <label className="loan-field">
              Vencimiento (opcional)
              <input
                name="dueDate"
                type="date"
                min="1900-01-01"
                max="9999-12-31"
                defaultValue={loan?.due_date ?? ""}
              />
            </label>
          </div>

          {!editing && mode === "new" && (
            <div className="loan-form-grid" style={{ marginTop: "16px" }}>
              <label className="loan-field">
                Cuenta de salida
                <select required value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                  <option value="">Elige una cuenta</option>
                  {eligibleAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} · {formatMoney(BigInt(a.balance_minor), a.currency_code)}
                    </option>
                  ))}
                </select>
                {!eligibleAccounts.length && (
                  <small>
                    No hay cuentas activas en {currency}.{" "}
                    <button type="button" className="loan-text-button" onClick={onAccounts}>
                      Ir a Cuentas
                    </button>
                  </small>
                )}
              </label>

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
                  Registrar salida con fecha y hora actuales
                </label>
                {!now && (
                  <label className="loan-field">
                    Fecha y hora de salida ({timezone})
                    <input
                      name="occurredAt"
                      type="datetime-local"
                      required
                      max={localDateTime(new Date(), timezone)}
                      onChange={() => setDateError("")}
                    />
                  </label>
                )}
                {dateError && (
                  <p role="alert" className="loan-error">
                    {dateError}
                  </p>
                )}
              </div>
            </div>
          )}

          {!editing && mode === "existing" && (
            <div className="loan-form-grid" style={{ marginTop: "16px" }}>
              <label className="loan-field loan-wide">
                Gasto existente en {currency}
                <select required value={selectedMovementId} onChange={(e) => handleSelectExisting(e.target.value)}>
                  <option value="">
                    {loadingMovements ? "Cargando gastos…" : "Elige un gasto para convertirlo en préstamo"}
                  </option>
                  {eligibleMovements.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.description} · {formatMoney(BigInt(m.amount_minor), m.currency_code)} ·{" "}
                      {new Intl.DateTimeFormat("es-PE", { timeZone: timezone, dateStyle: "short" }).format(
                        new Date(m.occurred_at)
                      )}
                    </option>
                  ))}
                </select>
              </label>

              {!loadingMovements && !movementError && !eligibleMovements.length && (
                <p className="loan-wide loan-prerequisite">
                  No hay gastos vigentes disponibles en {currency}. Registra la salida como un movimiento nuevo o elige
                  otra moneda.
                </p>
              )}

              {movementError && (
                <div role="alert" className="loan-wide loan-error">
                  {movementError}
                  <button type="button" onClick={() => void loadMovements()}>
                    Reintentar carga
                  </button>
                </div>
              )}

              {page?.has_more && (
                <div className="loan-wide">
                  <button
                    type="button"
                    className="button button-secondary"
                    disabled={loadingMovements}
                    onClick={() => void loadMovements(true)}
                  >
                    Cargar más gastos
                  </button>
                </div>
              )}

              {selectedMovement && (
                <div className="loan-wide loan-preview">
                  <p>
                    Movimiento original: <strong>{selectedMovement.description}</strong>
                  </p>
                  <p>
                    Cuenta <strong>{selectedMovement.account_name}</strong> ·{" "}
                    {new Intl.DateTimeFormat("es-PE", {
                      timeZone: timezone,
                      dateStyle: "medium",
                      timeStyle: "short",
                    }).format(new Date(selectedMovement.occurred_at))}
                  </p>
                  <p>El saldo de la cuenta ya no cambia. Solo dejará de contar como gasto y pasará a préstamo.</p>
                </div>
              )}
            </div>
          )}

          <div className="loan-form-grid" style={{ marginTop: "16px" }}>
            <label className="loan-field loan-wide">
              Notas adicionales (opcional)
              <textarea name="notes" rows={3} maxLength={2000} defaultValue={loan?.notes ?? ""} />
            </label>
          </div>

          {formError && (
            <p role="alert" className="loan-error">
              {formError}
            </p>
          )}

          {linkedAccountSelected && selectedAccount && parsedAmount > 0n && (
            <div className={`loan-preview ${negativeAfterDisbursement ? "warning" : ""}`}>
              <p>
                Saldo de {selectedAccount.name} después del préstamo{" "}
                <strong>{formatMoney(BigInt(selectedAccount.balance_minor) - parsedAmount, currency)}</strong>
              </p>
              {negativeAfterDisbursement && (
                <p>El saldo quedará negativo. Regístralo solo si la entrega realmente ocurrió desde esta cuenta.</p>
              )}
            </div>
          )}

          <div className="loan-actions">
            <button type="button" className="button button-secondary" onClick={onCancel}>
              Cancelar
            </button>
            <button className="button" type="submit" disabled={!canSubmit}>
              {loan ? "Guardar cambios" : "Guardar préstamo"}
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

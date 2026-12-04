"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { Account } from "@/modules/accounts";
import { catalogSchema, type Category } from "@/modules/classification/domain/category";
import { decimalMoney, formatMoney, openingMinor, type Currency } from "@/shared/money";
import { localDateTime, wallTimeToUtc } from "@/shared/time";
import type { Loan } from "../domain/loan";

export function LoanEditor({
  loan,
  accounts,
  currency: defaultCurrency,
  today,
  timezone,
  locked,
  onSave,
  onCancel,
  onAccounts,
  onCategories,
}: {
  loan: Loan | null;
  accounts: Account[];
  currency: Currency;
  today: string;
  timezone: string;
  locked: boolean;
  onSave: (command: unknown) => void;
  onCancel: () => void;
  onAccounts: () => void;
  onCategories: () => void;
}) {
  const [requestId] = useState(() => crypto.randomUUID());
  const [currency, setCurrency] = useState<Currency>(loan?.currency_code ?? defaultCurrency);
  const [amount, setAmount] = useState(loan ? decimalMoney(BigInt(loan.amount_minor)) : "");
  const [accountId, setAccountId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [now, setNow] = useState(true);
  const [categories, setCategories] = useState<Category[]>([]);
  const [loadingCats, setLoadingCats] = useState(!loan);
  const [dateError, setDateError] = useState("");

  useEffect(() => {
    if (loan) return;
    const controller = new AbortController();
    fetch("/api/v1/categories", { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const catalog = catalogSchema.parse(await res.json());
        if (!controller.signal.aborted) {
          setCategories(catalog.categories.filter((c) => c.kind === "expense" && !c.effective_archived));
        }
      })
      .catch(() => {
        /* Categories can be retried by reopening if offline; optional when not linking account. */
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingCats(false);
      });
    return () => controller.abort();
  }, [loan]);

  const eligibleAccounts = accounts.filter((a) => a.status === "active" && a.currency_code === currency);
  const selectedAccount = eligibleAccounts.find((a) => a.id === accountId);

  let parsedAmount = 0n;
  try {
    parsedAmount = openingMinor(amount);
  } catch {
    /* Validation is handled on submit */
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setDateError("");
    const values = new FormData(event.currentTarget);
    const loanDate = String(values.get("loanDate") ?? today);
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

    let occurredAt: string | null = null;
    if (accountId) {
      try {
        occurredAt = now
          ? null
          : wallTimeToUtc(String(values.get("occurredAt") ?? ""), timezone);
      } catch (err) {
        setDateError(err instanceof Error ? err.message : "Revisa la fecha de salida.");
        return;
      }
    }

    onSave({
      action: "create",
      requestId,
      borrowerName: values.get("borrowerName"),
      description: values.get("description"),
      notes: values.get("notes"),
      currency,
      amount,
      loanDate,
      dueDate,
      accountId: accountId || null,
      categoryId: accountId ? categoryId || null : null,
      occurredAt,
    });
  }

  const linkAccountSelected = !loan && Boolean(accountId);
  const negativeAfterDisbursement =
    linkAccountSelected && selectedAccount && parsedAmount > 0n && BigInt(selectedAccount.balance_minor) < parsedAmount;

  return (
    <section className="loan-editor" aria-labelledby="loan-editor-title">
      <div className="loan-section-heading">
        <div>
          <h2 id="loan-editor-title">{loan ? "Editar préstamo" : "Registrar préstamo"}</h2>
        </div>
      </div>

      <form onSubmit={submit}>
        <fieldset disabled={locked}>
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
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00"
              />
              <small>Sin separadores de miles. Hasta 2 decimales.</small>
            </label>
            <label className="loan-field">
              Moneda
              <select
                name="currency"
                value={currency}
                disabled={Boolean(loan)}
                onChange={(e) => {
                  setCurrency(e.target.value as Currency);
                  setAccountId("");
                }}
              >
                <option value="PEN">Soles · PEN</option>
                <option value="USD">Dólares · USD</option>
              </select>
              {loan && <small>La moneda se conserva para proteger las devoluciones.</small>}
            </label>
            <label className="loan-field">
              Fecha del préstamo
              <input
                name="loanDate"
                type="date"
                required
                min="1900-01-01"
                max="9999-12-31"
                defaultValue={loan?.loan_date ?? today}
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

          {!loan && (
            <details className="loan-editor-options" open={Boolean(accountId)}>
              <summary>Salida de cuenta y notas adicionales</summary>
              <div className="loan-form-grid">
                <label className="loan-field">
                  Cuenta de salida (opcional)
                  <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                    <option value="">No registrar movimiento de cuenta</option>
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

                <label className="loan-field">
                  Categoría de salida
                  <select
                    value={categoryId}
                    required={linkAccountSelected}
                    disabled={!linkAccountSelected || loadingCats}
                    onChange={(e) => setCategoryId(e.target.value)}
                  >
                    <option value="">{loadingCats ? "Cargando categorías..." : "Elige una categoría"}</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.parent_id ? `${categories.find((p) => p.id === c.parent_id)?.name ?? ""} / ` : ""}
                        {c.name}
                      </option>
                    ))}
                  </select>
                  {linkAccountSelected && !loadingCats && !categories.length && (
                    <small>
                      Necesitas una categoría de gasto activa.{" "}
                      <button type="button" className="loan-text-button" onClick={onCategories}>
                        Ir a Categorías
                      </button>
                    </small>
                  )}
                </label>

                {linkAccountSelected && (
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
                )}

                <label className="loan-field loan-wide">
                  Notas adicionales (opcional)
                  <textarea name="notes" rows={3} maxLength={2000} defaultValue="" />
                </label>
              </div>
            </details>
          )}

          {loan && (
            <div className="loan-form-grid" style={{ marginTop: "16px" }}>
              <label className="loan-field loan-wide">
                Notas adicionales (opcional)
                <textarea name="notes" rows={3} maxLength={2000} defaultValue={loan.notes} />
              </label>
            </div>
          )}

          {linkAccountSelected && selectedAccount && parsedAmount > 0n && (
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
            <button className="button" type="submit">
              {loan ? "Guardar cambios" : "Guardar préstamo"}
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

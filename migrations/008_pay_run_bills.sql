-- Bills (Ledger 0.39.0): a posted pay run enters a bill in Ledger for each employee's net pay, with
-- the employee as the vendor. The employee's entry in Ledger's shared entity list:
ALTER TABLE employees ADD COLUMN vendor_entity_id bigint;
-- Payments this module made on a pay run's bills ("Pay" in the pay run), so reversing the pay run
-- can reverse them too. Payments made elsewhere (Ledger's Bills page, a bank match) aren't here.
CREATE TABLE pay_run_payments (
    id               bigserial   PRIMARY KEY,
    pay_run_id       bigint      NOT NULL REFERENCES pay_runs (id) ON DELETE CASCADE,
    bill_id          bigint      NOT NULL,
    payment_entry_id bigint      NOT NULL,
    amount_cents     bigint      NOT NULL,
    paid_by          text        NOT NULL DEFAULT '',
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pay_run_payments_run ON pay_run_payments (pay_run_id);

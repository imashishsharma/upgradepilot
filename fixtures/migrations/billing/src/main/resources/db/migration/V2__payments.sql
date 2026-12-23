CREATE TABLE payment (
    id BIGINT PRIMARY KEY,
    invoice_id BIGINT REFERENCES invoice(id),
    paid_at TIMESTAMP
);
ALTER TABLE invoice ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'OPEN';
CREATE OR REPLACE VIEW open_invoice AS SELECT id FROM invoice WHERE status = 'OPEN';

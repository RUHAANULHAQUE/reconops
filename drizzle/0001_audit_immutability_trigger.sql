-- Tamper-Evident Append-Only Immutability Trigger for audit_logs (Audit Item #18)
CREATE OR REPLACE FUNCTION reconops_prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'ReconOps Security Violation: audit_logs is strictly append-only; % operations are prohibited.', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;

CREATE TRIGGER trg_audit_logs_immutable
BEFORE UPDATE OR DELETE ON audit_logs
FOR EACH ROW
EXECUTE FUNCTION reconops_prevent_audit_mutation();

-- Built-in ReconOps v2.1 Lua 5.4 Adapter: Razorpay Settlement CSV/Webhook
-- Note: Unmodified built-in adapters execute on the native Rust fast-path;
-- Org Admins can clone, customize, and encrypt this script in the AES-256-GCM Script Vault.
function parse_row(row, ctx)
    local gross = ctx.money(row.amount or row.gross_amount or "0", row.currency or "INR")
    local fee = ctx.money(row.fee or row.fee_amount or "0", row.currency or "INR")
    local tax = ctx.money(row.tax or row.gst or "0", row.currency or "INR")
    local net = gross:sub(fee):sub(tax)
    return {
        gateway = "razorpay",
        order_id = row.order_id or row.receipt or "",
        pg_payment_id = row.entity_id or row.payment_id or "",
        utr_number = row.settlement_utr or row.utr or "",
        gross_minor = gross:minor_str(),
        fee_minor = fee:minor_str(),
        tax_minor = tax:minor_str(),
        net_minor = net:minor_str(),
        currency = gross:currency()
    }
end

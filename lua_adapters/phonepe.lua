-- Built-in ReconOps v2.1 Lua 5.4 Adapter: PhonePe PG Settlement (fixes v1 half-wired PhonePe)
function parse_row(row, ctx)
    local ccy = row.currency or "INR"
    local gross = ctx.money(row.amount or row.transaction_amount or "0", ccy)
    local fee = ctx.money(row.fee or row.mdr or "0", ccy)
    local tax = ctx.money(row.gst or row.tax or "0", ccy)
    local net = gross:sub(fee):sub(tax)
    return {
        gateway = "phonepe",
        order_id = row.merchant_transaction_id or row.order_id or "",
        pg_payment_id = row.provider_reference_id or row.phonepe_reference_id or "",
        utr_number = row.settlement_utr or row.utr or "",
        gross_minor = gross:minor_str(),
        fee_minor = fee:minor_str(),
        tax_minor = tax:minor_str(),
        net_minor = net:minor_str(),
        currency = ccy
    }
end

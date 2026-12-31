-- Built-in ReconOps v2.1 Lua 5.4 Adapter: Cashfree Settlement
function parse_row(row, ctx)
    local ccy = row.currency or "INR"
    local gross = ctx.money(row.order_amount or row.amount or "0", ccy)
    local fee = ctx.money(row.service_charge or row.fee or "0", ccy)
    local tax = ctx.money(row.service_tax or row.gst or "0", ccy)
    local net = gross:sub(fee):sub(tax)
    return {
        gateway = "cashfree",
        order_id = row.order_id or "",
        pg_payment_id = row.cf_payment_id or "",
        utr_number = row.transfer_utr or row.utr or "",
        gross_minor = gross:minor_str(),
        fee_minor = fee:minor_str(),
        tax_minor = tax:minor_str(),
        net_minor = net:minor_str(),
        currency = ccy
    }
end

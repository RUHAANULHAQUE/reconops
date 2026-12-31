-- Built-in ReconOps v2.1 Lua 5.4 Adapters: PayU, BillDesk, Paytm
function parse_payu(row, ctx)
    local ccy = row.currency or "INR"
    local gross = ctx.money(row.amount or "0", ccy)
    local fee = ctx.money(row.service_charge or row.fee or "0", ccy)
    local tax = ctx.money(row.service_tax or row.gst or "0", ccy)
    return {
        gateway = "payu",
        order_id = row.txnid or row.order_id or "",
        pg_payment_id = row.mihpayid or "",
        utr_number = row.utr or row.bank_utr or "",
        gross_minor = gross:minor_str(),
        fee_minor = fee:minor_str(),
        tax_minor = tax:minor_str(),
        net_minor = gross:sub(fee):sub(tax):minor_str(),
        currency = ccy
    }
end

function parse_billdesk(row, ctx)
    local ccy = row.currency or "INR"
    local gross = ctx.money(row.gross_amount or row.amount or "0", ccy)
    local fee = ctx.money(row.mdr or row.fee or "0", ccy)
    local tax = ctx.money(row.gst or row.tax or "0", ccy)
    return {
        gateway = "billdesk",
        order_id = row.bd_order_id or row.order_id or "",
        pg_payment_id = row.transaction_reference_no or "",
        utr_number = row.utr or row.settlement_utr or "",
        gross_minor = gross:minor_str(),
        fee_minor = fee:minor_str(),
        tax_minor = tax:minor_str(),
        net_minor = gross:sub(fee):sub(tax):minor_str(),
        currency = ccy
    }
end

function parse_paytm(row, ctx)
    local ccy = row.currency or "INR"
    local gross = ctx.money(row.amount or "0", ccy)
    local fee = ctx.money(row.commission or row.fee or "0", ccy)
    local tax = ctx.money(row.gst or row.tax or "0", ccy)
    return {
        gateway = "paytm",
        order_id = row.order_id or "",
        pg_payment_id = row.paytm_txn_id or row.bank_txnid or "",
        utr_number = row.utr or row.settlement_utr or "",
        gross_minor = gross:minor_str(),
        fee_minor = fee:minor_str(),
        tax_minor = tax:minor_str(),
        net_minor = gross:sub(fee):sub(tax):minor_str(),
        currency = ccy
    }
end

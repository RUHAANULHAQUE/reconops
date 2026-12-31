-- Built-in ReconOps v2.1 Lua 5.4 Programmable Fee & Tax Rule Example
-- Uses strictly integer MoneyI128 UserData (no floating-point division).
function compute_fee(tx, ctx)
    local gross = ctx.money_minor(tx.gross_minor, tx.currency or "INR")
    local rail = tx.payment_rail or "UNKNOWN"
    local mdr = ctx.money_minor("0", tx.currency or "INR")

    if rail == "UPI" or rail == "RUPAY_DEBIT" then
        mdr = ctx.money_minor("0", tx.currency or "INR")
    elseif tx.card_network == "AMEX" then
        mdr = gross:bps_half_up(295)
    elseif rail == "CREDIT_CARD" then
        mdr = gross:bps_half_up(200)
    else
        mdr = gross:bps_half_up(150)
    end

    local gst = mdr:bps_half_up(1800)
    local cgst, sgst = gst:split_half()
    local net = gross:sub(mdr):sub(gst)
    return {
        mdr_minor = mdr:minor_str(),
        gst_minor = gst:minor_str(),
        cgst_minor = cgst:minor_str(),
        sgst_minor = sgst:minor_str(),
        net_minor = net:minor_str()
    }
end

-- Built-in Programmable Category Data Blocker example
function filter_row(row, ctx)
    if row.business_unit == "treasury_restricted" then
        return false
    end
    if row.narration and ctx.regex_is_match("SALARY|PAYROLL", row.narration) then
        return false
    end
    return true
end

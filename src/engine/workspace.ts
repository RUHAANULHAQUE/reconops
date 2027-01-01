import {
  buildGatewayJournalVoucher,
  defaultGlMappingConfig,
  renderNetsuiteCsv,
  renderTallyPrimeXml,
  renderZohoBooksCsv,
  type ErpJournalVoucher,
} from './accounting';
import {
  computeAuditEntryHash,
  computeMerkleRootHex,
  createEd25519Keyring,
  GENESIS_PREV_HASH,
  ScriptVault,
  signMerkleCheckpoint,
  toJcsString,
  verifyMerkleCheckpoint,
  verifyTenantAuditChain,
  type AuditChainRecord,
  type Ed25519Keyring,
  type EncryptedLuaScript,
  type SignedMerkleCheckpoint,
} from './audit';
import { createIndiaRbiCalendar, type TenantBankingCalendar } from './calendar';
import { defaultIndianFeeRules, evaluateBuiltinLuaFeeRule, type FeeRule } from './fees';
import {
  defaultMatcherConfig,
  diagnoseException,
  runFourWayReconciliation,
  type ReconciliationOutput,
} from './matcher';
import { formatMoney } from './money';
import {
  applyBlockerToSettlements,
  executeGuardedSql,
  type MaskedSettlementRow,
  type OlapQueryResult,
} from './olap';
import type {
  ApiKeyRow,
  BankStatement,
  CardNetwork,
  CategoryBlockerPolicy,
  GatewayId,
  GatewaySettlement,
  MakerCheckerRequest,
  MerchantOrder,
  PaymentRail,
  QuotaDimension,
  SettlementEntryKind,
  SwitchAttempt,
} from './types';

export const DEFAULT_LUA_SOURCE = `-- Built-in ReconOps v2.1 Lua 5.4 Programmable Fee & Tax Rule Example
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
end`;

export class ReconOpsWorkspace {
  public readonly orgId = '019773f0-9b4a-7000-8000-000000000001';
  public readonly orgSlug = 'acme_payments_in';
  public readonly asOfDate = '2026-06-15';
  public readonly calendar: TenantBankingCalendar = createIndiaRbiCalendar();
  public readonly feeRules: FeeRule[] = defaultIndianFeeRules();
  public readonly vault = new ScriptVault(1, process.env.RECONOPS_MASTER_KEY_HEX);
  public readonly keyring: Ed25519Keyring = createEd25519Keyring();
  public readonly sessionPin: string = process.env.RECONOPS_SESSION_PIN || '246810';

  public orders: MerchantOrder[] = [];
  public switchAttempts: SwitchAttempt[] = [];
  public pgSettlements: GatewaySettlement[] = [];
  public bankStatements: BankStatement[] = [];
  public reconOutput!: ReconciliationOutput;
  public erpVouchers: ErpJournalVoucher[] = [];
  public adminPolicy!: CategoryBlockerPolicy;
  public engineerPolicy!: CategoryBlockerPolicy;
  public apiKeys: ApiKeyRow[] = [];
  public makerCheckerQueue: MakerCheckerRequest[] = [];
  public auditRecords: AuditChainRecord[] = [];
  public merkleCheckpoints: SignedMerkleCheckpoint[] = [];
  public encryptedScripts: Map<string, EncryptedLuaScript> = new Map();

  private reqCounter = 1;

  constructor() {
    this.seedDefaultDemo();
  }

  private seedDefaultDemo() {
    const d1 = '2026-06-14';
    const d2 = this.asOfDate;

    const makeOrder = (
      orderId: string,
      gateway: GatewayId,
      paymentRail: PaymentRail,
      grossMinor: bigint,
      businessUnit: string,
      pgPaymentId: string | null = `pay_${orderId}`,
    ): MerchantOrder => ({
      id: `ord_${orderId}`,
      orgId: this.orgId,
      orderId,
      pgPaymentId,
      rrn: null,
      gateway,
      paymentRail,
      cardNetwork: null,
      currency: 'INR',
      grossMinor,
      customerSurchargeMinor: 0n,
      orderDate: d1,
      customerRef: `cust_${orderId.toLowerCase()}@example.in`,
      businessUnit,
      captureTrack: 'CAPTURED',
      settlementTrack: 'UNSETTLED',
    });

    this.orders = [
      makeOrder('ORD-RZP-101', 'razorpay', 'UPI', 150_000n, 'retail'),
      makeOrder('ORD-CF-102', 'cashfree', 'CREDIT_CARD', 500_000n, 'retail'),
      makeOrder('ORD-PPE-103', 'phonepe', 'UPI', 249_900n, 'marketplace'),
      makeOrder('ORD-BD-104', 'billdesk', 'NETBANKING', 300_000n, 'enterprise'),
      makeOrder('ORD-PTM-105', 'paytm', 'UPI', 120_000n, 'retail'),
      // Cross-gateway Juspay double-debit P0 scenario (captured on Razorpay AND PayU!)
      makeOrder('ORD-DBL-106', 'juspay', 'CREDIT_CARD', 400_000n, 'retail'),
      // Unmatched PhonePe order for Pass-3 SUGGESTED_MATCH
      makeOrder('ORD-FUZZY-107', 'phonepe', 'UPI', 185_000n, 'retail', null),
    ];

    this.switchAttempts = [
      {
        id: 'sw-1',
        orgId: this.orgId,
        attemptId: 'JP-ATT-1',
        orderId: 'ORD-DBL-106',
        routedGateway: 'razorpay',
        pgPaymentId: 'pay_rzp_dbl',
        rrn: null,
        paymentRail: 'CREDIT_CARD',
        cardNetwork: null,
        currency: 'INR',
        amountMinor: 400_000n,
        status: 'CAPTURED',
        responseCode: '00',
      },
      {
        id: 'sw-2',
        orgId: this.orgId,
        attemptId: 'JP-ATT-2',
        orderId: 'ORD-DBL-106',
        routedGateway: 'payu',
        pgPaymentId: 'pay_payu_dbl',
        rrn: null,
        paymentRail: 'CREDIT_CARD',
        cardNetwork: null,
        currency: 'INR',
        amountMinor: 400_000n,
        status: 'CAPTURED',
        responseCode: '00',
      },
    ];

    const makePg = (
      id: string,
      gateway: GatewayId,
      orderId: string | null,
      utrNumber: string,
      paymentRail: PaymentRail,
      entryKind: SettlementEntryKind,
      grossMinor: bigint,
      feeMinor: bigint,
      taxMinor: bigint,
      netMinor: bigint,
    ): GatewaySettlement => ({
      id,
      orgId: this.orgId,
      gateway,
      orderId,
      pgPaymentId: orderId ? `pay_${orderId}` : null,
      pgSettlementId: `setl_${utrNumber}`,
      rrn: null,
      utrNumber,
      entryKind,
      paymentRail,
      cardNetwork: null,
      currency: 'INR',
      grossMinor,
      feeMinor,
      taxMinor,
      tdsMinor: 0n,
      netMinor,
      settledDate: d2,
      isCarryForwardNegative: entryKind === 'REFUND' && netMinor < 0n,
    });

    this.pgSettlements = [
      makePg('pg-1', 'razorpay', 'ORD-RZP-101', 'HDFCN2606150001', 'UPI', 'PAYMENT', 150_000n, 0n, 0n, 150_000n),
      // Cashfree Credit Card overcharged MDR (₹150 instead of ₹100) -> FEE_OVERCHARGE
      makePg('pg-2', 'cashfree', 'ORD-CF-102', 'ICICN2606150002', 'CREDIT_CARD', 'PAYMENT', 500_000n, 15_000n, 2_700n, 482_300n),
      makePg('pg-3', 'phonepe', 'ORD-PPE-103', 'PPEUTR260615003', 'UPI', 'PAYMENT', 249_900n, 0n, 0n, 249_900n),
      makePg('pg-4', 'billdesk', 'ORD-BD-104', 'BDUTR2606150004', 'NETBANKING', 'PAYMENT', 300_000n, 4_500n, 810n, 294_690n),
      makePg('pg-5', 'paytm', 'ORD-PTM-105', 'PTMUTR260615005', 'UPI', 'PAYMENT', 120_000n, 0n, 0n, 120_000n),
      // Double debit settled on both Razorpay and PayU
      makePg('pg-6a', 'razorpay', 'ORD-DBL-106', 'HDFCN2606150001', 'CREDIT_CARD', 'PAYMENT', 400_000n, 8_000n, 1_440n, 390_560n),
      makePg('pg-6b', 'payu', 'ORD-DBL-106', 'PAYUUTR26061506', 'CREDIT_CARD', 'PAYMENT', 400_000n, 8_000n, 1_440n, 390_560n),
      // Orphan PhonePe settlement triggering Pass-3 SUGGESTED_MATCH
      makePg('pg-7', 'phonepe', 'TRUNC_107', 'PPEUTR260615003', 'UPI', 'PAYMENT', 185_000n, 0n, 0n, 185_000n),
      // Refund making PayU net-negative cycle example -> Credits 2190 Carry-Forward
      makePg('pg-8', 'payu', null, 'PAYUUTR26061506', 'CREDIT_CARD', 'REFUND', -600_000n, 0n, 0n, -600_000n),
    ];

    this.bankStatements = [
      {
        id: 'b-1',
        orgId: this.orgId,
        bankName: 'HDFC',
        bankAccount: '50200011223344',
        utrNumber: 'HDFCN2606150001',
        direction: 'CREDIT',
        currency: 'INR',
        signedMinor: 150_000n + 390_560n,
        valueDate: d2,
        narration: 'NEFT CR RAZORPAY HDFCN2606150001',
      },
      {
        id: 'b-2',
        orgId: this.orgId,
        bankName: 'ICICI',
        bankAccount: '000405012345',
        utrNumber: 'ICICN2606150002',
        direction: 'CREDIT',
        currency: 'INR',
        signedMinor: 482_300n,
        valueDate: d2,
        narration: 'NEFT CR CASHFREE ICICN2606150002',
      },
      {
        id: 'b-3',
        orgId: this.orgId,
        bankName: 'HDFC',
        bankAccount: '50200011223344',
        utrNumber: 'PPEUTR260615003',
        direction: 'CREDIT',
        currency: 'INR',
        signedMinor: 249_900n + 185_000n,
        valueDate: d2,
        narration: 'NEFT CR PHONEPE PPEUTR260615003',
      },
      {
        id: 'b-4',
        orgId: this.orgId,
        bankName: 'AXIS',
        bankAccount: '919020012345',
        utrNumber: 'BDUTR2606150004',
        direction: 'CREDIT',
        currency: 'INR',
        signedMinor: 294_690n,
        valueDate: d2,
        narration: 'NEFT CR BILLDESK BDUTR2606150004',
      },
      // Paytm UTR intentionally omitted to show DELAYED_SETTLEMENT / MISSING_IN_BANK!
    ];

    this.adminPolicy = {
      categoryId: 'cat-admin-full',
      orgId: this.orgId,
      name: 'admin_full',
      description: 'Unrestricted organizational admin view with script vault & checker privileges',
      allowedGateways: [],
      allowedBusinessUnits: [],
      maxLookbackDays: null,
      maxRowAmountMinor: null,
      columnMasks: {},
      allowRawDiskExport: true,
      allowScriptAdmin: true,
      allowMakerCheckerApprove: true,
    };

    this.engineerPolicy = {
      categoryId: 'cat-payments-eng',
      orgId: this.orgId,
      name: 'payments_engineer',
      description:
        'Restricted to Razorpay & PhonePe; masks UTR tail-4, tokenizes customer_ref, blocks raw disk export',
      allowedGateways: ['razorpay', 'phonepe'],
      allowedBusinessUnits: [],
      maxLookbackDays: 90,
      maxRowAmountMinor: null,
      columnMasks: {
        customer_ref: 'BLAKE3_TOKEN',
        bank_account: 'MASK_TAIL4',
        utr_number: 'MASK_TAIL4',
        narration: 'ALLOW',
      },
      allowRawDiskExport: false,
      allowScriptAdmin: false,
      allowMakerCheckerApprove: false,
    };

    this.apiKeys = [
      {
        keyId: 'key-admin-ops',
        label: 'org_admin_ops',
        category: 'admin_full',
        status: 'ACTIVE',
        requestsUsed: 42,
        requestsLimit: 100_000,
        rowsReadUsed: 12_400,
        rowsReadLimit: 5_000_000,
        rowsIngestedUsed: 9,
        rowsIngestedLimit: 5_000_000,
        exportsUsed: 3,
        exportsLimit: 500,
      },
      {
        keyId: 'key-eng-priya',
        label: 'eng_priya_payments',
        category: 'payments_engineer',
        status: 'ACTIVE',
        requestsUsed: 100,
        requestsLimit: 100, // Exhausted -> pending refill request in queue
        rowsReadUsed: 5_000,
        rowsReadLimit: 5_000,
        rowsIngestedUsed: 0,
        rowsIngestedLimit: 50_000,
        exportsUsed: 0,
        exportsLimit: 0,
      },
    ];

    this.recomputeReconciliationAndErp();

    // Encrypt built-in Lua rule into AES-256-GCM script vault
    const encryptedDefault = this.vault.encrypt(
      this.orgId,
      'scr-default-fees',
      'default_fees_and_blockers',
      'FEE_AND_BLOCKER',
      1,
      DEFAULT_LUA_SOURCE,
      'org_admin_ops',
    );
    this.encryptedScripts.set(encryptedDefault.slug, encryptedDefault);

    // Seed Maker-Checker queue
    const nowIso = new Date().toISOString();
    this.makerCheckerQueue = [
      {
        requestId: `mc-${String(this.reqCounter++).padStart(4, '0')}`,
        orgId: this.orgId,
        actionKind: 'QUOTA_REFILL',
        apiKeyId: 'key-eng-priya',
        requestedQuotaDimension: 'REQUESTS',
        requestedRefillAmount: 500,
        makerActorId: 'eng_priya_payments',
        makerReason: 'Hit 0 remaining requests quota investigating Cashfree FeeOvercharge',
        status: 'PENDING',
        checkerActorId: null,
        checkerNote: null,
        createdAt: nowIso,
        decidedAt: null,
      },
    ];

    const firstCand = this.reconOutput.suggestedMatches[0];
    if (firstCand) {
      this.makerCheckerQueue.push({
        requestId: `mc-${String(this.reqCounter++).padStart(4, '0')}`,
        orgId: this.orgId,
        actionKind: 'CONFIRM_SUGGESTED_MATCH',
        candidateId: firstCand.id,
        orderId: firstCand.orderId,
        pgEntryId: firstCand.pgEntryId,
        makerActorId: 'eng_priya_payments',
        makerReason: `Pass-3 PhonePe ${firstCand.confidenceScore}% confidence match confirmed against UTR`,
        status: 'PENDING',
        checkerActorId: null,
        checkerNote: null,
        createdAt: nowIso,
        decidedAt: null,
      });
    }

    // Seed RFC 8785 JCS audit chain + initial Ed25519 Merkle checkpoint
    this.appendAudit('DEMO_SEED_BATCH', 'demo_admin', '6_indian_pgs');
    this.appendAudit('ENCRYPT_LUA_SCRIPT', 'org_admin_ops', 'default_fees_and_blockers');
    this.appendAudit('RECON_CHECKPOINT', 'engine_v2_1', this.reconOutput.checkpoint.checkpointId);
    this.mintMerkleCheckpoint();
  }

  public recomputeReconciliationAndErp() {
    this.reconOutput = runFourWayReconciliation(
      defaultMatcherConfig(this.orgId, this.asOfDate),
      this.calendar,
      this.feeRules,
      this.orders,
      this.switchAttempts,
      this.pgSettlements,
      this.bankStatements,
    );

    const byGw = new Map<GatewayId, GatewaySettlement[]>();
    for (const e of this.pgSettlements) {
      const list = byGw.get(e.gateway) ?? [];
      list.push(e);
      byGw.set(e.gateway, list);
    }

    const mapping = defaultGlMappingConfig();
    const vouchers: ErpJournalVoucher[] = [];
    for (const [gw, entries] of byGw.entries()) {
      vouchers.push(buildGatewayJournalVoucher(this.orgId, gw, this.asOfDate, entries, mapping));
    }
    this.erpVouchers = vouchers.sort((a, b) => a.gateway.localeCompare(b.gateway));
  }

  public appendAudit(action: string, actorId: string, entityId: string): AuditChainRecord {
    const id = this.auditRecords.length + 1;
    const prevHash =
      this.auditRecords.length > 0
        ? this.auditRecords[this.auditRecords.length - 1].entryHash
        : GENESIS_PREV_HASH;
    const createdAtUtc = new Date().toISOString();
    const entryJcs = toJcsString({
      action,
      actor_id: actorId,
      created_at_utc: createdAtUtc,
      entity_id: entityId,
      seq_no: id,
    });
    const entryHash = computeAuditEntryHash(this.orgId, prevHash, entryJcs);
    const rec: AuditChainRecord = {
      id,
      orgId: this.orgId,
      action,
      actorId,
      entityId,
      createdAtUtc,
      prevHash,
      entryHash,
      entryJcs,
    };
    this.auditRecords.push(rec);
    return rec;
  }

  public mintMerkleCheckpoint(): SignedMerkleCheckpoint {
    const leaves = this.auditRecords.map((r) => r.entryHash);
    const rootHex = computeMerkleRootHex(leaves);
    const seq = this.merkleCheckpoints.length + 1;
    const prevRoot =
      this.merkleCheckpoints.length > 0
        ? this.merkleCheckpoints[this.merkleCheckpoints.length - 1].merkleRootHex
        : '0'.repeat(64);
    const ckpt = signMerkleCheckpoint(
      this.keyring,
      this.orgId,
      seq,
      this.auditRecords.length,
      prevRoot,
      rootHex,
    );
    this.merkleCheckpoints.push(ckpt);
    return ckpt;
  }

  public verifyAudit() {
    const chain = verifyTenantAuditChain(this.orgId, this.auditRecords);
    const checkpointsValid = this.merkleCheckpoints.every((c) =>
      verifyMerkleCheckpoint(this.keyring, c),
    );
    return {
      chainValid: chain.valid && checkpointsValid,
      checkedRecords: chain.checked,
      reason: chain.reason,
      tipHash:
        this.auditRecords[this.auditRecords.length - 1]?.entryHash ?? GENESIS_PREV_HASH,
      verifiedCheckpoints: this.merkleCheckpoints.length,
      publicKeyFingerprint: this.keyring.publicKeyFingerprint,
    };
  }

  public getPolicy(role: 'admin' | 'engineer'): CategoryBlockerPolicy {
    return role === 'engineer' ? this.engineerPolicy : this.adminPolicy;
  }

  public getBlockerPreview(role: 'admin' | 'engineer'): {
    policy: CategoryBlockerPolicy;
    totalRows: number;
    visibleRows: MaskedSettlementRow[];
  } {
    const policy = this.getPolicy(role);
    const visibleRows = applyBlockerToSettlements(policy, this.asOfDate, this.pgSettlements);
    return {
      policy,
      totalRows: this.pgSettlements.length,
      visibleRows,
    };
  }

  public runOlapSql(sql: string, role: 'admin' | 'engineer'): OlapQueryResult {
    const policy = this.getPolicy(role);
    const keyIndex = role === 'engineer' ? 1 : 0;
    const key = this.apiKeys[keyIndex];

    if (key.status !== 'ACTIVE') {
      throw new Error(`API key '${key.label}' is ${key.status}; query blocked.`);
    }
    if (key.requestsUsed >= key.requestsLimit) {
      throw new Error(
        `QUOTA_EXHAUSTED: '${key.label}' has 0 remaining REQUESTS (${key.requestsUsed}/${key.requestsLimit}). Submit or approve a quota refill in Governance.`,
      );
    }

    const result = executeGuardedSql(sql, policy, this.asOfDate, {
      orders: this.orders,
      pgSettlements: this.pgSettlements,
      bankStatements: this.bankStatements,
    });

    if (key.rowsReadUsed + result.quotaRowsReadCost > key.rowsReadLimit) {
      throw new Error(
        `QUOTA_EXHAUSTED: Query requires ${result.quotaRowsReadCost} rows_read but '${key.label}' only has ${Math.max(0, key.rowsReadLimit - key.rowsReadUsed)} remaining.`,
      );
    }

    key.requestsUsed += 1;
    key.rowsReadUsed += result.quotaRowsReadCost;
    return result;
  }

  public ingestSettlement(input: {
    gateway: GatewayId;
    orderId: string;
    utrNumber: string;
    paymentRail: PaymentRail;
    grossRupees: number;
    feeRupees: number;
    taxRupees: number;
    includeMatchingOrder?: boolean;
    includeMatchingBank?: boolean;
  }): { entryId: string; auditSeq: number } {
    const grossMinor = BigInt(Math.round(input.grossRupees * 100));
    const feeMinor = BigInt(Math.round(input.feeRupees * 100));
    const taxMinor = BigInt(Math.round(input.taxRupees * 100));
    const netMinor = grossMinor - feeMinor - taxMinor;
    const entryId = `pg-live-${this.pgSettlements.length + 1}`;
    const utr = input.utrNumber.trim().toUpperCase();

    if (input.includeMatchingOrder && input.orderId.trim()) {
      const existing = this.orders.find((o) => o.orderId === input.orderId.trim());
      if (!existing) {
        this.orders.push({
          id: `ord_${input.orderId.trim()}`,
          orgId: this.orgId,
          orderId: input.orderId.trim(),
          pgPaymentId: `pay_${input.orderId.trim()}`,
          rrn: null,
          gateway: input.gateway,
          paymentRail: input.paymentRail,
          cardNetwork: null,
          currency: 'INR',
          grossMinor,
          customerSurchargeMinor: 0n,
          orderDate: '2026-06-14',
          customerRef: `cust_${input.orderId.trim().toLowerCase()}@example.in`,
          businessUnit: 'retail',
          captureTrack: 'CAPTURED',
          settlementTrack: 'UNSETTLED',
        });
      }
    }

    this.pgSettlements.push({
      id: entryId,
      orgId: this.orgId,
      gateway: input.gateway,
      orderId: input.orderId.trim() || null,
      pgPaymentId: input.orderId.trim() ? `pay_${input.orderId.trim()}` : null,
      pgSettlementId: `setl_${utr}`,
      rrn: null,
      utrNumber: utr || null,
      entryKind: 'PAYMENT',
      paymentRail: input.paymentRail,
      cardNetwork: null,
      currency: 'INR',
      grossMinor,
      feeMinor,
      taxMinor,
      tdsMinor: 0n,
      netMinor,
      settledDate: this.asOfDate,
      isCarryForwardNegative: false,
    });

    if (input.includeMatchingBank && utr) {
      this.bankStatements.push({
        id: `b-live-${this.bankStatements.length + 1}`,
        orgId: this.orgId,
        bankName: 'HDFC',
        bankAccount: '50200011223344',
        utrNumber: utr,
        direction: 'CREDIT',
        currency: 'INR',
        signedMinor: netMinor,
        valueDate: this.asOfDate,
        narration: `NEFT CR ${input.gateway.toUpperCase()} ${utr}`,
      });
    }

    this.apiKeys[0].rowsIngestedUsed += 1;
    this.recomputeReconciliationAndErp();
    const audit = this.appendAudit('INGEST_SETTLEMENT_ENTRY', 'org_admin_ops', entryId);
    return { entryId, auditSeq: audit.id };
  }

  public submitQuotaRefillRequest(input: {
    apiKeyId: string;
    dimension: QuotaDimension;
    amount: number;
    makerActorId: string;
    reason: string;
  }): MakerCheckerRequest {
    const req: MakerCheckerRequest = {
      requestId: `mc-${String(this.reqCounter++).padStart(4, '0')}`,
      orgId: this.orgId,
      actionKind: 'QUOTA_REFILL',
      apiKeyId: input.apiKeyId,
      requestedQuotaDimension: input.dimension,
      requestedRefillAmount: input.amount,
      makerActorId: input.makerActorId,
      makerReason: input.reason,
      status: 'PENDING',
      checkerActorId: null,
      checkerNote: null,
      createdAt: new Date().toISOString(),
      decidedAt: null,
    };
    this.makerCheckerQueue.unshift(req);
    this.appendAudit('SUBMIT_GOVERNANCE_REQUEST', input.makerActorId, req.requestId);
    return req;
  }

  public decideGovernanceRequest(
    requestId: string,
    approve: boolean,
    checkerActorId: string,
    note: string,
  ): MakerCheckerRequest {
    const req = this.makerCheckerQueue.find((r) => r.requestId === requestId);
    if (!req) throw new Error(`Governance request ${requestId} not found.`);
    if (req.status !== 'PENDING') {
      throw new Error(`Request ${requestId} is already ${req.status}.`);
    }
    if (req.makerActorId.toLowerCase() === checkerActorId.toLowerCase()) {
      throw new Error(
        `4-eyes policy violation: maker '${req.makerActorId}' cannot approve own request.`,
      );
    }

    req.status = approve ? 'APPROVED' : 'REJECTED';
    req.checkerActorId = checkerActorId;
    req.checkerNote = note || (approve ? 'Approved via ReconOps Admin Console' : 'Rejected');
    req.decidedAt = new Date().toISOString();

    if (approve && req.actionKind === 'QUOTA_REFILL' && req.apiKeyId) {
      const k = this.apiKeys.find((item) => item.keyId === req.apiKeyId);
      if (k) {
        const addAmt = req.requestedRefillAmount ?? 500;
        if (req.requestedQuotaDimension === 'ROWS_READ') {
          k.rowsReadLimit += addAmt;
        } else if (req.requestedQuotaDimension === 'ROWS_INGESTED') {
          k.rowsIngestedLimit += addAmt;
        } else if (req.requestedQuotaDimension === 'EXPORTS') {
          k.exportsLimit += addAmt;
        } else {
          k.requestsLimit += addAmt;
          k.rowsReadLimit += 25_000;
        }
      }
    }

    if (approve && req.actionKind === 'CONFIRM_SUGGESTED_MATCH' && req.orderId && req.pgEntryId) {
      const pg = this.pgSettlements.find((p) => p.id === req.pgEntryId);
      if (pg) {
        pg.orderId = req.orderId;
        this.recomputeReconciliationAndErp();
      }
    }

    this.appendAudit(
      approve ? 'APPROVE_GOVERNANCE_REQUEST' : 'REJECT_GOVERNANCE_REQUEST',
      checkerActorId,
      req.requestId,
    );
    return req;
  }

  public refillKeyQuota(keyId: string, dimension: QuotaDimension, addAmount: number): ApiKeyRow {
    const key = this.apiKeys.find((k) => k.keyId === keyId);
    if (!key) throw new Error(`API key ${keyId} not found.`);
    if (addAmount <= 0) throw new Error('Refill amount must be positive.');
    switch (dimension) {
      case 'REQUESTS':
        key.requestsLimit += addAmount;
        break;
      case 'ROWS_READ':
        key.rowsReadLimit += addAmount;
        break;
      case 'ROWS_INGESTED':
        key.rowsIngestedLimit += addAmount;
        break;
      case 'EXPORTS':
        key.exportsLimit += addAmount;
        break;
    }
    this.appendAudit('ADMIN_REFILL_QUOTA', 'org_admin_ops', `${key.label}:${dimension}+${addAmount}`);
    return key;
  }

  public setKeyStatus(keyId: string, status: 'ACTIVE' | 'FROZEN' | 'REVOKED'): ApiKeyRow {
    const key = this.apiKeys.find((k) => k.keyId === keyId);
    if (!key) throw new Error(`API key ${keyId} not found.`);
    key.status = status;
    this.appendAudit('ADMIN_SET_KEY_STATUS', 'org_admin_ops', `${key.label}:${status}`);
    return key;
  }

  public evaluateLuaFee(input: {
    grossRupees: number;
    paymentRail: PaymentRail;
    cardNetwork: CardNetwork | null;
  }) {
    const grossMinor = BigInt(Math.round(input.grossRupees * 100));
    const res = evaluateBuiltinLuaFeeRule({
      grossMinor,
      paymentRail: input.paymentRail,
      cardNetwork: input.cardNetwork,
    });
    return {
      grossMinor: grossMinor.toString(),
      grossDisplay: formatMoney(grossMinor, 'INR'),
      appliedBps: res.appliedBps,
      mdrMinor: res.mdrMinor.toString(),
      mdrDisplay: formatMoney(res.mdrMinor, 'INR'),
      gstMinor: res.gstMinor.toString(),
      gstDisplay: formatMoney(res.gstMinor, 'INR'),
      cgstMinor: res.cgstMinor.toString(),
      cgstDisplay: formatMoney(res.cgstMinor, 'INR'),
      sgstMinor: res.sgstMinor.toString(),
      sgstDisplay: formatMoney(res.sgstMinor, 'INR'),
      netMinor: res.netMinor.toString(),
      netDisplay: formatMoney(res.netMinor, 'INR'),
    };
  }

  public exportErpVoucher(
    gateway: GatewayId,
    format: 'tally_xml' | 'zoho_csv' | 'netsuite_csv',
  ): { filename: string; contentType: string; content: string } {
    const voucher = this.erpVouchers.find((v) => v.gateway === gateway);
    if (!voucher) {
      throw new Error(`No ERP voucher found for gateway '${gateway}'.`);
    }
    this.apiKeys[0].exportsUsed += 1;
    this.appendAudit('EXPORT_ERP_VOUCHER', 'org_admin_ops', `${gateway}:${format}`);
    if (format === 'tally_xml') {
      return {
        filename: `reconops-${gateway}-${voucher.voucherDate}.xml`,
        contentType: 'application/xml',
        content: renderTallyPrimeXml(voucher),
      };
    }
    if (format === 'zoho_csv') {
      return {
        filename: `reconops-${gateway}-zoho-${voucher.voucherDate}.csv`,
        contentType: 'text/csv',
        content: renderZohoBooksCsv(voucher),
      };
    }
    return {
      filename: `reconops-${gateway}-netsuite-${voucher.voucherDate}.csv`,
      contentType: 'text/csv',
      content: renderNetsuiteCsv(voucher),
    };
  }

  public serializeWorkspace(role: 'admin' | 'engineer') {
    const policy = this.getPolicy(role);
    const blockerPreview = this.getBlockerPreview(role);
    const defaultScript = this.encryptedScripts.get('default_fees_and_blockers')!;
    const luaSample = evaluateBuiltinLuaFeeRule({
      grossMinor: 500_000n,
      paymentRail: 'CREDIT_CARD',
      cardNetwork: 'AMEX',
    });

    return {
      orgId: this.orgId,
      orgSlug: this.orgSlug,
      asOfDate: this.asOfDate,
      role,
      activePolicy: {
        ...policy,
        maxRowAmountMinor: policy.maxRowAmountMinor?.toString() ?? null,
      },
      checkpoint: {
        ...this.reconOutput.checkpoint,
        receivableAtRiskMinor: this.reconOutput.checkpoint.receivableAtRiskMinor.toString(),
        receivableAtRiskDisplay: formatMoney(
          this.reconOutput.checkpoint.receivableAtRiskMinor,
          this.reconOutput.checkpoint.currency,
        ),
        unallocatedCashLiabilityMinor:
          this.reconOutput.checkpoint.unallocatedCashLiabilityMinor.toString(),
        unallocatedCashLiabilityDisplay: formatMoney(
          this.reconOutput.checkpoint.unallocatedCashLiabilityMinor,
          this.reconOutput.checkpoint.currency,
        ),
      },
      exceptions: this.reconOutput.exceptions.map((ex) => ({
        ...ex,
        expectedMinor: ex.expectedMinor.toString(),
        expectedDisplay: formatMoney(ex.expectedMinor, ex.currency),
        actualMinor: ex.actualMinor.toString(),
        actualDisplay: formatMoney(ex.actualMinor, ex.currency),
        varianceMinor: ex.varianceMinor.toString(),
        varianceDisplay: formatMoney(ex.varianceMinor, ex.currency),
        triage: diagnoseException(ex),
      })),
      suggestedMatches: this.reconOutput.suggestedMatches.map((c) => ({
        ...c,
        orderAmountMinor: c.orderAmountMinor.toString(),
        orderAmountDisplay: formatMoney(c.orderAmountMinor, c.currency),
        pgAmountMinor: c.pgAmountMinor.toString(),
        pgAmountDisplay: formatMoney(c.pgAmountMinor, c.currency),
      })),
      utrStates: this.reconOutput.utrStates.map((u) => ({
        ...u,
        expectedPgNetMinor: u.expectedPgNetMinor.toString(),
        expectedPgNetDisplay: formatMoney(u.expectedPgNetMinor, u.currency),
        confirmedBankMinor: u.confirmedBankMinor.toString(),
        confirmedBankDisplay: formatMoney(u.confirmedBankMinor, u.currency),
      })),
      erpVouchers: this.erpVouchers.map((v) => ({
        ...v,
        totalDebitMinor: v.totalDebitMinor.toString(),
        totalDebitDisplay: formatMoney(v.totalDebitMinor, v.currency),
        totalCreditMinor: v.totalCreditMinor.toString(),
        totalCreditDisplay: formatMoney(v.totalCreditMinor, v.currency),
        lines: v.lines.map((l) => ({
          ...l,
          debitMinor: l.debitMinor.toString(),
          debitDisplay: l.debitMinor > 0n ? formatMoney(l.debitMinor, v.currency) : '—',
          creditMinor: l.creditMinor.toString(),
          creditDisplay: l.creditMinor > 0n ? formatMoney(l.creditMinor, v.currency) : '—',
        })),
      })),
      blockerPreview: {
        totalRows: blockerPreview.totalRows,
        visibleCount: blockerPreview.visibleRows.length,
        rows: blockerPreview.visibleRows,
      },
      apiKeys: this.apiKeys,
      makerCheckerQueue: this.makerCheckerQueue,
      encryptedScript: {
        ...defaultScript,
        source: role === 'admin' ? this.vault.decrypt(this.orgId, defaultScript) : null,
        summary: `AES-256-GCM kv=${defaultScript.keyVersion} rev=${defaultScript.scriptRevision} sha256=${defaultScript.plaintextDigestHex.slice(0, 12)}.. -> AMEX ₹5,000 net=${luaSample.netMinor.toString()}p`,
      },
      audit: {
        verification: this.verifyAudit(),
        records: this.auditRecords,
        merkleCheckpoints: this.merkleCheckpoints,
      },
    };
  }
}

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReconOpsWorkspace } from './src/engine/workspace.ts';
import type { CardNetwork, GatewayId, PaymentRail, QuotaDimension } from './src/engine/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';

const workspace = new ReconOpsWorkspace();
const app = express();
app.use(express.json({ limit: '2mb' }));

function parseRole(raw: unknown): 'admin' | 'engineer' {
  return raw === 'engineer' ? 'engineer' : 'admin';
}

// Health check (ported from crates/reconops-server/src/api.rs)
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    version: '2.1.0',
    engine: 'reconops-deterministic-ts',
    org_slug: workspace.orgSlug,
  });
});

// Complete workspace snapshot for active role view
app.get('/v2/workspace', (req, res) => {
  const role = parseRole(req.query.role);
  res.json(workspace.serializeWorkspace(role));
});

// Whoami (ported from /v2/whoami)
app.get('/v2/whoami', (req, res) => {
  const role = parseRole(req.query.role);
  const policy = workspace.getPolicy(role);
  const key = role === 'engineer' ? workspace.apiKeys[1] : workspace.apiKeys[0];
  res.json({
    key_id: key.keyId,
    org_id: workspace.orgId,
    org_slug: workspace.orgSlug,
    category: policy.name,
    allow_raw_disk_export: policy.allowRawDiskExport,
    allow_script_admin: policy.allowScriptAdmin,
    allow_maker_checker_approve: policy.allowMakerCheckerApprove,
  });
});

// Live settlement ingestion (ported from /v2/ingest/settlements)
app.post('/v2/ingest/settlements', (req, res) => {
  try {
    const body = req.body ?? {};
    const gateway = String(body.gateway || 'razorpay') as GatewayId;
    const orderId = String(body.orderId || '').trim();
    const utrNumber = String(body.utrNumber || '').trim();
    const paymentRail = String(body.paymentRail || 'UPI') as PaymentRail;
    const grossRupees = Number(body.grossRupees);
    const feeRupees = Number(body.feeRupees ?? 0);
    const taxRupees = Number(body.taxRupees ?? 0);

    if (!orderId) {
      return res.status(400).json({ error_code: 'INVALID_INPUT', message: 'Order ID is required.' });
    }
    if (!Number.isFinite(grossRupees) || grossRupees <= 0) {
      return res
        .status(400)
        .json({ error_code: 'INVALID_INPUT', message: 'Gross amount must be greater than 0.' });
    }
    if (!Number.isFinite(feeRupees) || feeRupees < 0 || !Number.isFinite(taxRupees) || taxRupees < 0) {
      return res
        .status(400)
        .json({ error_code: 'INVALID_INPUT', message: 'Fee and GST amounts cannot be negative.' });
    }

    const ingested = workspace.ingestSettlement({
      gateway,
      orderId,
      utrNumber,
      paymentRail,
      grossRupees,
      feeRupees,
      taxRupees,
      includeMatchingOrder: Boolean(body.includeMatchingOrder),
      includeMatchingBank: Boolean(body.includeMatchingBank),
    });

    res.status(201).json({
      ...ingested,
      workspace: workspace.serializeWorkspace(parseRole(body.role)),
    });
  } catch (err) {
    res.status(400).json({
      error_code: 'INGEST_ERROR',
      message: err instanceof Error ? err.message : 'Failed to ingest settlement.',
    });
  }
});

// Guarded OLAP SQL endpoint (ported from /v2/olap/sql)
app.post('/v2/olap/sql', (req, res) => {
  try {
    const sql = String(req.body?.sql || '');
    const role = parseRole(req.body?.role);
    const result = workspace.runOlapSql(sql, role);
    res.json({
      result,
      apiKeys: workspace.apiKeys,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'SQL execution failed.';
    const status = msg.startsWith('QUOTA_EXHAUSTED') ? 429 : 400;
    res.status(status).json({
      error_code: status === 429 ? 'QUOTA_EXHAUSTED' : 'SQL_GUARD_REJECTED',
      message: msg,
    });
  }
});

// Deterministic Lua fee calculator
app.post('/v2/lua/evaluate', (req, res) => {
  const grossRupees = Number(req.body?.grossRupees);
  const paymentRail = String(req.body?.paymentRail || 'CREDIT_CARD') as PaymentRail;
  const cardNetwork = (req.body?.cardNetwork || null) as CardNetwork | null;
  if (!Number.isFinite(grossRupees) || grossRupees <= 0) {
    return res
      .status(400)
      .json({ error_code: 'INVALID_INPUT', message: 'Gross amount must be greater than 0.' });
  }
  const output = workspace.evaluateLuaFee({ grossRupees, paymentRail, cardNetwork });
  res.json(output);
});

// Admin API key refill (ported from /v2/admin/keys/:keyId/refill)
app.post('/v2/admin/keys/:keyId/refill', (req, res) => {
  try {
    const role = parseRole(req.body?.role);
    if (role !== 'admin') {
      return res
        .status(403)
        .json({ error_code: 'ADMIN_REQUIRED', message: 'Admin role required to refill quotas.' });
    }
    const dimension = String(req.body?.dimension || 'REQUESTS') as QuotaDimension;
    const addAmount = Number(req.body?.addAmount || 500);
    workspace.refillKeyQuota(req.params.keyId, dimension, addAmount);
    res.json({ workspace: workspace.serializeWorkspace(role) });
  } catch (err) {
    res.status(400).json({
      error_code: 'REFILL_ERROR',
      message: err instanceof Error ? err.message : 'Failed to refill quota.',
    });
  }
});

// Admin API key status toggle (ported from /v2/admin/keys/:keyId/status)
app.post('/v2/admin/keys/:keyId/status', (req, res) => {
  try {
    const role = parseRole(req.body?.role);
    if (role !== 'admin') {
      return res
        .status(403)
        .json({ error_code: 'ADMIN_REQUIRED', message: 'Admin role required to change key status.' });
    }
    const status = String(req.body?.status || '') as 'ACTIVE' | 'FROZEN' | 'REVOKED';
    if (!['ACTIVE', 'FROZEN', 'REVOKED'].includes(status)) {
      return res
        .status(400)
        .json({ error_code: 'INVALID_STATUS', message: 'Expected ACTIVE, FROZEN, or REVOKED.' });
    }
    workspace.setKeyStatus(req.params.keyId, status);
    res.json({ workspace: workspace.serializeWorkspace(role) });
  } catch (err) {
    res.status(400).json({
      error_code: 'KEY_STATUS_ERROR',
      message: err instanceof Error ? err.message : 'Failed to update key status.',
    });
  }
});

// Submit Maker-Checker governance request (ported from /v2/governance/requests)
app.post('/v2/governance/requests', (req, res) => {
  try {
    const apiKeyId = String(req.body?.apiKeyId || 'key-eng-priya');
    const dimension = String(req.body?.dimension || 'ROWS_READ') as QuotaDimension;
    const amount = Number(req.body?.amount || 50_000);
    const reason = String(req.body?.reason || '').trim();
    const role = parseRole(req.body?.role);
    if (!reason) {
      return res
        .status(400)
        .json({ error_code: 'INVALID_INPUT', message: 'Request justification reason is required.' });
    }
    workspace.submitQuotaRefillRequest({
      apiKeyId,
      dimension,
      amount,
      makerActorId: 'eng_priya_payments',
      reason,
    });
    res.status(201).json({ workspace: workspace.serializeWorkspace(role) });
  } catch (err) {
    res.status(400).json({
      error_code: 'GOVERNANCE_ERROR',
      message: err instanceof Error ? err.message : 'Failed to submit governance request.',
    });
  }
});

// Decide Maker-Checker governance request (ported from /v2/governance/requests/:requestId/decide)
app.post('/v2/governance/requests/:requestId/decide', (req, res) => {
  try {
    const role = parseRole(req.body?.role);
    if (role !== 'admin') {
      return res.status(403).json({
        error_code: 'CHECKER_REQUIRED',
        message: 'Switch to Admin role to exercise Checker approval privileges.',
      });
    }
    const approve = Boolean(req.body?.approve);
    const note = String(req.body?.note || '').trim();
    workspace.decideGovernanceRequest(req.params.requestId, approve, 'admin_checker', note);
    res.json({ workspace: workspace.serializeWorkspace(role) });
  } catch (err) {
    res.status(409).json({
      error_code: 'CANNOT_DECIDE',
      message: err instanceof Error ? err.message : 'Unable to decide request.',
    });
  }
});

// ERP Export preview/download (Tally Prime XML, Zoho Books CSV, NetSuite CSV)
app.get('/v2/erp/:gateway/export', (req, res) => {
  try {
    const role = parseRole(req.query.role);
    const policy = workspace.getPolicy(role);
    if (!policy.allowRawDiskExport) {
      return res.status(403).json({
        error_code: 'EXPORT_BLOCKED',
        message: `Category policy '${policy.name}' blocks raw ERP disk exports.`,
      });
    }
    const format = String(req.query.format || 'tally_xml') as
      | 'tally_xml'
      | 'zoho_csv'
      | 'netsuite_csv';
    const exported = workspace.exportErpVoucher(req.params.gateway as GatewayId, format);
    res.json(exported);
  } catch (err) {
    res.status(400).json({
      error_code: 'EXPORT_ERROR',
      message: err instanceof Error ? err.message : 'Failed to render ERP export.',
    });
  }
});

// Audit verification & Ed25519 Merkle checkpoint minting
app.get('/v2/audit/verify', (_req, res) => {
  res.json(workspace.verifyAudit());
});

app.post('/v2/audit/checkpoint', (req, res) => {
  const role = parseRole(req.body?.role);
  const checkpoint = workspace.mintMerkleCheckpoint();
  res.status(201).json({
    checkpoint,
    workspace: workspace.serializeWorkspace(role),
  });
});

// Session PIN verification (ported from tui.rs TuiLockGuard)
app.post('/v2/session/unlock', (req, res) => {
  const pin = String(req.body?.pin || '');
  if (pin !== workspace.sessionPin) {
    return res.status(401).json({
      unlocked: false,
      message: 'Invalid session lock PIN. Demo PIN is 246810.',
    });
  }
  res.json({ unlocked: true });
});

async function startServer() {
  const distPath = path.resolve(__dirname, 'dist');
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(distPath);

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`ReconOps v2.1 server listening on http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start ReconOps server:', err);
  process.exit(1);
});

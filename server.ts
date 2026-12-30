import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import {
  requireAuth,
  requireRole,
  type AuthRequest,
  type UserRole,
} from './src/middleware/auth.ts';
import {
  addExceptionCommentDb,
  deleteMdrRuleDb,
  getBatchByCodeDb,
  getLatestBatchDb,
  getPolicyAndRules,
  listAuditLogsDb,
  listBatchesDb,
  listGatewayMappingsDb,
  listUsersDb,
  listWriteoffApprovalsDb,
  requestWriteoffDb,
  reviewWriteoffApprovalDb,
  saveBatchAndExceptionsDb,
  saveExceptionTriageDb,
  saveGatewayMappingDb,
  updateExceptionStatusDb,
  updatePolicySettingsDb,
  updateUserRoleDb,
  upsertMdrRuleDb,
} from './src/db/repository.ts';
import { runThreeWayReconciliation } from './src/engine/reconEngine.ts';
import type {
  BankStatementRecord,
  CardNetwork,
  GatewayProvider,
  GatewaySettlementRecord,
  MerchantOrderRecord,
  PaymentRail,
  WorkflowStatus,
} from './src/types/recon.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const MODEL_NAME = 'gemini-helium';

const TRIAGE_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    severity: {
      type: 'string',
      enum: ['P0 - Critical', 'P1 - High', 'P2 - Medium', 'P3 - Low'],
      description: 'Operational severity based on financial exposure, duplicate risk, or SLA breach.',
    },
    sla_hours: {
      type: 'number',
      description: 'Target resolution SLA in hours (e.g., 2, 4, 8, 24, 48).',
    },
    owner_team: {
      type: 'string',
      enum: [
        'Payment Ops',
        'Backend Engineering',
        'Gateway Partner Support',
        'Finance & Accounting',
      ],
      description: 'Primary team responsible for investigating and resolving the exception.',
    },
    root_cause_hypothesis: {
      type: 'string',
      description:
        'Concise 2-sentence technical and operational root-cause hypothesis grounded strictly in the deterministic 3-way diff provided.',
    },
    recommended_steps: {
      type: 'array',
      items: { type: 'string' },
      description: 'Exactly 3 concrete, actionable next steps for Indian payment operations.',
    },
    ops_ticket_title: {
      type: 'string',
      description: 'Clean Jira-style ticket title including order_id and exception type.',
    },
    ops_ticket_body: {
      type: 'string',
      description:
        'Structured markdown ticket description citing order_id, UTR(s), exact INR variance from the deterministic 3-way diff, and acceptance criteria.',
    },
    gateway_escalation_email: {
      type: 'string',
      description:
        'Ready-to-send concise escalation email to the payment gateway or nodal bank settlement desk citing exact order_id, UTR(s), settlement IDs, and INR figures.',
    },
  },
  required: [
    'severity',
    'sla_hours',
    'owner_team',
    'root_cause_hypothesis',
    'recommended_steps',
    'ops_ticket_title',
    'ops_ticket_body',
    'gateway_escalation_email',
  ],
};

const SYSTEM_INSTRUCTION = `You are a Principal Indian Payment Operations & 3-Way Reconciliation Triage Specialist working on INR (₹) settlements across UPI, Credit Card (RuPay/Visa/MC/Corporate/Intl/EMI), Debit Card, and NetBanking rails across Razorpay, Cashfree, PayU, BillDesk, and Paytm with tiered MDR, 18% GST on MDR, Chargebacks, Rolling Reserves, TDS u/s 194O, and Bank Statement UTR verification.

STRICT GROUNDING RULES:
1. You NEVER recalculate, round, alter, or invent financial figures or match classifications.
2. Every INR amount, paise variance, MDR rate, GST amount, order_id, settlement_id, and UTR number you cite MUST match the exact deterministic 3-way diff provided.
3. Keep root_cause_hypothesis to exactly 2 crisp technical/operational sentences grounded strictly in the deterministic diff.
4. Provide exactly 3 concrete, actionable recommended_steps.
5. In ops_ticket_body, output clean Markdown with sections: Summary, Deterministic Evidence, and Acceptance Criteria.
6. In gateway_escalation_email, write a concise institutional email ready to send to the gateway or bank settlement desk.`;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const err = new Error(
      'GEMINI_API_KEY is not configured. Add a valid key in Settings > Secrets to run AI triage.',
    );
    (err as Error & { statusCode?: number }).statusCode = 503;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

async function runSingleTriageWithRetry(payload: Record<string, unknown>) {
  const ai = getGeminiClient();
  const prompt = `Analyze this deterministic 3-way Indian payment reconciliation exception diff and return structured operational triage JSON:\n\n${JSON.stringify(payload, null, 2)}`;

  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const interaction = await ai.interactions.create({
        model: MODEL_NAME,
        input: prompt,
        system_instruction: SYSTEM_INSTRUCTION,
        generation_config: { thinking_level: 'minimal' },
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: TRIAGE_RESPONSE_SCHEMA,
        },
      });

      const rawText = interaction.output_text?.trim();
      if (!rawText) throw new Error('Gemini returned an empty triage response.');

      const parsed = JSON.parse(rawText);
      const steps = Array.isArray(parsed.recommended_steps)
        ? parsed.recommended_steps.slice(0, 3).map(String)
        : [];

      return {
        severity: parsed.severity,
        sla_hours: Number(parsed.sla_hours) || 24,
        owner_team: parsed.owner_team,
        root_cause_hypothesis: String(parsed.root_cause_hypothesis || ''),
        recommended_steps: steps,
        ops_ticket_title: String(parsed.ops_ticket_title || ''),
        ops_ticket_body: String(parsed.ops_ticket_body || ''),
        gateway_escalation_email: String(parsed.gateway_escalation_email || ''),
        generated_at: new Date().toISOString(),
        model: MODEL_NAME,
      };
    } catch (err: unknown) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes('429') ||
        msg.includes('503') ||
        msg.includes('500') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('RESOURCE_EXHAUSTED');
      if (!isTransient || attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
  throw lastError;
}

function mapGeminiError(err: unknown): { status: number; message: string } {
  const statusCode =
    (err as { statusCode?: number; status?: number })?.statusCode ??
    (err as { status?: number })?.status;
  const rawMessage = err instanceof Error ? err.message : String(err);
  if (statusCode === 503 && rawMessage.includes('GEMINI_API_KEY')) {
    return { status: 503, message: rawMessage };
  }
  if (
    rawMessage.includes('API_KEY_INVALID') ||
    rawMessage.includes('PERMISSION_DENIED') ||
    statusCode === 403
  ) {
    return { status: 403, message: 'Gemini API authentication failed. Verify GEMINI_API_KEY.' };
  }
  if (rawMessage.includes('RESOURCE_EXHAUSTED') || statusCode === 429) {
    return { status: 429, message: 'Gemini API rate limit reached. Retry in a few moments.' };
  }
  return { status: 502, message: `AI Triage request failed: ${rawMessage}` };
}

const VITE_CLIENT_NOOP_SHIM = `
const sheetsMap = new Map();
const linkSheetsMap = new Map();
if ("document" in globalThis) {
  document.querySelectorAll("style[data-vite-dev-id]").forEach((el) => {
    sheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
  });
  document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id]').forEach((el) => {
    linkSheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
  });
}
let lastInsertedStyle;
function updateStyle(id, content) {
  if (linkSheetsMap.has(id)) return;
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("type", "text/css");
    style.setAttribute("data-vite-dev-id", id);
    style.textContent = content;
    if (!lastInsertedStyle) {
      document.head.appendChild(style);
      setTimeout(() => { lastInsertedStyle = undefined; }, 0);
    } else {
      lastInsertedStyle.insertAdjacentElement("afterend", style);
    }
    lastInsertedStyle = style;
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
function removeStyle(id) {
  if (linkSheetsMap.has(id)) {
    document.querySelectorAll(\`link[rel="stylesheet"][data-vite-dev-id="\${CSS.escape(id)}"]\`).forEach((el) => el.remove());
    linkSheetsMap.delete(id);
  }
  const style = sheetsMap.get(id);
  if (style && style.parentNode) {
    style.parentNode.removeChild(style);
    sheetsMap.delete(id);
  }
}
function createHotContext() {
  return {
    data: {}, accept() {}, acceptExports() {}, dispose() {}, prune() {},
    decline() {}, invalidate() {}, on() {}, off() {}, send() {},
  };
}
function injectQuery(url, queryToInject) {
  if (url[0] !== "." && url[0] !== "/") return url;
  const pathname = url.replace(/[?#].*$/, "");
  const { search, hash } = new URL(url, "http://vite.dev");
  return \`\${pathname}?\${queryToInject}\${search ? "&" + search.slice(1) : ""}\${hash || ""}\`;
}
class ErrorOverlay extends HTMLElement {}
export { ErrorOverlay, createHotContext, injectQuery, removeStyle, updateStyle };
`;

async function createApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, mode: 'tty-3way-cloudsql', model: MODEL_NAME });
  });

  // --- Auth & RBAC ---
  app.get('/api/auth/me', requireAuth, (req: AuthRequest, res: Response) => {
    res.json({ user: req.dbUser });
  });

  app.get('/api/users', requireAuth, async (_req: AuthRequest, res: Response) => {
    try {
      const users = await listUsersDb();
      res.json({ users });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to list users' });
    }
  });

  app.patch(
    '/api/users/role',
    requireAuth,
    requireRole(['admin']),
    async (req: AuthRequest, res: Response) => {
      const { email, role } = req.body ?? {};
      const validRoles: UserRole[] = ['analyst', 'finance_manager', 'admin'];
      if (!email || typeof email !== 'string' || !validRoles.includes(role)) {
        res.status(400).json({ error: 'Provide valid email and role (analyst | finance_manager | admin).' });
        return;
      }
      try {
        const updated = await updateUserRoleDb(email, role, req.dbUser!);
        if (!updated) {
          res.status(404).json({ error: `User ${email} not found. Ask them to run \`login\` first.` });
          return;
        }
        res.json({ user: updated });
      } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to update role' });
      }
    },
  );

  // --- Tiered Effective-Dated MDR Rules & Policy ---
  app.get('/api/rules', requireAuth, async (_req: AuthRequest, res: Response) => {
    try {
      const data = await getPolicyAndRules();
      res.json(data);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load rules' });
    }
  });

  app.patch(
    '/api/rules/policy',
    requireAuth,
    requireRole(['finance_manager', 'admin']),
    async (req: AuthRequest, res: Response) => {
      const { gstRateBps, tolerancePaise, slaCutoffHours, writeoffThresholdPaise } = req.body ?? {};
      try {
        const policy = await updatePolicySettingsDb(
          {
            gstRateBps: typeof gstRateBps === 'number' ? Math.round(gstRateBps) : undefined,
            tolerancePaise: typeof tolerancePaise === 'number' ? Math.round(tolerancePaise) : undefined,
            slaCutoffHours: typeof slaCutoffHours === 'number' ? Math.round(slaCutoffHours) : undefined,
            writeoffThresholdPaise:
              typeof writeoffThresholdPaise === 'number'
                ? Math.round(writeoffThresholdPaise)
                : undefined,
          },
          req.dbUser!,
        );
        res.json({ policy });
      } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to update policy' });
      }
    },
  );

  app.post(
    '/api/rules/mdr',
    requireAuth,
    requireRole(['finance_manager', 'admin']),
    async (req: AuthRequest, res: Response) => {
      const { rail, cardNetwork, minAmountPaise, maxAmountPaise, mdrBps, effectiveFrom, effectiveTo } =
        req.body ?? {};
      const validRails: PaymentRail[] = ['UPI', 'Credit Card', 'Debit Card', 'NetBanking'];
      if (!validRails.includes(rail) || typeof mdrBps !== 'number' || mdrBps < 0 || mdrBps > 2000) {
        res.status(400).json({ error: 'Invalid rail or mdrBps (0–2000 bps).' });
        return;
      }
      try {
        const rule = await upsertMdrRuleDb(
          {
            rail,
            cardNetwork: (cardNetwork || 'standard') as CardNetwork,
            minAmountPaise: Number(minAmountPaise) || 0,
            maxAmountPaise:
              maxAmountPaise === null || maxAmountPaise === undefined ? null : Number(maxAmountPaise),
            mdrBps: Math.round(mdrBps),
            effectiveFrom: String(effectiveFrom || '2026-01-01'),
            effectiveTo: effectiveTo ? String(effectiveTo) : null,
            isActive: true,
          },
          req.dbUser!,
        );
        res.status(201).json({ rule });
      } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to create MDR rule' });
      }
    },
  );

  app.delete(
    '/api/rules/mdr/:id',
    requireAuth,
    requireRole(['finance_manager', 'admin']),
    async (req: AuthRequest, res: Response) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) {
        res.status(400).json({ error: 'Invalid rule ID.' });
        return;
      }
      try {
        const ok = await deleteMdrRuleDb(id, req.dbUser!);
        if (!ok) {
          res.status(404).json({ error: `Rule #${id} not found.` });
          return;
        }
        res.json({ deleted: id });
      } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to delete rule' });
      }
    },
  );

  // --- Multi-Gateway Column Mappings ---
  app.get('/api/mappings', requireAuth, async (_req: AuthRequest, res: Response) => {
    try {
      const mappings = await listGatewayMappingsDb();
      res.json({ mappings });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load mappings' });
    }
  });

  app.post('/api/mappings', requireAuth, async (req: AuthRequest, res: Response) => {
    const { name, gatewayType, sourceKind, columnMap } = req.body ?? {};
    if (!name || typeof name !== 'string' || !columnMap || typeof columnMap !== 'object') {
      res.status(400).json({ error: 'Mapping name and columnMap object are required.' });
      return;
    }
    try {
      const saved = await saveGatewayMappingDb(
        {
          name: name.trim(),
          gatewayType: (gatewayType || 'custom') as GatewayProvider,
          sourceKind: (sourceKind || 'gateway') as 'merchant' | 'gateway' | 'bank',
          columnMap,
        },
        req.dbUser!,
      );
      res.status(201).json({ mapping: saved });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to save mapping' });
    }
  });

  // --- 3-Way Batches & Persistence ---
  app.get('/api/batches', requireAuth, async (_req: AuthRequest, res: Response) => {
    try {
      const batches = await listBatchesDb();
      res.json({ batches });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to list batches' });
    }
  });

  app.get('/api/batches/latest', requireAuth, async (_req: AuthRequest, res: Response) => {
    try {
      const batch = await getLatestBatchDb();
      res.json({ batch });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to fetch latest batch' });
    }
  });

  app.get('/api/batches/:code', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const batch = await getBatchByCodeDb(String(req.params.code));
      if (!batch) {
        res.status(404).json({ error: `Batch ${req.params.code} not found.` });
        return;
      }
      res.json({ batch });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to fetch batch' });
    }
  });

  app.post('/api/batches/reconcile', requireAuth, async (req: AuthRequest, res: Response) => {
    const { batchCode, label, cutoffIso, merchantRows, gatewayRows, bankRows } = req.body ?? {};
    if (!Array.isArray(merchantRows) || !Array.isArray(gatewayRows) || !Array.isArray(bankRows)) {
      res.status(400).json({ error: 'merchantRows, gatewayRows, and bankRows arrays are required.' });
      return;
    }
    try {
      const { policy, rules } = await getPolicyAndRules();
      const effectiveCutoff = cutoffIso || '2026-12-30T09:00:00+05:30';
      const result = runThreeWayReconciliation(
        merchantRows as MerchantOrderRecord[],
        gatewayRows as GatewaySettlementRecord[],
        bankRows as BankStatementRecord[],
        rules,
        policy,
        effectiveCutoff,
      );
      const persisted = await saveBatchAndExceptionsDb({
        batchCode: String(batchCode || 'BATCH-3WAY'),
        label: String(label || '3-Way Reconciliation Batch'),
        cutoffIso: effectiveCutoff,
        merchantRows,
        gatewayRows,
        bankRows,
        result,
        actor: req.dbUser!,
      });
      res.status(201).json({ batch: persisted });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Reconciliation failed' });
    }
  });

  // --- Exception Workflow & Comments ---
  app.patch('/api/exceptions/:id/status', requireAuth, async (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id);
    const { status, note } = req.body ?? {};
    const valid: WorkflowStatus[] = [
      'Open',
      'Investigating',
      'Escalated',
      'Resolved',
      'Written Off',
    ];
    if (!Number.isInteger(id) || !valid.includes(status)) {
      res.status(400).json({ error: 'Valid exception ID and workflow status required.' });
      return;
    }
    try {
      const out = await updateExceptionStatusDb({
        exceptionId: id,
        status,
        note: typeof note === 'string' ? note : undefined,
        actor: req.dbUser!,
      });
      if ('error' in out) {
        res.status(out.code).json({ error: out.error });
        return;
      }
      res.json({ ok: true, status });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Status update failed' });
    }
  });

  app.post('/api/exceptions/:id/comments', requireAuth, async (req: AuthRequest, res: Response) => {
    const id = Number(req.params.id);
    const { body } = req.body ?? {};
    if (!Number.isInteger(id) || !body || typeof body !== 'string' || body.trim().length < 2) {
      res.status(400).json({ error: 'Valid exception ID and comment text are required.' });
      return;
    }
    try {
      const comment = await addExceptionCommentDb({
        exceptionId: id,
        body,
        actor: req.dbUser!,
      });
      if (!comment) {
        res.status(404).json({ error: 'Exception not found.' });
        return;
      }
      res.status(201).json({ comment });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to save comment' });
    }
  });

  // --- Maker-Checker Write-Off Approvals ---
  app.get('/api/approvals', requireAuth, async (_req: AuthRequest, res: Response) => {
    try {
      const approvals = await listWriteoffApprovalsDb();
      res.json({ approvals });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load approvals' });
    }
  });

  app.post('/api/approvals/writeoff', requireAuth, async (req: AuthRequest, res: Response) => {
    const { exceptionId, note } = req.body ?? {};
    if (!Number.isInteger(Number(exceptionId)) || typeof note !== 'string') {
      res.status(400).json({ error: 'exceptionId and note are required.' });
      return;
    }
    try {
      const out = await requestWriteoffDb({
        exceptionId: Number(exceptionId),
        note,
        actor: req.dbUser!,
      });
      if ('error' in out) {
        res.status(out.code).json({ error: out.error });
        return;
      }
      res.status(out.code).json(out);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Write-off request failed' });
    }
  });

  app.post(
    '/api/approvals/:id/review',
    requireAuth,
    requireRole(['finance_manager', 'admin']),
    async (req: AuthRequest, res: Response) => {
      const approvalId = Number(req.params.id);
      const { decision, reviewNote, breakGlass } = req.body ?? {};
      if (!Number.isInteger(approvalId) || (decision !== 'Approved' && decision !== 'Rejected')) {
        res.status(400).json({ error: 'Valid approval ID and decision (Approved | Rejected) required.' });
        return;
      }
      try {
        const out = await reviewWriteoffApprovalDb({
          approvalId,
          decision,
          reviewNote: typeof reviewNote === 'string' ? reviewNote : '',
          actor: req.dbUser!,
          breakGlass: Boolean(breakGlass),
        });
        if ('error' in out) {
          res.status(out.code).json({ error: out.error });
          return;
        }
        res.json({ ok: true, status: out.nextStatus, approvalId });
      } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Approval review failed' });
      }
    },
  );

  // --- Immutable Audit Logs ---
  app.get('/api/audit', requireAuth, async (req: AuthRequest, res: Response) => {
    const limit = Number(req.query.limit) || 40;
    const actor = typeof req.query.actor === 'string' ? req.query.actor : undefined;
    try {
      const logs = await listAuditLogsDb(limit, actor);
      res.json({ logs });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load audit logs' });
    }
  });

  // --- Gemini Structured AI Triage (Unstructured Reasoning Only) ---
  app.post('/api/triage', async (req: AuthRequest, res: Response) => {
    const { exceptionDiff, exceptionDbId } = req.body ?? {};
    if (!exceptionDiff || typeof exceptionDiff !== 'object' || !exceptionDiff.orderId) {
      res.status(400).json({ error: 'Invalid exceptionDiff payload. orderId is required.' });
      return;
    }

    try {
      const triage = await runSingleTriageWithRetry(exceptionDiff);

      // Persist triage result in PostgreSQL if caller supplied valid auth + DB exception ID
      if (exceptionDbId && req.headers.authorization?.startsWith('Bearer ')) {
        try {
          const { adminAuth } = await import('./src/lib/firebase-admin.ts');
          const { syncAuthenticatedUser } = await import('./src/middleware/auth.ts');
          const decoded = await adminAuth.verifyIdToken(
            req.headers.authorization.slice('Bearer '.length).trim(),
          );
          const dbUser = await syncAuthenticatedUser(decoded);
          await saveExceptionTriageDb(Number(exceptionDbId), triage, dbUser);
        } catch {
          // Non-fatal: still return triage result if auth header absent or local demo mode
        }
      }

      res.json({ triage });
    } catch (err) {
      const mapped = mapGeminiError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    app.get('/@vite/client', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(VITE_CLIENT_NOOP_SHIM);
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ReconOps TTY server running on http://0.0.0.0:${PORT}`);
  });
}

createApp();

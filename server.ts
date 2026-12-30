import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';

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
        'Concise 2-sentence technical and operational root-cause hypothesis grounded strictly in the deterministic diff provided.',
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
        'Structured markdown ticket description citing order_id, UTR(s), exact INR variance from the deterministic diff, and acceptance criteria.',
    },
    gateway_escalation_email: {
      type: 'string',
      description:
        'Ready-to-send concise escalation email to the payment gateway settlement desk citing exact order_id, UTR(s), settlement IDs, and INR figures. If no partner escalation is needed (e.g. timing monitor), state that clearly with an optional monitoring note.',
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

const SYSTEM_INSTRUCTION = `You are a Principal Indian Payment Operations & Reconciliation Triage Specialist working on INR (₹) settlements across UPI, Credit Card, Debit Card, and NetBanking rails with Indian MDR and 18% GST on MDR.

STRICT GROUNDING RULES:
1. You NEVER recalculate, round, alter, or invent financial figures or match classifications.
2. Every INR amount, paise variance, MDR rate, GST amount, order_id, settlement_id, and UTR number you cite MUST match the exact deterministic diff provided in the input payload.
3. Keep root_cause_hypothesis to exactly 2 crisp technical/operational sentences grounded strictly in the deterministic diff.
4. Provide exactly 3 concrete, actionable recommended_steps.
5. In ops_ticket_body, output clean Markdown with sections: Summary, Deterministic Evidence (Order ID, UTRs, Exact ₹ Variance), and Acceptance Criteria.
6. In gateway_escalation_email, write a concise, institutional email ready to send to the Indian payment gateway settlement support desk (or clearly state "No immediate gateway escalation required — retain on T+1/T+2 monitoring watch." for TIMING_CUTOFF_DELAY).
7. Severity guidelines:
   - DUPLICATE_DEBIT or financial exposure >= ₹50,000 -> P0 - Critical (SLA 4h)
   - MISSING_IN_GATEWAY / ORPHAN_IN_GATEWAY / AMOUNT_MISMATCH >= ₹10,000 -> P1 - High (SLA 8h–12h)
   - FEE_OR_GST_VARIANCE or smaller mismatches -> P2 - Medium (SLA 24h)
   - TIMING_CUTOFF_DELAY -> P3 - Low (SLA 24h–48h)`;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const err = new Error(
      'GEMINI_API_KEY is not configured. Add a valid key in Settings > Secrets to run AI triage.'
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
  const prompt = `Analyze this deterministic Indian payment reconciliation exception diff and return structured operational triage JSON:\n\n${JSON.stringify(payload, null, 2)}`;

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
      if (!rawText) {
        throw new Error('Gemini returned an empty triage response.');
      }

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
      if (!isTransient || attempt === 2) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }

  throw lastError;
}

function mapGeminiError(err: unknown): { status: number; message: string } {
  const statusCode = (err as { statusCode?: number; status?: number })?.statusCode ??
    (err as { status?: number })?.status;
  const rawMessage = err instanceof Error ? err.message : String(err);

  if (statusCode === 503 && rawMessage.includes('GEMINI_API_KEY')) {
    return { status: 503, message: rawMessage };
  }
  if (rawMessage.includes('API_KEY_INVALID') || rawMessage.includes('PERMISSION_DENIED') || statusCode === 403) {
    return {
      status: 403,
      message: 'Gemini API authentication failed. Verify GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (rawMessage.includes('RESOURCE_EXHAUSTED') || statusCode === 429) {
    return {
      status: 429,
      message: 'Gemini API rate limit reached. Please retry in a few moments.',
    };
  }
  return {
    status: 502,
    message: `AI Triage request failed: ${rawMessage}`,
  };
}

async function createApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, model: MODEL_NAME });
  });

  app.post('/api/triage', async (req: Request, res: Response) => {
    const { exceptionDiff } = req.body ?? {};
    if (!exceptionDiff || typeof exceptionDiff !== 'object' || !exceptionDiff.orderId) {
      res.status(400).json({ error: 'Invalid exceptionDiff payload. orderId is required.' });
      return;
    }

    try {
      const triage = await runSingleTriageWithRetry(exceptionDiff);
      res.json({ triage });
    } catch (err) {
      const mapped = mapGeminiError(err);
      res.status(mapped.status).json({ error: mapped.message });
    }
  });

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
      setTimeout(() => {
        lastInsertedStyle = undefined;
      }, 0);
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
    document
      .querySelectorAll(\`link[rel="stylesheet"][data-vite-dev-id="\${CSS.escape(id)}"]\`)
      .forEach((el) => el.remove());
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
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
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

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    // Prevent Vite 8's client script from opening a dead WebSocket to port 24678
    // when HMR is disabled behind reverse proxies, while keeping CSS injection intact.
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
    console.log(`ReconOps server running on http://0.0.0.0:${PORT}`);
  });
}

createApp();

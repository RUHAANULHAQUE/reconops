import type {
  AuditLogEntry,
  AuthUserProfile,
  BankStatementRecord,
  ChargebackCaseItem,
  ColumnMappingProfile,
  ErpConfig,
  GatewayProvider,
  GatewaySettlementRecord,
  IngestionJobItem,
  MdrRuleTier,
  MerchantOrderRecord,
  PolicySettings,
  ReconResult,
  WriteoffApprovalItem,
} from '../types/recon.ts';

export type TerminalTone = 'normal' | 'bright' | 'muted' | 'warn' | 'error' | 'prompt';

export interface TerminalLine {
  id: string;
  text: string;
  tone: TerminalTone;
}

export interface MappingWizardState {
  kind: 'mapping';
  name: string;
  gatewayType: GatewayProvider;
  sourceKind: 'merchant' | 'gateway' | 'bank';
  fields: string[];
  stepIndex: number;
  collected: Record<string, string>;
}

export interface StagedPoolCounts {
  merchantOrders: number;
  gatewaySettlements: number;
  bankStatements: number;
  unsettledOrders: number;
  pendingBankSettlements: number;
}

export interface TerminalSessionState {
  user: AuthUserProfile | null;
  batchId: number | null;
  batchCode: string;
  batchLabel: string;
  cutoffIso: string;
  rulesStale: boolean;
  policy: PolicySettings;
  erpConfig: ErpConfig;
  rules: MdrRuleTier[];
  mappings: ColumnMappingProfile[];
  merchantRows: MerchantOrderRecord[];
  gatewayRows: GatewaySettlementRecord[];
  bankRows: BankStatementRecord[];
  stagedCounts: StagedPoolCounts;
  recon: ReconResult | null;
  approvals: WriteoffApprovalItem[];
  chargebacks: ChargebackCaseItem[];
  jobs: IngestionJobItem[];
  localAudit: AuditLogEntry[];
}

export interface IngestRequest {
  sourceKind: 'merchant' | 'gateway' | 'bank';
  gateway: GatewayProvider;
  mappingName?: string;
  autoRecon?: boolean;
  resetDuplicates?: boolean;
  resetPool?: boolean;
}

export interface TerminalActions {
  print: (lines: string | string[], tone?: TerminalTone) => void;
  printTyped: (items: Array<{ text: string; tone?: TerminalTone }>) => void;
  clear: () => void;
  setState: (updater: (prev: TerminalSessionState) => TerminalSessionState) => void;
  getState: () => TerminalSessionState;
  getHistory: () => string[];
  triggerLogin: () => Promise<AuthUserProfile | null>;
  triggerLogout: () => Promise<void>;
  triggerFilePicker: (req: IngestRequest) => void;
  downloadFile: (filename: string, content: string, mimeType?: string) => void;
  startWatchSla: () => void;
  startMappingWizard: (wizard: MappingWizardState) => void;
}

import type {
  AuditLogEntry,
  AuthUserProfile,
  BankStatementRecord,
  ColumnMappingProfile,
  GatewayProvider,
  GatewaySettlementRecord,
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

export interface TerminalSessionState {
  user: AuthUserProfile | null;
  batchId: number | null;
  batchCode: string;
  batchLabel: string;
  cutoffIso: string;
  policy: PolicySettings;
  rules: MdrRuleTier[];
  mappings: ColumnMappingProfile[];
  merchantRows: MerchantOrderRecord[];
  gatewayRows: GatewaySettlementRecord[];
  bankRows: BankStatementRecord[];
  recon: ReconResult | null;
  approvals: WriteoffApprovalItem[];
  localAudit: AuditLogEntry[];
}

export interface IngestRequest {
  sourceKind: 'merchant' | 'gateway' | 'bank';
  gateway: GatewayProvider;
  mappingName?: string;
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

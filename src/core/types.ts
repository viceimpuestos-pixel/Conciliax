/**
 * Modelo de dominio de Conciliax.
 * Este archivo no depende de React ni del DOM: puede ejecutarse en Node.
 */

export type SourceKind = 'bank' | 'ledger';

/** Movimiento del extracto bancario ya normalizado. */
export interface BankTx {
  id: string;
  rowIndex: number;
  date: Date | null;
  valueDate: Date | null;
  description: string;
  reference: string;
  document: string;
  transactionNumber: string;
  /** Salida de dinero (pagos, retiros). Siempre positivo. */
  debit: number;
  /** Entrada de dinero (consignaciones, transferencias recibidas). Siempre positivo. */
  credit: number;
  /** Firmado: credit - debit. Positivo = ingreso al banco. */
  amount: number;
  balance: number | null;
  /** Tercero/NIT si el extracto lo trae (opcional). */
  thirdPartyId: string;
  thirdPartyName: string;
  raw: Record<string, unknown>;
}

/** Movimiento del auxiliar contable por tercero ya normalizado. */
export interface LedgerTx {
  id: string;
  rowIndex: number;
  date: Date | null;
  accountCode: string;
  accountName: string;
  /** NIT normalizado (solo dígitos, sin dígito de verificación). */
  thirdPartyId: string;
  thirdPartyIdRaw: string;
  thirdPartyName: string;
  documentType: string;
  documentNumber: string;
  /**
   * Número de factura (si el auxiliar lo trae en una columna separada del
   * comprobante contable interno, ej. software que registra "Documento" como
   * consecutivo interno y "Numero Factura" como el folio del proveedor/DIAN).
   * Se usa como llave preferida para conciliar contra la DIAN.
   */
  invoiceNumber: string;
  description: string;
  debit: number;
  credit: number;
  /**
   * Firmado según la convención configurada. Con la convención por defecto
   * ("la cuenta auxiliar es la cuenta de bancos"), débito = ingreso.
   */
  amount: number;
  balance: number | null;
  raw: Record<string, unknown>;
}

export type AnyTx = BankTx | LedgerTx;

/** Estados posibles de un movimiento / cruce. */
export type MatchStatus =
  | 'CONCILIADO'
  | 'PROBABLE'
  | 'REVISION'
  | 'NO_CONCILIADO'
  | 'DUPLICADO'
  | 'DIF_VALOR'
  | 'DIF_FECHA'
  | 'IGNORADO';

export const STATUS_LABEL: Record<MatchStatus, string> = {
  CONCILIADO: 'Conciliado',
  PROBABLE: 'Coincidencia probable',
  REVISION: 'Pendiente de revisión',
  NO_CONCILIADO: 'No conciliado',
  DUPLICADO: 'Duplicado',
  DIF_VALOR: 'Diferencia de valor',
  DIF_FECHA: 'Diferencia de fecha',
  IGNORADO: 'Ignorado',
};

/** Un criterio que aportó (o restó) puntos al score. */
export interface MatchReason {
  code: string;
  label: string;
  points: number;
}

/** Cruce entre un movimiento bancario y uno contable. */
export interface Match {
  id: string;
  bankId: string;
  ledgerId: string;
  score: number;
  status: MatchStatus;
  reasons: MatchReason[];
  /** bank.amount - ledger.amount */
  amountDiff: number;
  daysDiff: number | null;
  origin: 'auto' | 'manual';
  /** Explicación legible: "Valor exacto + mismo tercero + 2 días de diferencia". */
  explanation: string;
  /**
   * Cruces agrupados (varios movimientos bancarios contra un registro contable,
   * o al revés): todas las filas del grupo comparten este id. La diferencia de
   * valor del grupo se reporta sólo en la primera fila (las demás llevan 0).
   */
  groupId?: string;
}

/** Resultado completo de una corrida del motor. */
export interface ReconciliationResult {
  matches: Match[];
  /** id bancario -> match */
  byBank: Map<string, Match>;
  /** id contable -> match */
  byLedger: Map<string, Match>;
  bankStatus: Map<string, MatchStatus>;
  ledgerStatus: Map<string, MatchStatus>;
  unmatchedBank: string[];
  unmatchedLedger: string[];
  duplicateBank: Set<string>;
  duplicateLedger: Set<string>;
  ignoredBank: Set<string>;
  ignoredLedger: Set<string>;
  runAt: Date;
  elapsedMs: number;
}

/** Decisiones manuales del usuario que sobreviven a una re-ejecución. */
export interface ManualOverrides {
  /** Pares forzados: `${bankId}|${ledgerId}` */
  accepted: string[];
  /** Pares prohibidos: `${bankId}|${ledgerId}` */
  rejected: string[];
  /** Vínculos creados a mano (fuerzan el cruce aunque el score sea bajo). */
  manualLinks: { bankId: string; ledgerId: string }[];
  ignoredBank: string[];
  ignoredLedger: string[];
  reviewed: string[];
  notes: Record<string, string>;
}

export const EMPTY_OVERRIDES: ManualOverrides = {
  accepted: [],
  rejected: [],
  manualLinks: [],
  ignoredBank: [],
  ignoredLedger: [],
  reviewed: [],
  notes: {},
};

/** Entrada de la bitácora de auditoría. */
export interface AuditEntry {
  id: string;
  at: Date;
  action: string;
  detail: string;
  targets: string[];
}

/** Hoja cruda leída de un archivo. */
export interface RawSheet {
  fileName: string;
  sheetName: string;
  sheetNames: string[];
  /** Fila de encabezados detectada (índice dentro de `rows`). */
  headerRowIndex: number;
  headers: string[];
  /** Filas de datos (posteriores al encabezado). */
  rows: unknown[][];
  totalRows: number;
}

/** Campos canónicos del extracto bancario. */
export type BankField =
  | 'date'
  | 'valueDate'
  | 'description'
  | 'reference'
  | 'document'
  | 'transactionNumber'
  | 'debit'
  | 'credit'
  | 'amount'
  | 'balance'
  | 'thirdPartyId'
  | 'thirdPartyName';

/** Campos canónicos del auxiliar contable. */
export type LedgerField =
  | 'date'
  | 'accountCode'
  | 'accountName'
  | 'thirdPartyId'
  | 'thirdPartyName'
  | 'documentType'
  | 'documentNumber'
  | 'description'
  | 'debit'
  | 'credit'
  | 'amount'
  | 'balance';

/** Mapeo campo canónico -> índice de columna en la hoja (-1 = sin asignar). */
export type ColumnMapping = Record<string, number>;

export interface FieldSpec {
  key: string;
  label: string;
  /** Sinónimos normalizados para la detección automática. */
  synonyms: string[];
  required?: boolean;
  type: 'date' | 'text' | 'money' | 'id';
  help?: string;
}

export interface ValidationIssue {
  level: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  count?: number;
  rows?: number[];
}

/** Dataset normalizado listo para conciliar. */
export interface Dataset<T> {
  kind: SourceKind;
  fileName: string;
  sheetName: string;
  rows: T[];
  mapping: ColumnMapping;
  headers: string[];
  issues: ValidationIssue[];
  stats: DatasetStats;
  /** Sólo auxiliar: cuentas que trae el archivo (vacío o una sola = auxiliar de una cuenta). */
  accounts?: LedgerAccount[];
  /** Sólo auxiliar: cuenta a la que se filtró el dataset (null = todas). */
  account?: string | null;
}

export interface DatasetStats {
  total: number;
  valid: number;
  discarded: number;
  minDate: Date | null;
  maxDate: Date | null;
  totalDebit: number;
  totalCredit: number;
  net: number;
  duplicates: number;
  distinctThirdParties: number;
  /**
   * Saldo inicial del período, si el archivo lo trae (fila "SALDO INICIAL" /
   * "SALDO ANTERIOR"). Para el extracto también se deduce de la primera fila
   * con saldo. null = el archivo no lo informa.
   */
  openingBalance: number | null;
}

/** Cuenta contable presente en el auxiliar (un auxiliar puede traer varios bancos). */
export interface LedgerAccount {
  code: string;
  /** Nombre de la cuenta tomado del encabezado del auxiliar ("BANCO DE OCCIDENTE CG CTA# 830080420"). */
  name: string;
  movements: number;
  openingBalance: number | null;
}

/* ==================================================================== */
/* Módulo DIAN vs. Auxiliar (facturación electrónica)                    */
/* ==================================================================== */

/** Estado del documento electrónico ante la DIAN. */
export type DianDocStatus = 'VALIDADO' | 'RECHAZADO' | 'ANULADO' | 'OTRO';

export const DIAN_DOC_STATUS_LABEL: Record<DianDocStatus, string> = {
  VALIDADO: 'Validado',
  RECHAZADO: 'Rechazado',
  ANULADO: 'Anulado',
  OTRO: 'Sin estado',
};

/** Documento electrónico reportado por la DIAN, ya normalizado. */
export interface DianTx {
  id: string;
  rowIndex: number;
  nit: string;
  nitRaw: string;
  thirdPartyName: string;
  documentType: string;
  prefix: string;
  number: string;
  /** prefijo + número normalizados; llave principal de cruce con el auxiliar. */
  documentKey: string;
  cufe: string;
  issueDate: Date | null;
  validationDate: Date | null;
  /** Valor total del documento (siempre positivo). */
  amount: number;
  tax: number;
  status: DianDocStatus;
  statusRaw: string;
  raw: Record<string, unknown>;
}

/** Campos canónicos del reporte DIAN. */
export type DianField =
  | 'nit'
  | 'thirdPartyName'
  | 'documentType'
  | 'prefix'
  | 'number'
  | 'cufe'
  | 'issueDate'
  | 'validationDate'
  | 'amount'
  | 'tax'
  | 'status';

export interface DianDatasetStats {
  total: number;
  valid: number;
  discarded: number;
  minDate: Date | null;
  maxDate: Date | null;
  totalAmount: number;
  validados: number;
  rechazados: number;
  anulados: number;
  distinctThirdParties: number;
  duplicates: number;
}

export interface DianDataset {
  kind: 'dian';
  fileName: string;
  sheetName: string;
  rows: DianTx[];
  mapping: ColumnMapping;
  headers: string[];
  issues: ValidationIssue[];
  stats: DianDatasetStats;
}

export type DianMatchStatus =
  | 'CONCILIADO'
  | 'PROBABLE'
  | 'REVISION'
  | 'DIF_VALOR'
  | 'DIF_FECHA'
  | 'NO_CONCILIADO'
  | 'NO_VALIDO'
  | 'ANULADO_NC'
  | 'FUERA_DE_ALCANCE'
  | 'IGNORADO'
  /** Pendiente que el usuario marcó como revisado (ver `dianReviewed.ts`); el motor nunca lo asigna. */
  | 'REVISADO';

export const DIAN_STATUS_LABEL: Record<DianMatchStatus, string> = {
  CONCILIADO: 'Conciliado',
  PROBABLE: 'Coincidencia probable',
  REVISION: 'Pendiente de revisión',
  DIF_VALOR: 'Diferencia de valor',
  DIF_FECHA: 'Diferencia de fecha',
  NO_CONCILIADO: 'No conciliado',
  NO_VALIDO: 'No válido ante la DIAN',
  ANULADO_NC: 'Anulada con nota crédito',
  FUERA_DE_ALCANCE: 'Fuera de alcance (tercero sin documentos DIAN)',
  IGNORADO: 'Ignorado',
  REVISADO: 'Revisado',
};

export interface DianMatchReason {
  code: string;
  label: string;
  points: number;
}

/** Cruce entre un documento DIAN y un registro del auxiliar. */
export interface DianMatch {
  id: string;
  dianId: string;
  ledgerId: string;
  score: number;
  status: DianMatchStatus;
  reasons: DianMatchReason[];
  /**
   * Diferencia que queda después de descontar las retenciones del total DIAN
   * (dian.amount − retenciones − |ledger.amount|). Sin retenciones, es la
   * diferencia directa.
   */
  amountDiff: number;
  daysDiff: number | null;
  origin: 'auto' | 'manual';
  explanation: string;
  /**
   * Retenciones que explican la diferencia entre el total de la factura
   * (base + IVA) y la cuenta por pagar / por cobrar contabilizada.
   */
  withholdings?: DianWithholding[];
  /** dian.amount − |ledger.amount| antes de descontar retenciones. */
  grossDiff?: number;
  /** IVA contabilizado en el comprobante (cuentas 2408), si el auxiliar lo trae. */
  ledgerIva?: number | null;
  /**
   * Todas las líneas contables que forman el valor comparado. Una factura con
   * varios conceptos (intermediación, almacenaje, transporte…) se registra en
   * varias líneas con el mismo número de factura: se cruzan juntas y se suman.
   * Incluye `ledgerId`. Ausente o de un elemento = cruce de una sola línea.
   */
  ledgerIds?: string[];
  /** Suma (en valor absoluto) de las líneas de `ledgerIds`. */
  ledgerAmount?: number;
  /**
   * Contra qué valor de la factura se comparó: el total (base + IVA) o la base
   * sin IVA (cuando el auxiliar sólo trae las cuentas de ingreso o gasto).
   */
  comparedTo?: 'TOTAL' | 'BASE';
}

export interface DianWithholding {
  kind: 'RETEFUENTE' | 'RETEIVA' | 'RETEICA';
  /** "Retención en la fuente 4 %" */
  label: string;
  amount: number;
  /** Cuenta contable de donde salió (si viene del comprobante). */
  account?: string;
  /** true = deducida por tarifa (el auxiliar no trae la línea de la retención). */
  inferred: boolean;
}

export interface DianReconciliationResult {
  matches: DianMatch[];
  byDian: Map<string, DianMatch>;
  byLedger: Map<string, DianMatch>;
  dianStatus: Map<string, DianMatchStatus>;
  ledgerStatus: Map<string, DianMatchStatus>;
  /**
   * Líneas contables sin cruce que llevan el número de un documento DIAN del
   * mismo tercero (p. ej. la autorretención del comprobante FV-25677-BQF →
   * factura 25677). ledgerId → dianId.
   */
  ledgerDocLink?: Map<string, string>;
  /** Líneas sin cruce propio cubiertas por otra línea del mismo comprobante. ledgerId → dianId. */
  ledgerCoverage?: Map<string, string>;
  /**
   * Nota crédito de la DIAN y la factura del mismo tercero y valor que anula
   * (en los dos sentidos: ncId → facturaId y facturaId → ncId).
   */
  creditNoteOf?: Map<string, string>;
  unmatchedDian: string[];
  unmatchedLedger: string[];
  ignoredDian: Set<string>;
  ignoredLedger: Set<string>;
  runAt: Date;
  elapsedMs: number;
}

/** Decisiones manuales del usuario para el módulo DIAN. */
export interface DianManualOverrides {
  accepted: string[];
  rejected: string[];
  manualLinks: { dianId: string; ledgerId: string }[];
  ignoredDian: string[];
  ignoredLedger: string[];
}

export const EMPTY_DIAN_OVERRIDES: DianManualOverrides = {
  accepted: [],
  rejected: [],
  manualLinks: [],
  ignoredDian: [],
  ignoredLedger: [],
};

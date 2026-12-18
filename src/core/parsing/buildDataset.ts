/**
 * Convierte una hoja cruda + un mapeo de columnas en un dataset normalizado
 * listo para conciliar, junto con validaciones y estadísticas.
 */

import { openingAndClosing } from '../analytics/balanceOrder';
import type {
  LedgerAccount,
  BankTx,
  ColumnMapping,
  Dataset,
  DatasetStats,
  DianDataset,
  DianDatasetStats,
  DianDocStatus,
  DianTx,
  LedgerTx,
  RawSheet,
  ValidationIssue,
} from '../types';
import { moneySuffix, parseMoney, round2, type DecimalHint } from '../normalize/money';
import { parseDate, type DateOrder } from '../normalize/dates';
import { normalizeRef, normalizeText } from '../normalize/text';
import { normalizeNit } from '../normalize/nit';

export interface BuildOptions {
  dateOrder?: DateOrder;
  decimalHint?: DecimalHint;
  /**
   * Convención de signo del auxiliar:
   * - 'debito-ingreso' (por defecto): el auxiliar es la cuenta de bancos,
   *   por lo tanto un débito contable equivale a una entrada de dinero.
   * - 'credito-ingreso': el auxiliar es una cuenta espejo (proveedores/clientes).
   */
  ledgerSign?: 'debito-ingreso' | 'credito-ingreso';
  /** Descartar filas que parezcan totales/subtotales. */
  dropTotals?: boolean;
}

const DEFAULTS: Required<BuildOptions> = {
  dateOrder: 'auto',
  decimalHint: 'auto',
  ledgerSign: 'debito-ingreso',
  dropTotals: true,
};

function cell(row: unknown[], mapping: ColumnMapping, key: string): unknown {
  const idx = mapping[key];
  if (idx === undefined || idx < 0) return null;
  return row[idx] ?? null;
}

function str(row: unknown[], mapping: ColumnMapping, key: string): string {
  const v = cell(row, mapping, key);
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).replace(/\s+/g, ' ').trim();
}

/**
 * Rótulos que siempre son filas de resumen (nunca un movimiento), tengan o no fecha.
 * SALDO INICIAL / ANTERIOR se manejan aparte (ver isOpeningRow).
 */
const SUMMARY_ROW = /^(SALDO FINAL|SALDO ACTUAL|NUEVO SALDO|GRAN TOTAL|TOTALES|SUMAS)\b/;
/**
 * Rótulos que suelen ser totales pero que también aparecen al inicio de
 * descripciones reales ("TOTAL PAGO PSE", "SUMA ASEGURADA", ...). Sólo se
 * descartan cuando la fila no tiene fecha de movimiento.
 */
const TOTAL_ROW = /^(TOTAL|SUBTOTAL|SUMA)\b/;

const OPENING_ROW = /^SALDO (INICIAL|ANTERIOR)\b/;

/** ¿La fila es la de saldo inicial / anterior del período? */
function isOpeningRow(row: unknown[]): boolean {
  return row.some((c) => typeof c === 'string' && OPENING_ROW.test(normalizeText(c)));
}

/**
 * Saldo inicial leído de la fila "SALDO INICIAL": se prefiere la columna de
 * saldo; si no está mapeada, el neto débito/crédito de la fila.
 */
function openingFromRow(
  row: unknown[],
  mapping: ColumnMapping,
  hint: DecimalHint,
  net: (debit: number, credit: number) => number,
): number | null {
  const bal = cell(row, mapping, 'balance');
  if (bal !== null && String(bal).trim() !== '') {
    const v = parseMoney(bal, hint);
    if (Number.isFinite(v)) return round2(v);
  }
  const debit = Math.abs(parseMoney(cell(row, mapping, 'debit'), hint));
  const credit = Math.abs(parseMoney(cell(row, mapping, 'credit'), hint));
  if (debit || credit) return round2(net(debit, credit));
  return null;
}

/**
 * ¿La fila es un total/subtotal o una fila vacía?
 * `hasDate` indica si la fila trae una fecha de movimiento válida: una fila
 * fechada cuya descripción empieza por TOTAL / SUMA / SUBTOTAL es un movimiento
 * real y no se descarta.
 */
function looksLikeTotal(row: unknown[], hasDate: boolean): boolean {
  const nonEmpty = row.filter((c) => c !== null && c !== undefined && String(c).trim() !== '');
  if (!nonEmpty.length) return true;
  for (const c of nonEmpty) {
    if (typeof c !== 'string') continue;
    const t = normalizeText(c);
    if (SUMMARY_ROW.test(t)) return true;
    if (!hasDate && TOTAL_ROW.test(t)) return true;
  }
  return false;
}

/**
 * Valor de saldo de una fila. En el auxiliar contable el sufijo DB/CR indica la
 * naturaleza del saldo (no un sobregiro): se traduce a la convención de signo
 * del auxiliar. En el extracto "DB" significa saldo deudor (sobregiro) => negativo,
 * que es lo que ya devuelve parseMoney.
 */
function ledgerBalance(raw: unknown, hint: DecimalHint, debitIsInflow: boolean): number {
  const v = parseMoney(raw, hint);
  const suffix = moneySuffix(raw);
  if (!suffix) return v;
  const abs = Math.abs(v);
  const debitNature = suffix === 'DB';
  return debitNature === debitIsInflow ? abs : -abs;
}

/**
 * Resuelve débito/crédito a partir de las columnas mapeadas.
 * Soporta: dos columnas (débito/crédito), una sola columna con signo, o ambas.
 */
function resolveAmounts(
  row: unknown[],
  mapping: ColumnMapping,
  hint: DecimalHint,
  /** true si un valor positivo en la columna única significa entrada de dinero */
  positiveIsInflow: boolean,
): { debit: number; credit: number } {
  const hasDebit = mapping.debit >= 0;
  const hasCredit = mapping.credit >= 0;
  const hasAmount = mapping.amount >= 0;

  let debit = hasDebit ? Math.abs(parseMoney(cell(row, mapping, 'debit'), hint)) : 0;
  let credit = hasCredit ? Math.abs(parseMoney(cell(row, mapping, 'credit'), hint)) : 0;

  if (hasAmount && debit === 0 && credit === 0) {
    const raw = cell(row, mapping, 'amount');
    const v = parseMoney(raw, hint);
    const suffix = moneySuffix(raw);
    if (v !== 0 && suffix) {
      // "1.234 DB" / "1.234 CR": el sufijo dice explícitamente la columna.
      if (suffix === 'DB') debit = Math.abs(v);
      else credit = Math.abs(v);
    } else if (v !== 0) {
      const inflow = positiveIsInflow ? v > 0 : v < 0;
      if (inflow) credit = Math.abs(v);
      else debit = Math.abs(v);
    }
  }

  return { debit: round2(debit), credit: round2(credit) };
}

function computeStats(
  rows: { date: Date | null; debit: number; credit: number; amount: number; thirdPartyId?: string; thirdPartyName?: string }[],
  total: number,
  duplicates: number,
  openingBalance: number | null = null,
): DatasetStats {
  let minDate: Date | null = null;
  let maxDate: Date | null = null;
  let totalDebit = 0;
  let totalCredit = 0;
  const parties = new Set<string>();

  for (const r of rows) {
    if (r.date) {
      if (!minDate || r.date < minDate) minDate = r.date;
      if (!maxDate || r.date > maxDate) maxDate = r.date;
    }
    totalDebit += r.debit;
    totalCredit += r.credit;
    const key = r.thirdPartyId || r.thirdPartyName;
    if (key) parties.add(key);
  }

  return {
    total,
    valid: rows.length,
    discarded: total - rows.length,
    minDate,
    maxDate,
    totalDebit: round2(totalDebit),
    totalCredit: round2(totalCredit),
    // Neto según la convención de signo de cada movimiento (amount): en el
    // extracto, crédito − débito; en el auxiliar de bancos, débito − crédito.
    net: round2(rows.reduce((acc, r) => acc + r.amount, 0)),
    duplicates,
    distinctThirdParties: parties.size,
    openingBalance,
  };
}

/**
 * Marca duplicados: misma fecha + mismo valor + misma descripción/documento.
 *
 * Sólo se marca el caso clásico de duplicado accidental (EXACTAMENTE 2
 * coincidencias). Tres o más movimientos idénticos el mismo día casi siempre
 * son pagos recurrentes de valor fijo sin referencia propia (tasas, aranceles,
 * PSE a entidades de gobierno) — no un error de doble registro del banco.
 * Marcarlos a todos como "duplicado" es un falso positivo casi seguro.
 */
function markDuplicates(keys: string[]): Set<number> {
  const groups = new Map<string, number[]>();
  keys.forEach((k, i) => {
    if (!k) return;
    const list = groups.get(k);
    if (list) list.push(i);
    else groups.set(k, [i]);
  });
  const dupes = new Set<number>();
  for (const list of groups.values()) {
    if (list.length === 2) list.forEach((i) => dupes.add(i));
  }
  return dupes;
}

/* ------------------------------------------------------------------ */
/* Extracto bancario                                                   */
/* ------------------------------------------------------------------ */

export function buildBankDataset(
  sheet: RawSheet,
  mapping: ColumnMapping,
  options: BuildOptions = {},
): Dataset<BankTx> {
  const opts = { ...DEFAULTS, ...options };
  const issues: ValidationIssue[] = [];
  const rows: BankTx[] = [];
  const noDate: number[] = [];
  const noAmount: number[] = [];
  let discardedTotals = 0;
  let openingBalance: number | null = null;

  sheet.rows.forEach((row, i) => {
    // La fila SALDO INICIAL / ANTERIOR es el saldo de apertura, nunca un movimiento.
    if (isOpeningRow(row)) {
      if (openingBalance === null) {
        openingBalance = openingFromRow(row, mapping, opts.decimalHint, (d, c) => c - d);
      }
      discardedTotals++;
      return;
    }

    const date = parseDate(cell(row, mapping, 'date'), opts.dateOrder);
    if (opts.dropTotals && looksLikeTotal(row, date !== null)) {
      discardedTotals++;
      return;
    }
    const { debit, credit } = resolveAmounts(row, mapping, opts.decimalHint, true);

    if (!date) noDate.push(i + sheet.headerRowIndex + 2);
    if (debit === 0 && credit === 0) {
      noAmount.push(i + sheet.headerRowIndex + 2);
      return; // sin valor no hay nada que conciliar
    }

    const balanceRaw = cell(row, mapping, 'balance');
    rows.push({
      id: 'B' + String(rows.length + 1).padStart(5, '0'),
      rowIndex: i + sheet.headerRowIndex + 2,
      date,
      valueDate: parseDate(cell(row, mapping, 'valueDate'), opts.dateOrder),
      description: str(row, mapping, 'description'),
      reference: str(row, mapping, 'reference'),
      document: str(row, mapping, 'document'),
      transactionNumber: str(row, mapping, 'transactionNumber'),
      debit,
      credit,
      amount: round2(credit - debit),
      balance: balanceRaw === null ? null : parseMoney(balanceRaw, opts.decimalHint),
      thirdPartyId: normalizeNit(cell(row, mapping, 'thirdPartyId')),
      thirdPartyName: str(row, mapping, 'thirdPartyName'),
      raw: rawRecord(sheet, row),
    });
  });

  // La referencia / número de transacción entran en la llave: si el banco le
  // asignó a cada movimiento un consecutivo distinto, no es un doble registro
  // aunque coincidan fecha, valor y descripción (p. ej. IVA de comisiones).
  const dupIdx = markDuplicates(
    rows.map((r) =>
      [
        r.date?.getTime() ?? 'nd',
        r.amount,
        normalizeText(r.description).slice(0, 40),
        r.document,
        r.reference,
        r.transactionNumber,
      ].join('|'),
    ),
  );

  // Sin fila de saldo inicial pero con columna de saldo: saldo antes del primer movimiento.
  if (openingBalance === null) {
    // Se usa el orden cronológico real: el extracto puede venir con lo más
    // reciente arriba, y entonces la primera fila del archivo es la última.
    openingBalance = openingAndClosing(rows).opening;
  }

  if (noDate.length) {
    issues.push({
      level: 'warning',
      code: 'BANK_SIN_FECHA',
      message: 'Movimientos bancarios sin fecha reconocible. Se conciliarán sólo por valor y texto.',
      count: noDate.length,
      rows: noDate.slice(0, 20),
    });
  }
  if (noAmount.length) {
    issues.push({
      level: 'warning',
      code: 'BANK_SIN_VALOR',
      message: 'Filas descartadas por no tener débito ni crédito.',
      count: noAmount.length,
      rows: noAmount.slice(0, 20),
    });
  }
  if (discardedTotals) {
    issues.push({
      level: 'info',
      code: 'BANK_TOTALES',
      message: 'Filas de totales/subtotales omitidas automáticamente.',
      count: discardedTotals,
    });
  }
  if (dupIdx.size) {
    issues.push({
      level: 'warning',
      code: 'BANK_DUPLICADOS',
      message: 'Posibles movimientos bancarios duplicados (misma fecha, valor y descripción).',
      count: dupIdx.size,
      rows: [...dupIdx].slice(0, 20).map((i) => rows[i].rowIndex),
    });
  }
  if (!rows.length) {
    issues.push({
      level: 'error',
      code: 'BANK_VACIO',
      message: 'No se obtuvo ningún movimiento bancario válido. Revise el mapeo de columnas.',
    });
  }

  return {
    kind: 'bank',
    fileName: sheet.fileName,
    sheetName: sheet.sheetName,
    rows,
    mapping,
    headers: sheet.headers,
    issues,
    stats: computeStats(rows, sheet.rows.length, dupIdx.size, openingBalance),
  };
}

/* ------------------------------------------------------------------ */
/* Auxiliar contable                                                   */
/* ------------------------------------------------------------------ */

export function buildLedgerDataset(
  sheet: RawSheet,
  mapping: ColumnMapping,
  options: BuildOptions = {},
): Dataset<LedgerTx> {
  const opts = { ...DEFAULTS, ...options };
  const issues: ValidationIssue[] = [];
  const rows: LedgerTx[] = [];
  const noDate: number[] = [];
  const noAmount: number[] = [];
  const noThird: number[] = [];
  let discardedTotals = 0;

  const debitIsInflow = opts.ledgerSign === 'debito-ingreso';
  let openingBalance: number | null = null;
  const openingByAccount = new Map<string, number>();
  const accountNames = new Map<string, string>();
  let currentHeaderAccount = '';

  sheet.rows.forEach((row, i) => {
    // Encabezado de cuenta en auxiliares multi-cuenta: "11100506 | BANCO DE OCCIDENTE CG CTA# 830080420".
    const header = accountHeader(row);
    if (header) {
      accountNames.set(header.code, header.name);
      currentHeaderAccount = header.code;
    }
    if (isOpeningRow(row)) {
      const ob = openingFromRow(row, mapping, opts.decimalHint, (d, c) => (debitIsInflow ? d - c : c - d));
      if (openingBalance === null) openingBalance = ob;
      const code = accountKey(str(row, mapping, 'accountCode')) || currentHeaderAccount;
      if (code && ob !== null && !openingByAccount.has(code)) openingByAccount.set(code, ob);
      // Es saldo, no movimiento.
      discardedTotals++;
      return;
    }

    const date = parseDate(cell(row, mapping, 'date'), opts.dateOrder);
    if (opts.dropTotals && looksLikeTotal(row, date !== null)) {
      discardedTotals++;
      return;
    }
    // En el auxiliar, la columna única con signo positivo se interpreta como débito.
    const { debit, credit } = resolveAmounts(row, mapping, opts.decimalHint, debitIsInflow);

    if (!date) noDate.push(i + sheet.headerRowIndex + 2);
    if (debit === 0 && credit === 0) {
      noAmount.push(i + sheet.headerRowIndex + 2);
      return;
    }

    const nitRaw = str(row, mapping, 'thirdPartyId');
    const nit = normalizeNit(nitRaw);
    if (!nit) noThird.push(i + sheet.headerRowIndex + 2);

    const balanceRaw = cell(row, mapping, 'balance');
    rows.push({
      id: 'C' + String(rows.length + 1).padStart(5, '0'),
      rowIndex: i + sheet.headerRowIndex + 2,
      date,
      accountCode: str(row, mapping, 'accountCode'),
      accountName: str(row, mapping, 'accountName'),
      thirdPartyId: nit,
      thirdPartyIdRaw: nitRaw,
      thirdPartyName: str(row, mapping, 'thirdPartyName'),
      documentType: str(row, mapping, 'documentType'),
      documentNumber: str(row, mapping, 'documentNumber'),
      invoiceNumber: str(row, mapping, 'invoiceNumber'),
      description: str(row, mapping, 'description'),
      debit,
      credit,
      amount: round2(debitIsInflow ? debit - credit : credit - debit),
      balance: balanceRaw === null ? null : ledgerBalance(balanceRaw, opts.decimalHint, debitIsInflow),
      raw: rawRecord(sheet, row),
    });
  });

  const dupIdx = markDuplicates(
    rows.map((r) =>
      [
        r.date?.getTime() ?? 'nd',
        r.amount,
        r.thirdPartyId,
        r.documentNumber || normalizeText(r.description).slice(0, 40),
      ].join('|'),
    ),
  );

  if (noDate.length) {
    issues.push({
      level: 'warning',
      code: 'AUX_SIN_FECHA',
      message: 'Movimientos contables sin fecha reconocible.',
      count: noDate.length,
      rows: noDate.slice(0, 20),
    });
  }
  if (noAmount.length) {
    issues.push({
      level: 'warning',
      code: 'AUX_SIN_VALOR',
      message: 'Filas descartadas por no tener débito ni crédito.',
      count: noAmount.length,
      rows: noAmount.slice(0, 20),
    });
  }
  if (noThird.length) {
    issues.push({
      level: 'info',
      code: 'AUX_SIN_NIT',
      message: 'Movimientos contables sin NIT. Se conciliarán por valor, fecha y descripción.',
      count: noThird.length,
      rows: noThird.slice(0, 20),
    });
  }
  if (discardedTotals) {
    issues.push({
      level: 'info',
      code: 'AUX_TOTALES',
      message: 'Filas de totales/subtotales omitidas automáticamente.',
      count: discardedTotals,
    });
  }
  if (dupIdx.size) {
    issues.push({
      level: 'warning',
      code: 'AUX_DUPLICADOS',
      message: 'Posibles movimientos contables duplicados (misma fecha, valor, tercero y documento).',
      count: dupIdx.size,
      rows: [...dupIdx].slice(0, 20).map((i) => rows[i].rowIndex),
    });
  }
  if (!rows.length) {
    issues.push({
      level: 'error',
      code: 'AUX_VACIO',
      message: 'No se obtuvo ningún movimiento contable válido. Revise el mapeo de columnas.',
    });
  }

  return {
    kind: 'ledger',
    fileName: sheet.fileName,
    sheetName: sheet.sheetName,
    rows,
    mapping,
    headers: sheet.headers,
    issues,
    stats: computeStats(rows, sheet.rows.length, dupIdx.size, openingBalance),
    accounts: ledgerAccounts(rows, accountNames, openingByAccount),
    account: null,
  };
}

/** "11100506.0" / "11100506" -> "11100506". */
export function accountKey(v: unknown): string {
  const s = String(v ?? '').trim().replace(/\.0+$/, '');
  return /^\d{4,12}$/.test(s) ? s : '';
}

/** Fila de encabezado de cuenta: primera celda = código, segunda = nombre, sin valores. */
function accountHeader(row: unknown[]): { code: string; name: string } | null {
  const cells = row.map((c) => (c === null || c === undefined ? '' : String(c).trim()));
  const nonEmpty = cells.filter(Boolean);
  if (nonEmpty.length === 1) {
    // Una sola celda: "11100506  BANCO DE OCCIDENTE CG CTA# 830080420".
    const m = nonEmpty[0].match(/^(\d{6,12})\s+(.*[A-Za-z].*)$/);
    return m ? { code: m[1], name: m[2].trim() } : null;
  }
  if (nonEmpty.length !== 2) return null;
  const code = accountKey(nonEmpty[0]);
  if (!code || code.length < 6) return null;
  if (!/[A-Za-z]/.test(nonEmpty[1])) return null;
  return { code, name: nonEmpty[1] };
}

function ledgerAccounts(
  rows: LedgerTx[],
  names: Map<string, string>,
  openings: Map<string, number>,
): LedgerAccount[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const k = accountKey(r.accountCode);
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([code, movements]) => ({
      code,
      name: names.get(code) ?? '',
      movements,
      openingBalance: openings.get(code) ?? null,
    }));
}

/**
 * Restringe un auxiliar multi-cuenta a una sola cuenta: filas, estadísticas y
 * saldo inicial de esa cuenta. Con `code` null devuelve el auxiliar completo.
 */
export function filterLedgerByAccount(ds: Dataset<LedgerTx>, code: string | null): Dataset<LedgerTx> {
  if (!code) return { ...ds, account: null };
  const acc = ds.accounts?.find((a) => a.code === code);
  const rows = ds.rows.filter((r) => accountKey(r.accountCode) === code);
  const dupIdx = markDuplicates(
    rows.map((r) =>
      [r.date?.getTime() ?? 'nd', r.amount, r.thirdPartyId, r.documentNumber || normalizeText(r.description).slice(0, 40)].join('|'),
    ),
  );
  return {
    ...ds,
    rows,
    account: code,
    stats: computeStats(rows, rows.length, dupIdx.size, acc?.openingBalance ?? null),
  };
}

/**
 * Elige la cuenta del auxiliar que corresponde a un extracto: por número de
 * cuenta (dígitos del encabezado del auxiliar) y, si no, por nombre del banco.
 */
export function guessLedgerAccount(
  accounts: LedgerAccount[],
  hint: { accountNumber?: string; bankName?: string; text?: string },
): string | null {
  if (accounts.length <= 1) return accounts[0]?.code ?? null;
  const strip = (s: string) => s.replace(/\D/g, '').replace(/^0+/, '');
  const num = strip(hint.accountNumber ?? '');
  if (num.length >= 7) {
    const hit = accounts.find((a) => {
      const d = strip(a.name);
      return d.length >= 7 && (d.includes(num) || num.includes(d));
    });
    if (hit) return hit.code;
  }
  const hay = normalizeText((hint.bankName ?? '') + ' ' + (hint.text ?? ''));
  const keywords: [RegExp, RegExp][] = [
    [/OCCIDENTE/, /OCCIDENTE/],
    [/AGRARIO/, /AGRARIO/],
    [/SERFINANZA/, /SERFINANZA/],
    [/DAVIVIENDA/, /DAVIVIENDA/],
    [/BBVA/, /BBVA/],
    [/BANCO DE BOGOTA/, /BOGOTA/],
    [/POPULAR/, /POPULAR/],
    [/AV VILLAS/, /VILLAS/],
    [/ITAU/, /ITAU/],
    [/COLPATRIA|SCOTIABANK/, /COLPATRIA|SCOTIA/],
    [/CAJA SOCIAL/, /CAJA SOCIAL/],
  ];
  for (const [inText, inName] of keywords) {
    if (!inText.test(hay)) continue;
    const hits = accounts.filter((a) => inName.test(normalizeText(a.name)));
    if (hits.length === 1) return hits[0].code;
  }
  return null;
}

/** Guarda la fila original indexada por encabezado (para el detalle en pantalla). */
function rawRecord(sheet: RawSheet, row: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  sheet.headers.forEach((h, i) => {
    const v = row[i];
    if (v !== null && v !== undefined && String(v).trim() !== '') out[h] = v;
  });
  return out;
}

/** Índices de filas duplicadas de un dataset ya construido. */
export function findDuplicateIds<T extends { id: string; date: Date | null; amount: number; description: string }>(
  rows: T[],
): Set<string> {
  const keys = rows.map((r) => [r.date?.getTime() ?? 'nd', r.amount, normalizeText(r.description).slice(0, 40)].join('|'));
  const idx = markDuplicates(keys);
  return new Set([...idx].map((i) => rows[i].id));
}

/* ------------------------------------------------------------------ */
/* Reporte DIAN (documentos electrónicos)                              */
/* ------------------------------------------------------------------ */

const DIAN_VALID_WORDS = /^(VALID|ACEPTAD|APROBAD|EXITOS)/;
const DIAN_REJECTED_WORDS = /^RECHAZAD/;
const DIAN_VOID_WORDS = /^ANULAD/;

/**
 * Tipos de "documento" que en realidad son eventos técnicos del proceso de
 * facturación electrónica (acuses de recibo, aceptación, reclamos), no
 * documentos fiscales con valor propio. La mayoría de reportes DIAN los
 * incluyen junto con las facturas reales; si no se excluyen aquí, quedan
 * descartados igual por no traer valor, pero con un mensaje que sugiere
 * (equivocadamente) un problema de datos.
 */
const DIAN_NON_FISCAL_TYPES = /APPLICATION RESPONSE|ACUSE DE RECIB|RECIBO DE BIEN|ACEPTACION (EXPRESA|TACITA)|RECLAMO/;

function isNonFiscalEvent(documentType: string): boolean {
  return DIAN_NON_FISCAL_TYPES.test(normalizeText(documentType));
}

function classifyDianStatus(raw: string): DianDocStatus {
  const t = normalizeText(raw);
  if (!t) return 'OTRO';
  if (DIAN_REJECTED_WORDS.test(t)) return 'RECHAZADO';
  if (DIAN_VOID_WORDS.test(t)) return 'ANULADO';
  if (DIAN_VALID_WORDS.test(t)) return 'VALIDADO';
  return 'OTRO';
}

/** prefijo + número normalizados: llave de cruce documento <-> auxiliar. */
export function buildDocumentKey(prefix: string, number: string): string {
  const p = normalizeRef(prefix);
  const n = normalizeRef(number);
  if (!n) return '';
  return p ? p + n : n;
}

export function buildDianDataset(
  sheet: RawSheet,
  mapping: ColumnMapping,
  options: Pick<BuildOptions, 'dateOrder' | 'decimalHint' | 'dropTotals'> = {},
): DianDataset {
  const opts = { dateOrder: 'auto' as DateOrder, decimalHint: 'auto' as DecimalHint, dropTotals: true, ...options };
  const issues: ValidationIssue[] = [];
  const rows: DianTx[] = [];
  const noDate: number[] = [];
  const noAmount: number[] = [];
  const noNit: number[] = [];
  let discardedTotals = 0;
  let discardedNonFiscal = 0;
  let validados = 0;
  let rechazados = 0;
  let anulados = 0;

  // Reporte con NIT de emisor y de receptor: la propia empresa es el NIT que
  // aparece en (casi) todas las filas, de un lado o del otro. El tercero de
  // cada documento es el del otro lado.
  const hasOther = (mapping.nitOther ?? -1) >= 0;
  let ownNit = '';
  if (hasOther) {
    const freq = new Map<string, number>();
    let n = 0;
    for (const row of sheet.rows) {
      const a = normalizeNit(str(row, mapping, 'nit'));
      const b = normalizeNit(str(row, mapping, 'nitOther'));
      if (!a && !b) continue;
      n++;
      for (const k of new Set([a, b])) if (k) freq.set(k, (freq.get(k) ?? 0) + 1);
    }
    for (const [k, c] of freq) if (c >= n * 0.5 && c > (freq.get(ownNit) ?? 0)) ownNit = k;
  }

  sheet.rows.forEach((row, i) => {
    const date = parseDate(cell(row, mapping, 'issueDate'), opts.dateOrder);
    if (opts.dropTotals && (isOpeningRow(row) || looksLikeTotal(row, date !== null))) {
      discardedTotals++;
      return;
    }

    // Documento emitido por la propia empresa: el tercero es el receptor.
    const useOther = hasOther && ownNit !== '' && normalizeNit(str(row, mapping, 'nit')) === ownNit &&
      normalizeNit(str(row, mapping, 'nitOther')) !== ownNit;
    const nitKey = useOther ? 'nitOther' : 'nit';
    const nameKey = useOther && (mapping.thirdPartyNameOther ?? -1) >= 0 ? 'thirdPartyNameOther' : 'thirdPartyName';

    const documentTypeRaw = str(row, mapping, 'documentType');
    if (isNonFiscalEvent(documentTypeRaw)) {
      discardedNonFiscal++;
      return;
    }

    const amount = Math.abs(parseMoney(cell(row, mapping, 'amount'), opts.decimalHint));
    const nitRaw = str(row, mapping, nitKey);
    const nit = normalizeNit(nitRaw);

    if (!date) noDate.push(i + sheet.headerRowIndex + 2);
    if (amount === 0) {
      noAmount.push(i + sheet.headerRowIndex + 2);
      return;
    }
    if (!nit) noNit.push(i + sheet.headerRowIndex + 2);

    const statusRaw = str(row, mapping, 'status');
    const status = classifyDianStatus(statusRaw);
    if (status === 'VALIDADO') validados++;
    else if (status === 'RECHAZADO') rechazados++;
    else if (status === 'ANULADO') anulados++;

    const prefix = str(row, mapping, 'prefix');
    const number = str(row, mapping, 'number');

    rows.push({
      id: 'D' + String(rows.length + 1).padStart(5, '0'),
      rowIndex: i + sheet.headerRowIndex + 2,
      nit,
      nitRaw,
      thirdPartyName: str(row, mapping, nameKey),
      documentType: documentTypeRaw,
      prefix,
      number,
      documentKey: buildDocumentKey(prefix, number),
      cufe: str(row, mapping, 'cufe'),
      issueDate: date,
      validationDate: parseDate(cell(row, mapping, 'validationDate'), opts.dateOrder),
      amount: round2(amount),
      tax: round2(Math.abs(parseMoney(cell(row, mapping, 'tax'), opts.decimalHint))),
      status,
      statusRaw,
      raw: rawRecord(sheet, row),
    });
  });

  const dupIdx = markDuplicates(
    rows.map((r) => [r.nit, r.documentKey].filter(Boolean).join('|')),
  );

  if (noDate.length) {
    issues.push({
      level: 'warning',
      code: 'DIAN_SIN_FECHA',
      message: 'Documentos DIAN sin fecha de emisión reconocible.',
      count: noDate.length,
      rows: noDate.slice(0, 20),
    });
  }
  if (noAmount.length) {
    issues.push({
      level: 'warning',
      code: 'DIAN_SIN_VALOR',
      message: 'Filas descartadas por no tener valor total.',
      count: noAmount.length,
      rows: noAmount.slice(0, 20),
    });
  }
  if (noNit.length) {
    issues.push({
      level: 'warning',
      code: 'DIAN_SIN_NIT',
      message: 'Documentos DIAN sin NIT de la contraparte. Se conciliarán sólo por número de documento y valor.',
      count: noNit.length,
      rows: noNit.slice(0, 20),
    });
  }
  if (discardedTotals) {
    issues.push({
      level: 'info',
      code: 'DIAN_TOTALES',
      message: 'Filas de totales/subtotales omitidas automáticamente.',
      count: discardedTotals,
    });
  }
  if (discardedNonFiscal) {
    issues.push({
      level: 'info',
      code: 'DIAN_EVENTO_NO_FISCAL',
      message: 'Eventos del proceso de facturación electrónica omitidos (acuses de recibo, aceptación, etc.): no son documentos fiscales y no requieren soporte contable propio.',
      count: discardedNonFiscal,
    });
  }
  if (dupIdx.size) {
    issues.push({
      level: 'warning',
      code: 'DIAN_DUPLICADOS',
      message: 'Posibles documentos DIAN duplicados (mismo NIT y número de documento).',
      count: dupIdx.size,
      rows: [...dupIdx].slice(0, 20).map((i) => rows[i].rowIndex),
    });
  }
  if (!rows.length) {
    issues.push({
      level: 'error',
      code: 'DIAN_VACIO',
      message: 'No se obtuvo ningún documento DIAN válido. Revise el mapeo de columnas.',
    });
  }

  let minDate: Date | null = null;
  let maxDate: Date | null = null;
  let totalAmount = 0;
  const parties = new Set<string>();
  for (const r of rows) {
    if (r.issueDate) {
      if (!minDate || r.issueDate < minDate) minDate = r.issueDate;
      if (!maxDate || r.issueDate > maxDate) maxDate = r.issueDate;
    }
    totalAmount += r.amount;
    if (r.nit) parties.add(r.nit);
  }

  const stats: DianDatasetStats = {
    total: sheet.rows.length,
    valid: rows.length,
    discarded: sheet.rows.length - rows.length,
    minDate,
    maxDate,
    totalAmount: round2(totalAmount),
    validados,
    rechazados,
    anulados,
    distinctThirdParties: parties.size,
    duplicates: dupIdx.size,
  };

  return {
    kind: 'dian',
    fileName: sheet.fileName,
    sheetName: sheet.sheetName,
    rows,
    mapping,
    headers: sheet.headers,
    issues,
    stats,
  };
}

/**
 * Motor de conciliación DIAN (documentos electrónicos) vs. auxiliar contable.
 *
 * A diferencia del cruce banco/contabilidad, aquí el número de documento es
 * (o debería ser) una llave casi determinística: una factura electrónica
 * válida trae NIT + prefijo/número únicos. Por eso el bloqueo de candidatos
 * se hace por NIT (no por rango de valor) y el número de documento pesa más
 * que el valor en el puntaje.
 *
 * Estrategia:
 *  1. Documentos RECHAZADO/ANULADO no requieren soporte contable: se marcan
 *     NO_VALIDO directamente, sin intentar cruzarlos.
 *  2. Bloqueo de candidatos por NIT (o por número de documento si el reporte
 *     no trae NIT).
 *  3. Scoring multicriterio de cada par candidato.
 *  4. Asignación global 1:1 greedy por puntaje descendente.
 *  5. Reaplicación de las decisiones manuales del usuario.
 */

import type {
  DianDocStatus,
  DianManualOverrides,
  DianMatch,
  DianMatchReason,
  DianMatchStatus,
  DianReconciliationResult,
  DianTx,
  LedgerTx,
} from '../types';
import { EMPTY_DIAN_OVERRIDES } from '../types';
import { duplicateIds } from './engine';
import { daysBetween } from '../normalize/dates';
import { calcDV, nitEquals } from '../normalize/nit';
import { nameSimilarity, normalizeRef, normalizeText, refMatches } from '../normalize/text';
import { explainTaxes, isPaymentLine, isSettlementLine, isTaxLine, voucherTaxes } from './dianTaxes';
import { dianDocKind, kindsCompatible, ledgerDocKind } from './dianDocKind';
import type { DianWithholding } from '../types';

/* ------------------------------------------------------------------ */
/* Configuración                                                       */
/* ------------------------------------------------------------------ */

export interface DianWeights {
  document: number;
  nit: number;
  amount: number;
  date: number;
  thirdPartyName: number;
}

export interface DianTolerances {
  amountAbsolute: number;
  amountPercent: number;
  dateWindowDays: number;
  maxDateDays: number;
}

export interface DianThresholds {
  conciliado: number;
  probable: number;
  revision: number;
}

export interface DianConfig {
  weights: DianWeights;
  tolerances: DianTolerances;
  thresholds: DianThresholds;
  flagAmbiguous: boolean;
  maxCandidates: number;
}

export const DEFAULT_DIAN_CONFIG: DianConfig = {
  weights: {
    document: 45,
    nit: 15,
    amount: 25,
    date: 10,
    thirdPartyName: 5,
  },
  tolerances: {
    amountAbsolute: 100,
    amountPercent: 0.5,
    // Una factura suele contabilizarse días o semanas después de emitida.
    dateWindowDays: 10,
    maxDateDays: 60,
  },
  thresholds: {
    conciliado: 90,
    probable: 70,
    revision: 45,
  },
  flagAmbiguous: true,
  maxCandidates: 20,
};

export function cloneDianConfig(c: DianConfig): DianConfig {
  return {
    weights: { ...c.weights },
    tolerances: { ...c.tolerances },
    thresholds: { ...c.thresholds },
    flagAmbiguous: c.flagAmbiguous,
    maxCandidates: c.maxCandidates,
  };
}

/* ------------------------------------------------------------------ */
/* Scoring                                                              */
/* ------------------------------------------------------------------ */

export interface DianPairScore {
  score: number;
  reasons: DianMatchReason[];
  /** Diferencia neta (después de retenciones). */
  amountDiff: number;
  grossDiff: number;
  withholdings: DianWithholding[];
  ledgerIva: number | null;
  /** El IVA contabilizado en el comprobante no coincide con el de la factura. */
  ivaMismatch: boolean;
  daysDiff: number | null;
  explanation: string;
  viable: boolean;
  /** Líneas contables comparadas (una, o todos los conceptos de la factura). */
  ledgerIds: string[];
  /** Suma en valor absoluto de esas líneas. */
  ledgerAmount: number;
  /** Se comparó contra el total de la factura o contra su base sin IVA. */
  comparedTo: 'TOTAL' | 'BASE';
}

/**
 * NIT para agrupar líneas de un mismo tercero: sin el DV cuando viene pegado
 * (10 dígitos cuyo último es el DV de los 9 primeros).
 */
function canonicalNit(nit: string | undefined | null): string {
  const n = String(nit ?? '');
  if (n.length === 10) {
    const base = n.slice(0, 9);
    if (String(calcDV(base)) === n.slice(-1)) return base;
  }
  return n;
}

/** Redondeo aceptado (pesos) cuando el número de factura coincide. */
const ROUNDING_WITH_DOC = 10;

const REJECTED: DianPairScore = {
  score: 0,
  reasons: [],
  amountDiff: 0,
  grossDiff: 0,
  withholdings: [],
  ledgerIva: null,
  ivaMismatch: false,
  daysDiff: null,
  explanation: 'Descartado',
  viable: false,
  ledgerIds: [],
  ledgerAmount: 0,
  comparedTo: 'TOTAL',
};

/**
 * ¿Dos valores difieren sólo por un error de digitación? Compara los pesos
 * (sin centavos): un único dígito distinto, o dos dígitos vecinos invertidos.
 */
export function digitTypo(a: number, b: number): string | null {
  const x = String(Math.round(Math.abs(a)));
  const y = String(Math.round(Math.abs(b)));
  if (x === y || x.length !== y.length || x.length < 3) return null;
  const diffs: number[] = [];
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) diffs.push(i);
  if (diffs.length === 1) return 'un dígito distinto';
  if (diffs.length === 2 && diffs[1] === diffs[0] + 1 && x[diffs[0]] === y[diffs[1]] && x[diffs[1]] === y[diffs[0]]) {
    return 'dos dígitos invertidos';
  }
  return null;
}

/** Contexto opcional del par. */
export interface DianPairContext {
  /** Las demás líneas del mismo comprobante contable (retenciones, IVA). */
  voucher?: LedgerTx[];
  /**
   * Todas las líneas de la factura que se comparan juntas (incluida la línea
   * principal). Una factura con varios conceptos llega al auxiliar como una
   * línea por concepto con el mismo número de factura: la DIAN reporta un solo
   * total, así que se compara contra la suma.
   */
  group?: LedgerTx[];
  /**
   * Para una nota crédito: la factura DIAN del mismo tercero y valor que
   * anula. El auxiliar suele registrar la nota crédito con el número de esa
   * factura ("PAGO FEV 163"), no con el de la nota.
   */
  annuls?: DianTx;
}

const round2 = (x: number) => Math.round(x * 100) / 100;
const hasAccount = (l: LedgerTx) => String(l.accountCode ?? '').replace(/\D/g, '') !== '';

const alnum = (x: unknown) => String(x ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/**
 * El auxiliar a veces corta el número de factura y deja sólo el prefijo
 * ("10FT-" para la factura 10FT 142337124 de Makro).
 */
export function truncatedToPrefix(doc: DianTx, l: LedgerTx): boolean {
  const p = alnum(doc.prefix);
  return p.length >= 2 && alnum(l.invoiceNumber) === p && alnum(doc.number) !== p;
}

/**
 * "SE APLICA NOTA CREDITO No. 2- 2438" para la nota NC22438: el número viene
 * partido con espacios o guiones. Sólo se acepta en líneas que dicen "nota
 * crédito" y con al menos 4 dígitos.
 */
function ncNumberInDescription(doc: DianTx, l: LedgerTx): boolean {
  if (dianDocKind(doc) !== 'NOTA_CREDITO') return false;
  const desc = normalizeText(l.description);
  if (!/NOTA\s*CREDITO|\bN\.?\s?C\b/.test(desc)) return false;
  const num = String(doc.number ?? '').replace(/\D/g, '').replace(/^0+/, '');
  if (num.length < 4) return false;
  // Sólo se juntan los dígitos separados por espacio o guion (no por letras).
  return (desc.match(/\d[\d\s.-]*\d|\d/g) ?? []).some((x) => x.replace(/\D/g, '').includes(num));
}

/** ¿La línea contable lleva el número de la factura (prefijo + número, o el número en el campo de factura)? */
function refersTo(inv: DianTx, l: LedgerTx): boolean {
  const key = inv.documentKey;
  const num = normalizeRef(inv.number);
  const invRef = normalizeRef(l.invoiceNumber);
  if (invRef && (invRef === key || invRef === num)) return true;
  if (key.length >= 4 && /\d/.test(key)) {
    for (const x of [l.invoiceNumber, l.documentNumber, l.description]) if (normalizeRef(x).includes(key)) return true;
  }
  return false;
}

function buildExplanation(reasons: DianMatchReason[]): string {
  const positives = reasons.filter((r) => r.points > 0).sort((a, b) => b.points - a.points);
  if (!positives.length) return 'Sin criterios coincidentes';
  const parts = positives.slice(0, 3).map((r) => r.label);
  const extra = positives.length > 3 ? ' + ' + (positives.length - 3) + ' criterio(s) más' : '';
  return 'Coincidencia encontrada por ' + parts.join(' + ') + extra + '.';
}

export function scoreDianPair(doc: DianTx, ledger: LedgerTx, cfg: DianConfig, ctx: DianPairContext = {}): DianPairScore {
  const { weights: w, tolerances: t } = cfg;

  const bothNit = Boolean(doc.nit) && Boolean(ledger.thirdPartyId);
  if (bothNit && !nitEquals(doc.nit, ledger.thirdPartyId)) return REJECTED;

  // El auxiliar no tiene un filtro de "misma naturaleza" como el de banco: una
  // factura de compra suele generar dos líneas espejo (débito y crédito) y
  // cualquiera de las dos es un candidato válido. Por eso amountDiff compara
  // siempre en valor absoluto — comparar con el signo crudo de `ledger.amount`
  // marcaría como "diferencia de valor" un cruce exacto cuyo lado contable
  // resultó negativo.
  const lines = ctx.group && ctx.group.length ? ctx.group : [ledger];
  const multi = lines.length > 1;
  const ledgerAbs = multi ? Math.abs(round2(lines.reduce((a, l) => a + l.amount, 0))) : Math.abs(ledger.amount);
  // Una nota crédito nunca se cruza contra una factura (ni al revés).
  if (!kindsCompatible(dianDocKind(doc), ledgerDocKind(ledger))) return REJECTED;
  // Las cuentas de ingreso o de gasto (4, 5, 6, 7, 14, 15…) registran la base
  // de la factura, sin IVA; la cuenta por pagar o por cobrar registra el total.
  // Si el auxiliar sólo trae los conceptos, se compara contra la base.
  const base = round2(doc.amount - (doc.tax || 0));
  const conceptOnly = lines.every((l) => hasAccount(l) && !isSettlementLine(l));
  const comparedTo: 'TOTAL' | 'BASE' =
    conceptOnly && doc.tax > 0 && Math.abs(base - ledgerAbs) < Math.abs(doc.amount - ledgerAbs) ? 'BASE' : 'TOTAL';
  const target = comparedTo === 'BASE' ? base : doc.amount;
  const grossDiff = round2(target - ledgerAbs);
  const tolerance = Math.max(t.amountAbsolute, (target * t.amountPercent) / 100);
  // Ventana ampliada: un documento puede diferir bastante en valor y seguir
  // siendo el mismo si el número de documento coincide exacto (ej. retención
  // en la fuente aplicada, nota crédito parcial).
  const diffWindow = Math.max(tolerance * 6, doc.amount);
  if (Math.abs(grossDiff) > diffWindow) return REJECTED;

  const daysDiff = daysBetween(doc.issueDate, ledger.date);

  const reasons: DianMatchReason[] = [];
  let points = 0;
  let max = 0;
  const add = (code: string, label: string, pts: number) => {
    if (pts <= 0) return;
    points += pts;
    reasons.push({ code, label, points: Math.round(pts * 10) / 10 });
  };

  // 1. Número de documento --------------------------------------------
  // Se prefiere el campo "número de factura" (si el auxiliar lo trae aparte
  // del comprobante contable interno) porque suele ser el que realmente
  // corresponde al folio DIAN; "documentNumber" es el respaldo genérico.
  max += w.document;
  const ledgerInvoice = normalizeRef(ledger.invoiceNumber);
  const ledgerDoc = normalizeRef(ledger.documentNumber);
  const docKey = doc.documentKey;
  const numberOnly = normalizeRef(doc.number);
  if (docKey && ledgerInvoice && docKey === ledgerInvoice) {
    add('DOCUMENTO', 'Mismo número de factura (' + (doc.prefix ? doc.prefix + ' ' : '') + doc.number + ')', w.document);
  } else if (docKey && ledgerDoc && docKey === ledgerDoc) {
    add('DOCUMENTO', 'Mismo número de documento (' + (doc.prefix ? doc.prefix + ' ' : '') + doc.number + ')', w.document);
  } else if (numberOnly && ledgerInvoice && ledgerInvoice.length >= 3 && ledgerInvoice.includes(numberOnly)) {
    add('DOCUMENTO_PARCIAL', 'Número de factura contenido en el registro contable', w.document * 0.85);
  } else if (numberOnly && ledgerDoc && ledgerDoc.length >= 3 && ledgerDoc.includes(numberOnly)) {
    add('DOCUMENTO_PARCIAL', 'Número de documento contenido en el registro contable', w.document * 0.85);
  } else if (docKey.length >= 4 && /\d/.test(docKey) && normalizeRef(ledger.description).includes(docKey)) {
    // "CUENTA POR PAGAR, FACTURA: 10FT-142334721" trae el folio completo (prefijo + número).
    add('DOCUMENTO_DESC', 'Número de factura completo en la descripción contable (' + (doc.prefix ? doc.prefix + ' ' : '') + doc.number + ')', w.document);
  } else if (numberOnly.length >= 3 && refMatches(numberOnly, ledger.description)) {
    add('DOCUMENTO_DESC', 'Número de documento hallado en la descripción contable', w.document * 0.6);
  } else if (ncNumberInDescription(doc, ledger)) {
    add('DOCUMENTO_DESC', 'Número de la nota crédito en la descripción contable (' + ledger.description.trim() + ')', w.document * 0.85);
  } else if (truncatedToPrefix(doc, ledger)) {
    add(
      'DOCUMENTO_PREFIJO',
      'El auxiliar trae el número de factura cortado: sólo el prefijo (' + doc.prefix + ')',
      w.document * 0.5,
    );
  } else if (ctx.annuls && refersTo(ctx.annuls, ledger)) {
    const inv = ctx.annuls;
    add(
      'DOCUMENTO_NC',
      'Nota crédito que anula la factura ' + (inv.prefix ? inv.prefix + ' ' : '') + inv.number + ' (mismo valor), registrada con el número de esa factura',
      w.document,
    );
  } else {
    reasons.push({ code: 'DOCUMENTO_DIFERENTE', label: 'Número de documento no coincide', points: 0 });
  }

  // Una factura causada mucho después de emitida sigue siendo la misma si el
  // número coincide: la fecha sólo descarta pares sin número de documento.
  const docMatched = reasons.some((r) => r.points > 0 && r.code.startsWith('DOCUMENTO'));
  if (!docMatched && daysDiff !== null && Math.abs(daysDiff) > t.maxDateDays) return REJECTED;

  // 2. NIT --------------------------------------------------------------
  if (bothNit) {
    max += w.nit;
    add('NIT', 'Mismo NIT', w.nit);
  }

  // 3. Valor --------------------------------------------------------------
  // El total DIAN incluye IVA; la cuenta por pagar/cobrar queda neta de
  // retenciones. Si el documento coincide, la diferencia se explica con las
  // retenciones del comprobante o, en su defecto, por tarifa.
  const tax =
    docMatched && grossDiff > 0.01 && comparedTo === 'TOTAL'
      ? explainTaxes(doc, ledger, ctx.voucher, grossDiff)
      : { withholdings: [] as DianWithholding[], netDiff: grossDiff, ledgerIva: ctx.voucher ? voucherTaxes(ctx.voucher).iva : null };
  // La DIAN reporta centavos (1.273.568,40) y la contabilidad suele ir en
  // pesos: hasta 1 peso de diferencia es redondeo, no diferencia de valor.
  // Con el número de factura confirmado se acepta el redondeo a la decena
  // (457.647,82 contabilizado como 457.650).
  const roundingLimit = docMatched ? ROUNDING_WITH_DOC : 1;
  const centavos = Math.abs(tax.netDiff) > 0.01 && Math.abs(tax.netDiff) <= roundingLimit;
  const amountDiff = centavos ? 0 : tax.netDiff;
  const absDiff = Math.abs(amountDiff);
  const whLabel = tax.withholdings
    .map((x) => x.label + ' ' + x.amount.toLocaleString('es-CO') + (x.inferred ? ' (deducida)' : ''))
    .join(' + ');

  // "Suma de 3 conceptos (1.000.000) = base de la factura sin IVA"
  const money = (x: number) => x.toLocaleString('es-CO');
  const what = multi ? 'Suma de ' + lines.length + ' conceptos (' + money(ledgerAbs) + ')' : 'Valor';
  const against = comparedTo === 'BASE' ? 'base de la factura sin IVA (' + money(base) + ' + IVA ' + money(doc.tax) + ')' : 'total de la factura';
  const exactLabel = multi || comparedTo === 'BASE' ? what + ' = ' + against : 'Valor exacto';

  max += w.amount;
  if (tax.withholdings.length && absDiff <= 0.01) {
    add(
      'VALOR_NETO_RETENCIONES',
      'Total factura − retenciones = ' + (multi ? 'suma de ' + lines.length + ' líneas contabilizadas' : 'valor contabilizado') + ' (' + whLabel + ')',
      w.amount,
    );
  } else if (absDiff <= 0.01) {
    add(
      'VALOR_EXACTO',
      centavos
        ? exactLabel + (Math.abs(tax.netDiff) <= 1 ? ' (diferencia de centavos: ' : ' (diferencia por redondeo: ') +
            money(Math.abs(tax.netDiff)) + ')'
        : exactLabel,
      w.amount,
    );
  } else if (absDiff <= tolerance) {
    const closeness = tolerance > 0 ? 1 - absDiff / tolerance : 0;
    add(
      'VALOR_APROX',
      (multi || comparedTo === 'BASE' ? what + ' aproximado a ' + against : 'Valor aproximado') + ' (diferencia de ' + money(absDiff) + ')',
      w.amount * Math.max(0, closeness),
    );
  } else {
    reasons.push({
      code: 'VALOR_DIFERENTE',
      label:
        (multi ? what + ': d' : 'D') + 'iferencia de valor de ' + money(absDiff) +
        (comparedTo === 'BASE' ? ' frente a la base sin IVA' : '') +
        (comparedTo === 'BASE' && ledgerAbs > base && ledgerAbs < doc.amount
          ? ' (conceptos ' + money(ledgerAbs) + ' + IVA ' + money(round2(doc.amount - ledgerAbs)) + ' = total de la factura ' + money(doc.amount) +
            ', pero la factura trae IVA ' + money(doc.tax) + ': ' + money(round2(ledgerAbs - base)) + ' del IVA quedó en el gasto o hay otra tarifa)'
          : '') +
        (tax.withholdings.length ? ' después de ' + whLabel : ''),
      points: 0,
    });
  }

  // Error de digitación: mismo número con un dígito cambiado (89.158 vs 80.158)
  // o dos dígitos vecinos invertidos (12.345 vs 12.435).
  if (absDiff > 1) {
    const typo = digitTypo(target - tax.withholdings.reduce((a, x) => a + x.amount, 0), ledgerAbs);
    if (typo) {
      reasons.push({
        code: 'POSIBLE_DIGITACION',
        label:
          'Posible error de digitación: ' + typo + ' (DIAN ' + Math.round(target).toLocaleString('es-CO') +
          ' vs. contabilidad ' + Math.round(ledgerAbs).toLocaleString('es-CO') + ')',
        points: 0,
      });
    }
  }

  // IVA: el del comprobante contable (2408) contra el de la factura electrónica.
  // La DIAN trae el IVA con centavos y la contabilidad lo redondea por línea:
  // con el número de factura coincidente se aceptan hasta 10 pesos (igual que
  // en el valor).
  const ivaMismatch = tax.ledgerIva !== null && doc.tax > 0 && Math.abs(tax.ledgerIva - doc.tax) > (docMatched ? 10 : 1);
  if (ivaMismatch) {
    reasons.push({
      code: 'IVA_DIFERENTE',
      label:
        'IVA contabilizado ' + (tax.ledgerIva ?? 0).toLocaleString('es-CO') + ' vs. IVA de la factura ' +
        doc.tax.toLocaleString('es-CO'),
      points: 0,
    });
  } else if (tax.ledgerIva !== null && doc.tax > 0) {
    const ivaRound = Math.round(Math.abs((tax.ledgerIva ?? 0) - doc.tax) * 100) / 100;
    reasons.push({
      code: 'IVA_OK',
      label:
        ivaRound > 0.01
          ? 'IVA contabilizado ' + (tax.ledgerIva ?? 0).toLocaleString('es-CO') + ' = IVA de la factura ' + doc.tax.toLocaleString('es-CO') +
            ' (diferencia por redondeo: ' + ivaRound.toLocaleString('es-CO') + ')'
          : 'IVA contabilizado igual al de la factura (' + doc.tax.toLocaleString('es-CO') + ')',
      points: 0,
    });
  }

  // 4. Fecha --------------------------------------------------------------
  if (doc.issueDate && ledger.date) {
    max += w.date;
    const d = Math.abs(daysDiff ?? 0);
    if (d === 0) {
      add('FECHA_EXACTA', 'Misma fecha', w.date);
    } else if (d <= t.dateWindowDays) {
      add('FECHA_RANGO', 'Diferencia de ' + d + (d === 1 ? ' día' : ' días'), w.date * (1 - d / (t.dateWindowDays + 1)));
    } else if (docMatched && d <= t.maxDateDays) {
      // Mismo número de factura: causarla días después de emitida es normal.
      add('FECHA_CAUSACION', 'Causada ' + d + ' días después de emitida (mismo número de factura)', w.date * 0.7);
    } else {
      reasons.push({ code: 'FECHA_LEJANA', label: 'Diferencia de ' + d + ' días', points: 0 });
    }
  }

  // 5. Tercero (desempate menor) ------------------------------------------
  if (doc.thirdPartyName && ledger.thirdPartyName) {
    max += w.thirdPartyName;
    const sim = nameSimilarity(doc.thirdPartyName, ledger.thirdPartyName);
    if (sim >= 0.5) add('TERCERO', 'Tercero coincidente (' + Math.round(sim * 100) + '%)', w.thirdPartyName * sim);
  }

  const score = max > 0 ? Math.max(0, Math.min(100, (points / max) * 100)) : 0;

  return {
    score: Math.round(score * 10) / 10,
    reasons,
    amountDiff,
    grossDiff,
    withholdings: tax.withholdings,
    ledgerIva: tax.ledgerIva,
    ivaMismatch,
    daysDiff,
    explanation: buildExplanation(reasons),
    viable: true,
    ledgerIds: lines.map((l) => l.id),
    ledgerAmount: ledgerAbs,
    comparedTo,
  };
}

/* ------------------------------------------------------------------ */
/* Clasificación                                                       */
/* ------------------------------------------------------------------ */

function classify(
  score: number,
  amountDiff: number,
  daysDiff: number | null,
  cfg: DianConfig,
  ambiguous: boolean,
  ivaMismatch = false,
  docMatched = false,
): DianMatchStatus {
  const th = cfg.thresholds;
  const significantDiff = Math.abs(amountDiff) > 0.01 || ivaMismatch;
  const farDate =
    daysDiff !== null &&
    Math.abs(daysDiff) > (docMatched ? cfg.tolerances.maxDateDays : cfg.tolerances.dateWindowDays);

  if (score < th.revision) return 'NO_CONCILIADO';
  if (significantDiff) return 'DIF_VALOR';
  if (farDate) return 'DIF_FECHA';
  if (score >= th.conciliado) return ambiguous ? 'REVISION' : 'CONCILIADO';
  if (score >= th.probable) return 'PROBABLE';
  return 'REVISION';
}

/* ------------------------------------------------------------------ */
/* Motor                                                               */
/* ------------------------------------------------------------------ */

function pairKey(dianId: string, ledgerId: string): string {
  return dianId + '|' + ledgerId;
}

export { pairKey as dianPairKey };

export interface DianReconcileInput {
  dian: DianTx[];
  ledger: LedgerTx[];
  config: DianConfig;
  overrides?: DianManualOverrides;
}

const VALID_STATUSES: DianDocStatus[] = ['VALIDADO', 'OTRO'];

export function reconcileDian(input: DianReconcileInput): DianReconciliationResult {
  const started = performance.now();
  const { dian, ledger, config: cfg } = input;
  const ov = input.overrides ?? EMPTY_DIAN_OVERRIDES;

  const rejected = new Set(ov.rejected);
  const ignoredDian = new Set(ov.ignoredDian);
  const ignoredLedger = new Set(ov.ignoredLedger);

  const dianById = new Map(dian.map((d) => [d.id, d]));
  const ledgerById = new Map(ledger.map((l) => [l.id, l]));

  // Llave de "partida doble": una factura de compra suele generar dos líneas
  // contables espejo (débito y crédito) con el mismo NIT + número de factura
  // o documento. Se usa tanto para no penalizar como "ambiguo" el que ambas
  // líneas sean candidatas igual de buenas, como para propagar la cobertura
  // a la línea que no quedó formalmente cruzada.
  const ledgerGroupKey = (l: LedgerTx): string => {
    const doc = normalizeRef(l.invoiceNumber) || normalizeRef(l.documentNumber);
    if (!l.thirdPartyId || !doc) return '';
    return l.thirdPartyId + '|' + doc;
  };

  // Líneas de cada comprobante contable (mismo número de documento y mismo
  // tercero): de ahí salen las retenciones y el IVA de la factura. Un
  // comprobante puede causar facturas de varios proveedores (causación
  // mensual, legalización de un DO): el IVA y las retenciones de un tercero
  // no se le suman a la factura de otro. Las líneas sin NIT acompañan a la
  // factura sólo si el comprobante es de un único tercero.
  const voucherKey = (l: LedgerTx): string => {
    const doc = normalizeRef(l.documentNumber);
    if (!doc) return '';
    return doc + '|' + canonicalNit(l.thirdPartyId);
  };
  const vouchers = new Map<string, LedgerTx[]>();
  const voucherNits = new Map<string, Set<string>>();
  for (const l of ledger) {
    const k = voucherKey(l);
    if (!k) continue;
    const arr = vouchers.get(k);
    if (arr) arr.push(l);
    else vouchers.set(k, [l]);
    const doc = normalizeRef(l.documentNumber);
    const nits = voucherNits.get(doc) ?? new Set<string>();
    if (l.thirdPartyId) nits.add(canonicalNit(l.thirdPartyId));
    voucherNits.set(doc, nits);
  }
  const voucherOf = (l: LedgerTx): LedgerTx[] | undefined => {
    const k = voucherKey(l);
    if (!k) return undefined;
    const own = vouchers.get(k) ?? [];
    const doc = normalizeRef(l.documentNumber);
    const loose = l.thirdPartyId && (voucherNits.get(doc)?.size ?? 0) === 1 ? vouchers.get(doc + '|') ?? [] : [];
    return loose.length ? [...own, ...loose] : own;
  };
  const ctxOf = (l: LedgerTx): DianPairContext => ({ voucher: voucherOf(l) });

  const takenDian = new Set<string>();
  const takenLedger = new Set<string>();
  const matches: DianMatch[] = [];

  const pushMatch = (m: DianMatch) => {
    matches.push(m);
    takenDian.add(m.dianId);
    for (const id of m.ledgerIds ?? [m.ledgerId]) takenLedger.add(id);
  };

  /* --- Facturas con varios conceptos ----------------------------------- */
  // Una factura con varios conceptos (intermediación, almacenaje, transporte…)
  // llega al auxiliar como una línea por concepto, todas con el mismo número
  // de factura, mientras la DIAN reporta un único total. Cruzar sólo una de
  // esas líneas deja los demás conceptos por fuera y marca una diferencia de
  // valor que no existe: se agrupan y se compara la suma.
  const ledgerIdxById = new Map(ledger.map((l, i) => [l.id, i]));
  const accOf = (l: LedgerTx) => String(l.accountCode ?? '').replace(/\D/g, '');

  /** ¿La línea lleva exactamente el número de esta factura? (no "contiene") */
  const exactDoc = (d: DianTx, l: LedgerTx): boolean => {
    const keys = [d.documentKey, normalizeRef(d.number)].filter((k) => k && k.length >= 3);
    if (!keys.length) return false;
    const inv = normalizeRef(l.invoiceNumber);
    // Si el auxiliar trae la columna de número de factura, ésa manda: el
    // "documento" puede ser un comprobante interno con varias facturas.
    if (inv) {
      if (keys.includes(inv)) return true;
    } else {
      const docRef = normalizeRef(l.documentNumber);
      if (docRef && keys.includes(docRef)) return true;
      // Comprobante de venta "tipo-número-prefijo" (FV-61488-CGF) de la
      // factura CGF 61488: las líneas de ingreso no traen número de factura,
      // sólo el comprobante. Cuenta si trae el número y el prefijo como
      // partes separadas (61488 no casa con 614880 ni con otro prefijo).
      const prefix = normalizeRef(d.prefix);
      const num = normalizeRef(d.number);
      if (prefix && num && num.length >= 3) {
        const parts = String(l.documentNumber ?? '').split(/[^A-Za-z0-9]+/).map((x) => normalizeRef(x));
        if (parts.includes(num) && parts.includes(prefix)) return true;
      }
    }
    if (d.documentKey.length < 4 || !/\d/.test(d.documentKey)) return false;
    const tokens = String(l.description ?? '').split(/[^A-Za-z0-9-]+/).map((x) => normalizeRef(x));
    return tokens.includes(d.documentKey);
  };

  /** Líneas que pueden formar parte del registro de una factura. */
  const usableFor = (d: DianTx, l: LedgerTx): boolean => {
    if (ignoredLedger.has(l.id) || takenLedger.has(l.id)) return false;
    if (rejected.has(pairKey(d.id, l.id))) return false;
    if (isTaxLine(l)) return false;
    if (isPaymentLine(l) && (dianDocKind(d) !== 'NOTA_CREDITO' || /^(PAGO|ABONO|CANCELA)/i.test(l.description.trim()))) return false;
    if (d.nit && l.thirdPartyId && !nitEquals(d.nit, l.thirdPartyId)) return false;
    return kindsCompatible(dianDocKind(d), ledgerDocKind(l));
  };

  /**
   * Grupos de dos o más líneas con el número exacto de la factura, separados
   * por papel: cuentas por pagar/cobrar por un lado y conceptos (ingreso,
   * gasto, inventario…) por otro, por clase de cuenta.
   */
  const groupsFor = (d: DianTx, cands: LedgerTx[]): LedgerTx[][] => {
    const parts = new Map<string, LedgerTx[]>();
    for (const l of cands) {
      if (!exactDoc(d, l)) continue;
      const key = isSettlementLine(l) ? 'S' : 'C' + accOf(l).charAt(0);
      const arr = parts.get(key);
      if (arr) arr.push(l);
      else parts.set(key, [l]);
    }
    // Comprobante sin número de factura (o con el número cortado): las
    // líneas de concepto del mismo comprobante y tercero son la factura. Ej.
    // NC-50471-0 con silla 460.000 + celulares 1.120.000 + aire 2.350.000 =
    // factura ECGC 14985 por 3.930.000. Sin número que lo confirme, el grupo
    // sólo se usa si su suma cuadra con el valor de la factura (o si trae el
    // prefijo de la factura).
    for (const l of cands) {
      if (exactDoc(d, l) || isSettlementLine(l) || isTaxLine(l) || isPaymentLine(l)) continue;
      if (normalizeRef(l.invoiceNumber) && !truncatedToPrefix(d, l)) continue;
      if (d.nit && (!l.thirdPartyId || !nitEquals(d.nit, l.thirdPartyId))) continue;
      const vk = voucherKey(l);
      if (!vk) continue;
      const key = 'V' + vk;
      const arr = parts.get(key);
      if (arr) arr.push(l);
      else parts.set(key, [l]);
    }
    return [...parts.entries()]
      .filter(([, g]) => g.length > 1)
      .map(([k, g]) => {
        const sorted = [...g].sort((a, b) => a.rowIndex - b.rowIndex);
        if (k.startsWith('V')) voucherGroups.add(sorted);
        return sorted;
      });
  };
  const voucherGroups = new WeakSet<LedgerTx[]>();
  /** ¿El grupo por comprobante (sin número de factura) es aceptable para esta factura? */
  const voucherGroupOk = (d: DianTx, g: LedgerTx[], gs: DianPairScore): boolean =>
    !voucherGroups.has(g) ||
    g.some((l) => truncatedToPrefix(d, l)) ||
    gs.reasons.some((r) => r.points > 0 && (r.code === 'VALOR_EXACTO' || r.code === 'VALOR_APROX' || r.code === 'VALOR_NETO_RETENCIONES'));

  /** Si la línea es un concepto de una factura con varios, el par con todos. */
  const withGroup = (d: DianTx, l: LedgerTx, single: DianPairScore): DianPairScore => {
    const cands = ledger.filter((x) => x.id === l.id || usableFor(d, x));
    const g = groupsFor(d, cands).find((x) => x.some((y) => y.id === l.id));
    if (!g) return single;
    const gs = scoreDianPair(d, g[0], cfg, { voucher: voucherOf(g[0]), group: g });
    return gs.viable && voucherGroupOk(d, g, gs) && Math.abs(gs.amountDiff) + 0.01 < Math.abs(single.amountDiff) ? gs : single;
  };

  /* --- 1. Documentos no válidos ante la DIAN: no requieren soporte --- */
  const notValid = new Set<string>();
  for (const d of dian) {
    if (!VALID_STATUSES.includes(d.status)) notValid.add(d.id);
  }

  /* --- 1b. Notas crédito que anulan una factura ------------------------ */
  // Una nota crédito por el mismo valor de una factura del mismo tercero,
  // emitida después (hasta 120 días), la anula. Sirve para dos cosas: el
  // auxiliar suele registrar la nota con el número de la factura ("PAGO FEV
  // 163"), y si ninguna de las dos está en la contabilidad se compensan.
  const annulsOf = new Map<string, DianTx>();
  {
    const usedInv = new Set<string>();
    const ncs = dian.filter((d) => !notValid.has(d.id) && dianDocKind(d) === 'NOTA_CREDITO' && d.amount > 0);
    for (const nc of ncs) {
      let best: DianTx | undefined;
      let bestDays = Infinity;
      for (const inv of dian) {
        if (usedInv.has(inv.id) || notValid.has(inv.id) || dianDocKind(inv) !== 'FACTURA') continue;
        if (!nc.nit || !inv.nit || !nitEquals(nc.nit, inv.nit)) continue;
        if (Math.abs(inv.amount - nc.amount) > 1) continue;
        const days = daysBetween(inv.issueDate, nc.issueDate);
        // La nota es posterior a la factura (o del mismo día, con 5 de margen).
        const after = days === null ? 0 : -days;
        if (days !== null && (after < -5 || after > 120)) continue;
        if (Math.abs(after) < bestDays) {
          best = inv;
          bestDays = Math.abs(after);
        }
      }
      if (best) {
        usedInv.add(best.id);
        annulsOf.set(nc.id, best);
      }
    }
  }
  const ctxFor = (d: DianTx, l: LedgerTx): DianPairContext => ({ ...ctxOf(l), annuls: annulsOf.get(d.id) });

  /* --- 2. Vínculos manuales ------------------------------------------ */
  // Varios vínculos al mismo documento = los conceptos de una factura que el
  // usuario eligió juntos: se cruzan como un grupo y se compara la suma.
  const manualByDian = new Map<string, LedgerTx[]>();
  for (const link of ov.manualLinks) {
    const l = ledgerById.get(link.ledgerId);
    if (!l || !dianById.has(link.dianId)) continue;
    const arr = manualByDian.get(link.dianId);
    if (arr) arr.push(l);
    else manualByDian.set(link.dianId, [l]);
  }
  for (const [dianId, picked] of manualByDian) {
    const d = dianById.get(dianId)!;
    if (takenDian.has(d.id) || ignoredDian.has(d.id)) continue;
    const lines = picked.filter((x) => !takenLedger.has(x.id) && !ignoredLedger.has(x.id)).sort((a, b) => a.rowIndex - b.rowIndex);
    if (!lines.length) continue;
    const l = lines[0];

    const s =
      lines.length > 1
        ? scoreDianPair(d, l, cfg, { ...ctxFor(d, l), group: lines })
        : withGroup(d, l, scoreDianPair(d, l, cfg, ctxFor(d, l)));
    pushMatch({
      id: 'MD' + (matches.length + 1),
      dianId: d.id,
      ledgerId: l.id,
      ledgerIds: s.ledgerIds.length ? s.ledgerIds : lines.map((x) => x.id),
      ledgerAmount: s.ledgerIds.length ? s.ledgerAmount : Math.abs(round2(lines.reduce((a, x) => a + x.amount, 0))),
      comparedTo: s.comparedTo,
      score: 100,
      status: 'CONCILIADO',
      reasons: [{ code: 'MANUAL', label: 'Vinculado manualmente por el usuario', points: 100 }, ...s.reasons],
      amountDiff: s.amountDiff,
      grossDiff: s.grossDiff,
      withholdings: s.withholdings,
      ledgerIva: s.ledgerIva,
      daysDiff: s.daysDiff,
      origin: 'manual',
      explanation: 'Vinculación manual del usuario.',
    });
  }

  /* --- 3. Pares aceptados explícitamente ------------------------------ */
  for (const key of ov.accepted) {
    const [dianId, ledgerId] = key.split('|');
    const d = dianById.get(dianId);
    const l = ledgerById.get(ledgerId);
    if (!d || !l) continue;
    if (takenDian.has(dianId) || takenLedger.has(ledgerId)) continue;
    if (ignoredDian.has(dianId) || ignoredLedger.has(ledgerId)) continue;

    const s = withGroup(d, l, scoreDianPair(d, l, cfg, ctxFor(d, l)));
    pushMatch({
      id: 'MD' + (matches.length + 1),
      dianId,
      ledgerId,
      ledgerIds: s.ledgerIds.length ? s.ledgerIds : [ledgerId],
      ledgerAmount: s.ledgerAmount,
      comparedTo: s.comparedTo,
      score: 100,
      status: 'CONCILIADO',
      reasons: [{ code: 'ACEPTADO', label: 'Coincidencia aceptada por el usuario', points: 100 }, ...s.reasons],
      amountDiff: s.amountDiff,
      grossDiff: s.grossDiff,
      withholdings: s.withholdings,
      ledgerIva: s.ledgerIva,
      daysDiff: s.daysDiff,
      origin: 'manual',
      explanation: 'Aceptada manualmente. ' + s.explanation,
    });
  }

  /* --- 4. Candidatos automáticos (bloqueo por NIT) -------------------- */

  // Es común que un lado traiga el dígito de verificación pegado al NIT y el
  // otro no (ej. "8002421062" vs "800242106"). El índice de bloqueo debe ser
  // tan tolerante como `nitEquals`, o esos pares nunca llegan a competir por
  // puntaje: se registran/consultan ambas formas (con y sin DV).
  function nitIndexKeys(nit: string): string[] {
    if (nit.length < 9) return [nit];
    const base = nit.slice(0, -1);
    const dv = calcDV(base);
    return dv !== null && String(dv) === nit.slice(-1) ? [nit, base] : [nit];
  }

  const byNit = new Map<string, number[]>();
  const byDoc = new Map<string, number[]>();
  const addToDoc = (key: string, idx: number) => {
    if (!key) return;
    const arr = byDoc.get(key) ?? [];
    arr.push(idx);
    byDoc.set(key, arr);
  };
  ledger.forEach((l, idx) => {
    if (l.thirdPartyId) {
      for (const key of nitIndexKeys(l.thirdPartyId)) {
        const arr = byNit.get(key) ?? [];
        arr.push(idx);
        byNit.set(key, arr);
      }
    }
    addToDoc(normalizeRef(l.invoiceNumber), idx);
    addToDoc(normalizeRef(l.documentNumber), idx);
  });

  interface Pair {
    dianIdx: number;
    ledgerIdx: number;
    s: DianPairScore;
    /** Índices de todas las líneas del par (factura con varios conceptos). */
    group?: number[];
  }
  const pairs: Pair[] = [];

  dian.forEach((d, dianIdx) => {
    if (ignoredDian.has(d.id) || takenDian.has(d.id) || notValid.has(d.id)) return;

    const candidateIdx = new Set<number>();
    if (d.nit) {
      for (const key of nitIndexKeys(d.nit)) {
        if (byNit.has(key)) byNit.get(key)!.forEach((i) => candidateIdx.add(i));
      }
    }
    if (!candidateIdx.size && d.documentKey && byDoc.has(d.documentKey)) {
      byDoc.get(d.documentKey)!.forEach((i) => candidateIdx.add(i));
    }

    const scored: Pair[] = [];
    for (const ledgerIdx of candidateIdx) {
      const l = ledger[ledgerIdx];
      if (ignoredLedger.has(l.id) || takenLedger.has(l.id)) continue;
      if (rejected.has(pairKey(d.id, l.id))) continue;
      // IVA, retenciones y autorretención son parte del comprobante, no la factura.
      if (isTaxLine(l)) continue;
      // El pago de una factura no es su causación (una nota crédito del
      // proveedor sí va por el débito de la cuenta por pagar).
      if (isPaymentLine(l) && (dianDocKind(d) !== 'NOTA_CREDITO' || /^(PAGO|ABONO|CANCELA)/i.test(l.description.trim()))) continue;

      const s = scoreDianPair(d, l, cfg, ctxFor(d, l));
      if (!s.viable || s.score <= 0) continue;
      scored.push({ dianIdx, ledgerIdx, s });
    }

    // Conceptos de la misma factura: el par con la suma de todos compite con
    // los pares de una sola línea, y gana si su diferencia es menor que la de
    // cualquier línea que lleve el número de la factura (si la cuenta por
    // cobrar/pagar ya cuadra sola, se queda ella como línea principal).
    const isDocMatch = (x: DianPairScore) => x.reasons.some((r) => r.points > 0 && r.code.startsWith('DOCUMENTO'));
    const bestDocDiff = Math.min(Infinity, ...scored.filter((p) => isDocMatch(p.s)).map((p) => Math.abs(p.s.amountDiff)));
    const groupCands = [...candidateIdx].map((i) => ledger[i]).filter((l) => usableFor(d, l));
    for (const g of groupsFor(d, groupCands)) {
      const gs = scoreDianPair(d, g[0], cfg, { voucher: voucherOf(g[0]), group: g });
      if (!gs.viable || gs.score <= 0 || !voucherGroupOk(d, g, gs)) continue;
      if (Math.abs(gs.amountDiff) + 0.01 >= bestDocDiff) continue;
      scored.push({ dianIdx, ledgerIdx: ledgerIdxById.get(g[0].id)!, s: gs, group: g.map((l) => ledgerIdxById.get(l.id)!) });
    }

    scored.sort((x, y) => y.s.score - x.s.score);
    pairs.push(...scored.slice(0, cfg.maxCandidates));
  });

  /* --- 5. Asignación global greedy -------------------------------------- */

  pairs.sort((a, b) => {
    if (b.s.score !== a.s.score) return b.s.score - a.s.score;
    const ad = Math.abs(a.s.amountDiff) - Math.abs(b.s.amountDiff);
    if (ad !== 0) return ad;
    // Empate: la cuenta por pagar/cobrar contra el total de la factura manda
    // sobre los conceptos contra la base (así salen sus retenciones).
    const base = (a.s.comparedTo === 'BASE' ? 1 : 0) - (b.s.comparedTo === 'BASE' ? 1 : 0);
    if (base !== 0) return base;
    return Math.abs(a.s.daysDiff ?? 999) - Math.abs(b.s.daysDiff ?? 999);
  });

  // Grupo de cada candidato; si no tiene NIT+documento para agrupar, se usa
  // su propio id de línea (nunca coincide con otra línea, así que cuenta
  // como candidato distinto para efectos de ambigüedad).
  const groupForLedger = (l: LedgerTx): string => ledgerGroupKey(l) || 'ID:' + l.id;

  const topScoreByDian = new Map<string, { score: number; group: string }[]>();
  for (const p of pairs) {
    const id = dian[p.dianIdx].id;
    const list = topScoreByDian.get(id) ?? [];
    list.push({ score: p.s.score, group: groupForLedger(ledger[p.ledgerIdx]) });
    topScoreByDian.set(id, list);
  }

  for (const p of pairs) {
    const d = dian[p.dianIdx];
    const l = ledger[p.ledgerIdx];
    if (takenDian.has(d.id) || takenLedger.has(l.id)) continue;
    if (p.group?.some((i) => takenLedger.has(ledger[i].id))) continue;
    if (p.s.score < cfg.thresholds.revision) continue;

    const candidates = topScoreByDian.get(d.id) ?? [];
    const myGroup = groupForLedger(l);
    // Dos líneas espejo de la misma factura (mismo grupo) no cuentan como
    // candidatos "distintos" para efectos de ambigüedad.
    const competingGroups = new Set(
      candidates.filter((c) => Math.abs(c.score - p.s.score) < 0.05 && c.group !== myGroup).map((c) => c.group),
    );
    const ambiguous = cfg.flagAmbiguous && competingGroups.size > 0;

    const docMatched = p.s.reasons.some((r) => r.points > 0 && r.code.startsWith('DOCUMENTO'));
    const status = classify(p.s.score, p.s.amountDiff, p.s.daysDiff, cfg, ambiguous, p.s.ivaMismatch, docMatched);

    pushMatch({
      id: 'MD' + (matches.length + 1),
      dianId: d.id,
      ledgerId: l.id,
      ledgerIds: p.s.ledgerIds.length ? p.s.ledgerIds : [l.id],
      ledgerAmount: p.s.ledgerAmount,
      comparedTo: p.s.comparedTo,
      score: p.s.score,
      status,
      reasons: ambiguous
        ? [...p.s.reasons, { code: 'AMBIGUO', label: 'Existe más de un candidato con el mismo puntaje', points: 0 }]
        : p.s.reasons,
      amountDiff: p.s.amountDiff,
      grossDiff: p.s.grossDiff,
      withholdings: p.s.withholdings,
      ledgerIva: p.s.ledgerIva,
      daysDiff: p.s.daysDiff,
      origin: 'auto',
      explanation: ambiguous
        ? p.s.explanation + ' Requiere revisión: hay varios candidatos equivalentes.'
        : p.s.explanation,
    });
  }

  /* --- 6. Índices y estados finales -------------------------------------- */

  const byDian = new Map<string, DianMatch>();
  const byLedger = new Map<string, DianMatch>();
  for (const m of matches) {
    byDian.set(m.dianId, m);
    for (const id of m.ledgerIds ?? [m.ledgerId]) byLedger.set(id, m);
  }

  const dupLedger = duplicateIds(ledger, (l) => l.thirdPartyId + normalizeRef(l.documentNumber));

  // NITs que sí reportan documentos DIAN (válidos). Un renglón del auxiliar
  // cuyo tercero nunca aparece en el reporte DIAN no es responsabilidad de
  // esta conciliación (nómina, activos fijos, impuestos, etc.) — se marca
  // "fuera de alcance" en vez de inflar "sin soporte DIAN".
  const dianNitSet = new Set<string>();
  for (const d of dian) {
    // Con y sin DV: el auxiliar puede traer el NIT de cualquiera de las dos formas.
    if (!notValid.has(d.id) && d.nit) for (const k of nitIndexKeys(d.nit)) dianNitSet.add(k);
  }

  // Cobertura por partida doble: si una de las dos líneas espejo quedó
  // cruzada contra la DIAN, la otra no debe verse como "sin soporte".
  const groupCoverage = new Map<string, DianMatch>();
  for (const l of ledger) {
    const m = byLedger.get(l.id);
    if (!m) continue;
    const key = ledgerGroupKey(l);
    if (key) groupCoverage.set(key, m);
  }
  // Las demás líneas del comprobante de una factura cruzada (IVA descontable,
  // retenciones, gasto) también quedan soportadas por ese documento DIAN.
  const voucherCoverage = new Map<string, DianMatch>();
  for (const l of ledger) {
    const m = byLedger.get(l.id);
    if (!m) continue;
    for (const v of voucherOf(l) ?? []) voucherCoverage.set(v.id, m);
  }

  // Documentos DIAN por tercero + número (sólo dígitos): enlaza líneas sueltas
  // del auxiliar (autorretención, IVA, una cuenta por cobrar con otro folio
  // interno) con la factura cuyo número llevan, p. ej. FV-25677-BQF → 25677.
  const digitsOf = (x: unknown) => String(x ?? '').replace(/\D/g, '').replace(/^0+/, '');
  const dianByNitNumber = new Map<string, DianTx>();
  for (const d of dian) {
    const num = digitsOf(d.number);
    if (!d.nit || num.length < 3 || notValid.has(d.id)) continue;
    for (const k of nitIndexKeys(d.nit)) dianByNitNumber.set(k + '|' + num, d);
  }
  const linkedDoc = (l: LedgerTx): DianTx | undefined => {
    if (!l.thirdPartyId) return undefined;
    const runs = [l.invoiceNumber, l.documentNumber, l.description]
      .flatMap((x) => String(x ?? '').match(/\d{3,}/g) ?? [])
      .map((x) => x.replace(/^0+/, ''));
    for (const k of nitIndexKeys(l.thirdPartyId)) {
      for (const r of runs) {
        const d = dianByNitNumber.get(k + '|' + r);
        if (d) return d;
      }
    }
    return undefined;
  };
  const ledgerDocLink = new Map<string, string>();
  const ledgerCoverage = new Map<string, string>();

  const dianStatus = new Map<string, DianMatchStatus>();
  const ledgerStatus = new Map<string, DianMatchStatus>();
  const unmatchedDian: string[] = [];
  const unmatchedLedger: string[] = [];

  // Factura y nota crédito que la anula, ninguna de las dos en la
  // contabilidad: se compensan y no requieren registro.
  const creditNoteOf = new Map<string, string>();
  for (const [ncId, inv] of annulsOf) {
    creditNoteOf.set(ncId, inv.id);
    creditNoteOf.set(inv.id, ncId);
  }
  const offset = new Set<string>();
  for (const [ncId, inv] of annulsOf) {
    if (byDian.has(ncId) || byDian.has(inv.id) || ignoredDian.has(ncId) || ignoredDian.has(inv.id)) continue;
    offset.add(ncId);
    offset.add(inv.id);
  }

  for (const d of dian) {
    if (ignoredDian.has(d.id)) {
      dianStatus.set(d.id, 'IGNORADO');
      continue;
    }
    if (notValid.has(d.id)) {
      dianStatus.set(d.id, 'NO_VALIDO');
      continue;
    }
    if (offset.has(d.id)) {
      dianStatus.set(d.id, 'ANULADO_NC');
      continue;
    }
    const m = byDian.get(d.id);
    if (m) {
      dianStatus.set(d.id, m.status);
    } else {
      dianStatus.set(d.id, 'NO_CONCILIADO');
      unmatchedDian.push(d.id);
    }
  }

  for (const l of ledger) {
    if (ignoredLedger.has(l.id)) {
      ledgerStatus.set(l.id, 'IGNORADO');
      continue;
    }
    const m = byLedger.get(l.id);
    if (m) {
      ledgerStatus.set(l.id, m.status);
      continue;
    }
    const sibling = groupCoverage.get(ledgerGroupKey(l)) ?? voucherCoverage.get(l.id);
    if (sibling) {
      ledgerStatus.set(l.id, sibling.status);
      ledgerCoverage.set(l.id, sibling.dianId);
      continue;
    }
    const linked = linkedDoc(l);
    if (linked) {
      ledgerDocLink.set(l.id, linked.id);
      const lm = byDian.get(linked.id);
      // Factura ya cruzada con otra línea: esta línea es parte del mismo documento.
      if (lm) {
        ledgerStatus.set(l.id, lm.status);
        ledgerCoverage.set(l.id, lm.dianId);
        continue;
      }
    }
    const knownVendor = l.thirdPartyId && nitIndexKeys(l.thirdPartyId).some((k) => dianNitSet.has(k));
    if (!knownVendor) {
      ledgerStatus.set(l.id, 'FUERA_DE_ALCANCE');
      continue;
    }
    ledgerStatus.set(l.id, dupLedger.has(l.id) ? 'REVISION' : 'NO_CONCILIADO');
    unmatchedLedger.push(l.id);
  }

  return {
    matches,
    byDian,
    byLedger,
    dianStatus,
    ledgerStatus,
    ledgerDocLink,
    ledgerCoverage,
    creditNoteOf,
    unmatchedDian,
    unmatchedLedger,
    ignoredDian,
    ignoredLedger,
    runAt: new Date(),
    elapsedMs: Math.round(performance.now() - started),
  };
}

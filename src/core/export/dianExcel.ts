/**
 * Reporte cruzado DIAN ↔ contabilidad en Excel.
 *
 * Una fila por documento DIAN (facturas, notas crédito y notas débito) con
 * su registro contable al lado, más una fila por cada registro contable que
 * no está en la DIAN:
 *
 *   Fecha | Tipo | DIAN | Total DIAN | Contabilidad | Total contabilidad | Diferencia | Observación | Observación manual
 *
 * Las notas crédito van en negativo, así los totales quedan netos.
 */

import * as XLSX from 'xlsx';
import type { DianMatch, DianMatchStatus, DianReconciliationResult, DianTx, LedgerTx } from '../types';
import { DIAN_STATUS_LABEL } from '../types';
import { formatNit } from '../normalize/nit';
import { normalizeText } from '../normalize/text';
import { isPaymentLine, isSelfWithholding, isSettlementLine, isTaxLine } from '../reconciliation/dianTaxes';
import { dianDocKind, DOC_KIND_LABEL, kindSign, ledgerDocKind, type DocKind } from '../reconciliation/dianDocKind';
import { dianNoteKey, ledgerNoteKey, type DianNotes, type DianReviewed } from '../reconciliation/dianNotes';
import { applyReviewed } from '../reconciliation/dianReviewed';
import { normalizeRef } from '../normalize/text';

export interface DianCrossRow {
  fecha: Date | null;
  tipo: string;
  dianDoc: string;
  nit: string;
  tercero: string;
  totalDian: number | null;
  ivaDian: number | null;
  contabDoc: string;
  fechaContable: Date | null;
  cuenta: string;
  totalContab: number | null;
  retenciones: number | null;
  diferencia: number | null;
  observacion: string;
  /** Lo que escribió el usuario sobre el documento o sobre sus registros contables. */
  observacionManual: string;
  detalle: string;
  /** Para el resumen. */
  kind: DocKind;
  origen: 'DIAN' | 'CONTABILIDAD';
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function observation(status: string, m: DianMatch | undefined): string {
  if (status === 'CONCILIADO') return m?.withholdings?.length ? 'Conciliado (con retenciones)' : 'Conciliado';
  if (status === 'NO_CONCILIADO') return 'No conciliado';
  return DIAN_STATUS_LABEL[status as keyof typeof DIAN_STATUS_LABEL] ?? status;
}

/** Filas del reporte cruzado (también se usan en pruebas). */
export function buildDianCrossRows(dian: DianTx[], ledger: LedgerTx[], result: DianReconciliationResult, notes: DianNotes = {}, reviewed: DianReviewed = {}): DianCrossRow[] {
  const shown = applyReviewed(dian, ledger, result, reviewed);
  const ledgerById = new Map(ledger.map((l) => [l.id, l]));
  const dianById = new Map(dian.map((d) => [d.id, d]));
  const rows: DianCrossRow[] = [];
  // Período que cubre el reporte DIAN: un registro contable fuera de ese rango
  // no puede estar en el reporte (hay que descargar el período correcto).
  const dianTimes = dian.map((d) => d.issueDate?.getTime()).filter((t): t is number => typeof t === 'number');
  // Meses completos que cubre el reporte (del primer día del primer mes al
  // último día del último mes).
  const minT = dianTimes.length ? new Date(Math.min(...dianTimes)) : null;
  const maxT = dianTimes.length ? new Date(Math.max(...dianTimes)) : null;
  const dianFrom = minT ? new Date(minT.getFullYear(), minT.getMonth(), 1).getTime() : null;
  const dianTo = maxT ? new Date(maxT.getFullYear(), maxT.getMonth() + 1, 0, 23, 59, 59).getTime() : null;
  const nitKey = (n: string | undefined) => {
    const x = String(n ?? '').replace(/\D/g, '');
    return x.length >= 9 ? x.slice(0, 9) : x;
  };
  const ledgerNits = new Set(ledger.map((l) => nitKey(l.thirdPartyId)).filter(Boolean));
  // Documentos DIAN por número (sin prefijo), para detectar NIT distinto.
  const byNumber = new Map<string, DianTx[]>();
  for (const d of dian) {
    for (const k of [normalizeRef(d.number), d.documentKey]) {
      if (k && k.length >= 3) byNumber.set(k, [...(byNumber.get(k) ?? []), d]);
    }
  }
  const sameNumber = (l: LedgerTx): DianTx | undefined => {
    const keys = [l.invoiceNumber, ...(l.description.match(/FACTURA:?\s*([A-Z0-9-]+)/i)?.slice(1) ?? [])]
      .map((x) => normalizeRef(x ?? ''))
      .filter((k) => k.length >= 4);
    for (const k of keys) {
      const hit = byNumber.get(k)?.find((d) => !result.byDian.has(d.id) || d.nit !== l.thirdPartyId);
      if (hit) return hit;
    }
    return undefined;
  };
  // Líneas contables que llevan el número de cada documento DIAN.
  const linkedByDian = new Map<string, LedgerTx[]>();
  for (const [lid, did] of result.ledgerDocLink ?? []) {
    const l = ledgerById.get(lid);
    if (l) linkedByDian.set(did, [...(linkedByDian.get(did) ?? []), l]);
  }
  const fmt = (t: number) => {
    const d = new Date(t);
    return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
  };

  for (const d of dian) {
    const kind = dianDocKind(d);
    const sign = kindSign(kind);
    const status = result.dianStatus.get(d.id) ?? 'NO_CONCILIADO';
    const m = result.byDian.get(d.id);
    const l = m ? ledgerById.get(m.ledgerId) : undefined;
    // Factura con varios conceptos: todas sus líneas, sumadas.
    const groupLines = m ? (m.ledgerIds ?? [m.ledgerId]).map((id) => ledgerById.get(id)).filter((x): x is LedgerTx => !!x) : [];
    const ledgerTotal = m?.ledgerAmount ?? (l ? Math.abs(l.amount) : 0);
    const ret = m?.withholdings?.length ? r2(m.withholdings.reduce((a, w) => a + w.amount, 0)) : null;
    const detail: string[] = [];
    if (groupLines.length > 1) {
      detail.push(
        'Factura con ' + groupLines.length + ' conceptos: ' +
          groupLines.map((x) => lineLabel(x) + ' ' + Math.abs(x.amount).toLocaleString('es-CO') + ' (cuenta ' + x.accountCode + ')').join(' + ') +
          ' = ' + ledgerTotal.toLocaleString('es-CO'),
      );
    }
    if (m?.comparedTo === 'BASE') {
      detail.push('Comparado contra la base sin IVA (' + (d.amount - d.tax).toLocaleString('es-CO') + '): el auxiliar trae las cuentas de ingreso o gasto, no la cuenta por cobrar o por pagar');
    }
    if (m?.withholdings?.length) {
      detail.push(m.withholdings.map((w) => w.label + ' ' + w.amount.toLocaleString('es-CO') + (w.inferred ? ' (deducida)' : '')).join(' + '));
    }
    if (m?.ledgerIva !== undefined && m.ledgerIva !== null && d.tax > 0 && Math.abs(m.ledgerIva - d.tax) > 1) {
      detail.push('IVA contabilizado ' + m.ledgerIva.toLocaleString('es-CO') + ' vs. IVA factura ' + d.tax.toLocaleString('es-CO'));
    }
    for (const code of ['VALOR_DIFERENTE', 'VALOR_APROX', 'POSIBLE_DIGITACION']) {
      const reason = m?.reasons.find((x) => x.code === code);
      if (reason) detail.push(reason.label);
    }
    const cents = m?.reasons.find((x) => x.code === 'VALOR_EXACTO' && /centavos/.test(x.label));
    if (cents) detail.push(cents.label);
    const linked = linkedByDian.get(d.id) ?? [];
    const payments = linked.filter(isPaymentLine);
    const others = linked.filter((x) => !isPaymentLine(x));
    if (!l && payments.length && !others.length) {
      detail.push(
        'No está causada en el auxiliar: sólo aparece el pago (' +
          payments.map((x) => x.documentNumber + ' ' + Math.abs(x.amount).toLocaleString('es-CO')).join(', ') +
          '). Revise si se causó en otro período o falta registrarla',
      );
    } else if (!l && others.length) {
      const desc = others
        .map((x) => lineLabel(x) + ' ' + Math.abs(x.amount).toLocaleString('es-CO') + ' (cuenta ' + x.accountCode + ', ' + x.documentNumber + ')')
        .join(' + ');
      if (others.some(isSettlementLine)) {
        detail.push('En contabilidad está como ' + desc + ', pero el valor no coincide: revise el valor registrado');
      } else {
        detail.push(
          'En contabilidad sólo aparece ' + desc + '. Falta la línea de la cuenta por ' + (others.some(isSelfWithholding) ? 'cobrar (13)' : 'pagar o cobrar') +
            ' de ese comprobante: revise que el auxiliar cargado incluya todas las cuentas',
        );
      }
    } else if (!l && status === 'NO_CONCILIADO') {
      detail.push(
        ledgerNits.has(nitKey(d.nit))
          ? 'No está en la contabilidad: el proveedor tiene otros movimientos en el auxiliar, pero ninguno es esta factura'
          : 'No está en la contabilidad: el NIT no tiene ningún movimiento en el auxiliar (si se pagó por caja menor, tarjeta o reembolso, puede estar registrada a nombre de otro tercero)',
      );
    }
    if (status === 'NO_VALIDO') detail.push('Documento ' + (d.statusRaw || 'no válido') + ' ante la DIAN');
    const pairId = result.creditNoteOf?.get(d.id);
    const pair = pairId ? dianById.get(pairId) : undefined;
    if (pair) {
      const pairName = (pair.prefix ? pair.prefix + ' ' : '') + pair.number;
      if (status === 'ANULADO_NC') {
        detail.push(
          (kind === 'NOTA_CREDITO' ? 'Anula la factura ' : 'Anulada por la nota crédito ') + pairName +
            ' del mismo valor; ninguna de las dos está en la contabilidad, así que no requieren registro',
        );
      } else {
        detail.push(kind === 'NOTA_CREDITO' ? 'Nota crédito de la factura ' + pairName : 'Tiene la nota crédito ' + pairName + ' por el mismo valor');
      }
    }
    const isReviewed = shown.dianStatus.get(d.id) === 'REVISADO';
    if (isReviewed) detail.unshift('Estado del cruce antes de revisar: ' + observation(status, m));
    if (m && m.daysDiff !== null && Math.abs(m.daysDiff) > 0) detail.push(Math.abs(m.daysDiff) + ' día(s) entre la emisión y el registro');

    rows.push({
      fecha: d.issueDate,
      tipo: DOC_KIND_LABEL[kind],
      dianDoc: (d.prefix ? d.prefix + ' ' : '') + d.number,
      nit: formatNit(d.nit),
      tercero: d.thirdPartyName,
      totalDian: r2(sign * d.amount),
      ivaDian: d.tax ? r2(sign * d.tax) : null,
      contabDoc: l ? [l.documentNumber, l.invoiceNumber].filter(Boolean).join(' · ') || l.description : '',
      fechaContable: l?.date ?? null,
      cuenta: groupLines.length > 1 ? [...new Set(groupLines.map((x) => x.accountCode))].join(', ') : l?.accountCode ?? '',
      totalContab: l ? r2(sign * ledgerTotal) : null,
      retenciones: ret !== null ? r2(sign * ret) : null,
      diferencia: l ? r2(sign * (m?.amountDiff ?? 0)) : r2(sign * d.amount),
      observacion: isReviewed ? 'Revisado' : observation(status, m),
      observacionManual: [...new Set([notes[dianNoteKey(d)], ...groupLines.map((x) => notes[ledgerNoteKey(x)])].filter(Boolean))].join(' · '),
      detalle: detail.join(' · '),
      kind,
      origen: 'DIAN',
    });
  }

  // Registros contables sin documento DIAN. Las líneas de IVA/retención del
  // comprobante de una factura cruzada ya están cubiertas (estado CONCILIADO).
  // ¿El reporte DIAN trae compras, ventas o ambas? Se infiere de lo que cruzó:
  // si ninguna venta (13/41) cruzó, el reporte es de documentos recibidos y las
  // ventas del auxiliar no tienen con qué compararse (y viceversa).
  const sideOf = (l: LedgerTx): 'VENTA' | 'COMPRA' | null => {
    const a = String(l.accountCode ?? '').replace(/\D/g, '');
    if (/^(13|4)/.test(a)) return 'VENTA';
    if (/^(22|23|28|1[4-7]|5|6|7)/.test(a)) return 'COMPRA';
    return null;
  };
  const voucherKey = (l: LedgerTx) => normalizeRef(l.documentNumber) || l.id;
  const vouchersWithSettlement = new Set<string>();
  for (const l of ledger) {
    if (String(l.accountCode ?? '').trim() && isSettlementLine(l) && !/^(21|24|25|26)/.test(String(l.accountCode))) {
      vouchersWithSettlement.add(voucherKey(l));
    }
  }
  const sides = new Set<string>();
  for (const m of result.byLedger.values()) {
    const l = ledgerById.get(m.ledgerId);
    const side = l && sideOf(l);
    if (side) sides.add(side);
  }

  for (const l of ledger) {
    if (result.byLedger.has(l.id)) continue;
    // Gasto, IVA o retención de un comprobante cuya factura ya cruzó (aunque
    // quede en revisión o con diferencia): se ve en la fila de esa factura.
    if (result.ledgerCoverage?.has(l.id)) continue;
    const status = result.ledgerStatus.get(l.id) ?? 'NO_CONCILIADO';
    if (status === 'CONCILIADO') continue;
    if (!isInvoiceRegistration(l, vouchersWithSettlement.has(voucherKey(l)), vouchersWithSettlement.size > 0)) continue;
    const side = sideOf(l);
    if (side && sides.size && !sides.has(side)) continue;
    // Tercero que no aparece en el reporte DIAN: sólo se lista si el registro
    // es claramente una factura o nota (no pagos, cruces ni ajustes).
    const lk = ledgerDocKind(l);
    if (status === 'FUERA_DE_ALCANCE' && !lk) continue;
    // Línea de impuesto que ya quedó explicada en la fila del documento DIAN.
    if (result.ledgerDocLink?.has(l.id) && !isSettlementLine(l)) continue;
    const kind = lk ?? 'FACTURA';
    const sign = kindSign(kind);
    const similar = sameNumber(l);
    const operation = similar ? null : operationOf(l);
    rows.push({
      fecha: l.date,
      tipo: DOC_KIND_LABEL[kind],
      dianDoc: '',
      nit: formatNit(l.thirdPartyId),
      tercero: l.thirdPartyName,
      totalDian: null,
      ivaDian: null,
      contabDoc: [l.documentNumber, l.invoiceNumber].filter(Boolean).join(' · ') || l.description,
      fechaContable: l.date,
      cuenta: l.accountCode,
      totalContab: r2(sign * Math.abs(l.amount)),
      retenciones: null,
      diferencia: r2(-sign * Math.abs(l.amount)),
      observacion: shown.ledgerStatus.get(l.id) === 'REVISADO' ? 'Revisado' : status === 'IGNORADO' ? 'Ignorado' : operation ? 'Pago a terceros (DO)' : 'No conciliado',
      observacionManual: notes[ledgerNoteKey(l)] ?? '',
      detalle: operation
        ? 'Gasto de la operación DO ' + operation + ' por cuenta del cliente: la factura suele ir a nombre del importador, por eso no aparece en el reporte DIAN de la agencia' +
          (l.description ? ' · ' + l.description : '')
        : ledgerMissingReason(l, status, dianFrom, dianTo, fmt, similar),
      kind,
      origen: 'CONTABILIDAD',
    });
  }

  rows.sort(
    (a, b) =>
      (a.fecha?.getTime() ?? 0) - (b.fecha?.getTime() ?? 0) ||
      normalizeRef(a.dianDoc || a.contabDoc).localeCompare(normalizeRef(b.dianDoc || b.contabDoc)),
  );
  return rows;
}

/**
 * Por qué un registro contable no tiene documento DIAN, con lo que hay que
 * revisar en cada caso.
 */
function ledgerMissingReason(
  l: LedgerTx,
  status: string,
  from: number | null,
  to: number | null,
  fmt: (t: number) => string,
  similar?: DianTx,
): string {
  const parts: string[] = ['No está en la DIAN'];
  if (!isSettlementLine(l)) {
    parts.push(
      'es una línea de ' + lineLabel(l).toLowerCase() + ' del comprobante ' + l.documentNumber +
        ', no una factura: la factura es la línea de la cuenta por pagar o cobrar de ese comprobante (revise que esté en el auxiliar cargado)',
    );
  }
  if (similar) {
    parts.push(
      'En la DIAN hay un documento con ese número (' + (similar.prefix ? similar.prefix + ' ' : '') + similar.number + ') a nombre de ' +
        (similar.thirdPartyName || 'otro tercero') + ' (NIT ' + formatNit(similar.nit) + '): revise el NIT o el número registrado',
    );
  }
  const t = l.date?.getTime();
  // Un día de margen: el reporte va por fecha de emisión y el registro puede ir después.
  if (t !== undefined && from !== null && to !== null && (t < from || t > to)) {
    parts.push('fecha fuera del período del reporte DIAN (' + fmt(from) + ' a ' + fmt(to) + '): descargue el reporte de ese período');
  } else if (status === 'FUERA_DE_ALCANCE') {
    parts.push(
      'el tercero no aparece en el reporte DIAN. Si es persona no obligada a facturar, el soporte es un documento soporte que emite Asercol ' +
        '(sale en el reporte de documentos EMITIDOS, no en el de recibidos). Si es factura electrónica, verifique el NIT y que el proveedor la haya transmitido',
    );
  } else {
    parts.push('el tercero tiene documentos en el reporte DIAN, pero ninguno coincide con este registro: revise número y valor de la factura');
  }
  const inv = (l.invoiceNumber || '').trim();
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(inv)) parts.push('El número de factura registrado (' + inv + ') es una fecha');
  if (l.description) parts.push(l.description);
  return parts.join(' · ');
}

/**
 * ¿La línea registra una factura o nota (lo que debería tener documento DIAN)?
 * Con cuentas PUC: sólo la cuenta por pagar / por cobrar, por el lado de la
 * causación (crédito a la 22, débito a la 13) o una nota crédito. Quedan fuera
 * pagos y notas bancarias ("PAGO FACTURA …"), gastos, IVA y retenciones del
 * mismo comprobante, nómina, provisiones e ingresos.
 */
export function isInvoiceRegistration(l: LedgerTx, voucherHasSettlement = true, ledgerHasSettlement = true): boolean {
  const a = String(l.accountCode ?? '').replace(/\D/g, '');
  const desc = normalizeText(l.description);
  if (/^(PAGO|ABONO|CRUCE|CANCELA|ANTICIPO|LEGALIZA|TRASLADO|RECAUDO|CONSIGNA)/.test(desc)) return false;
  if (!a) return true; // auxiliar sin cuentas: no se puede descartar
  if (!isSettlementLine(l)) {
    // Comprobante sin cuenta por cobrar en el auxiliar cargado: la factura de
    // venta se ve por el ingreso (crédito a la 4). Si el auxiliar no trae
    // ninguna cuenta por pagar/cobrar, el gasto (débito a 5/6/7/1x) es la factura.
    if (isTaxLine(l)) return false;
    if (!voucherHasSettlement && /^4/.test(a)) return l.credit > l.debit || ledgerDocKind(l) === 'NOTA_CREDITO';
    if (!ledgerHasSettlement && /^(5|6|7|14|15|17)/.test(a)) return l.debit > l.credit || ledgerDocKind(l) === 'NOTA_CREDITO';
    return false;
  }
  if (/^(25|26|21|24)/.test(a)) return false;
  const kind = ledgerDocKind(l);
  if (kind === 'NOTA_CREDITO') return true;
  if (/^13/.test(a)) return l.debit > l.credit;
  return l.credit > l.debit;
}

/**
 * Todo lo que tiene observación o marca de revisado, incluidos los registros contables
 * que no salen en la hoja del cruce (gastos, IVA, pagos…).
 */
export function buildDianNoteRows(dian: DianTx[], ledger: LedgerTx[], result: DianReconciliationResult, notes: DianNotes) {
  const row = (
    origen: string, fecha: Date | null, kind: DocKind | null, documento: string, nit: string, tercero: string,
    valor: number, status: DianMatchStatus | undefined, nota: string,
  ) => ({
    Origen: origen,
    Fecha: fecha,
    Tipo: kind ? DOC_KIND_LABEL[kind] : 'Registro',
    Documento: documento,
    NIT: formatNit(nit),
    Tercero: tercero,
    Valor: r2(kindSign(kind) * Math.abs(valor)),
    Estado: DIAN_STATUS_LABEL[status ?? 'NO_CONCILIADO'],
    Observación: nota,
  });
  return [
    ...dian.flatMap((d) => {
      const note = notes[dianNoteKey(d)] ?? '';
      const doc = (d.prefix ? d.prefix + ' ' : '') + d.number;
      return note || result.dianStatus.get(d.id) === 'REVISADO' ? [row('DIAN', d.issueDate, dianDocKind(d), doc, d.nit, d.thirdPartyName, d.amount, result.dianStatus.get(d.id), note)] : [];
    }),
    ...ledger.flatMap((l) => {
      const note = notes[ledgerNoteKey(l)] ?? '';
      const doc = [l.documentNumber, l.invoiceNumber].filter(Boolean).join(' · ') || l.description;
      return note || result.ledgerStatus.get(l.id) === 'REVISADO' ? [row('Contabilidad', l.date, ledgerDocKind(l), doc, l.thirdPartyId, l.thirdPartyName, l.amount, result.ledgerStatus.get(l.id), note)] : [];
    }),
  ];
}

/** Número de DO (operación aduanera del cliente) del registro, si lo trae. */
function operationOf(l: LedgerTx): string | null {
  const m = String(l.description ?? '').match(/\bDO\s*:?\s*([A-Z0-9-]{4,})/i);
  return m && !/^null$/i.test(m[1]) ? m[1] : null;
}

/** Nombre de la línea contable para los mensajes. */
function lineLabel(l: LedgerTx): string {
  if (isSelfWithholding(l)) return 'Autorretención';
  const a = String(l.accountCode ?? '');
  if (/^2408/.test(a)) return 'IVA';
  if (/^2365|^135515/.test(a)) return 'Retención en la fuente';
  if (/^2367|^135517/.test(a)) return 'Retención de IVA';
  if (/^2368|^135518/.test(a)) return 'Retención de ICA';
  return 'Registro';
}

const MONEY = '#,##0;(#,##0);-';
const DATE = 'dd/mm/yyyy';

export function exportDianCross(
  dian: DianTx[],
  ledger: LedgerTx[],
  result: DianReconciliationResult,
  meta: { dianFile: string; ledgerFile: string },
  notes: DianNotes = {},
  reviewed: DianReviewed = {},
  fileName?: string,
): string {
  const rows = buildDianCrossRows(dian, ledger, result, notes, reviewed);
  const wb = XLSX.utils.book_new();

  /* --- Hoja 1: cruce --- */
  const header = [
    'Fecha', 'Tipo', 'DIAN', 'NIT', 'Tercero', 'Total DIAN', 'IVA DIAN', 'Contabilidad', 'Fecha contable', 'Cuenta',
    'Total contabilidad', 'Retenciones', 'Diferencia', 'Observación', 'Observación manual', 'Detalle',
  ];
  const aoa: unknown[][] = [header];
  for (const r of rows) {
    aoa.push([
      r.fecha, r.tipo, r.dianDoc, r.nit, r.tercero, r.totalDian, r.ivaDian, r.contabDoc, r.fechaContable, r.cuenta,
      r.totalContab, r.retenciones, r.diferencia, r.observacion, r.observacionManual, r.detalle,
    ]);
  }
  const n = rows.length;
  // Totales con fórmula: se recalculan si se filtra o edita el archivo.
  aoa.push([]);
  aoa.push(['TOTAL', '', '', '', '', { f: `SUBTOTAL(9,F2:F${n + 1})` }, { f: `SUBTOTAL(9,G2:G${n + 1})` }, '', '', '',
    { f: `SUBTOTAL(9,K2:K${n + 1})` }, { f: `SUBTOTAL(9,L2:L${n + 1})` }, { f: `SUBTOTAL(9,M2:M${n + 1})` }, '', '', 'Suma de las filas visibles (respeta los filtros)']);
  const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true });
  const moneyCols = [5, 6, 10, 11, 12];
  const dateCols = [0, 8];
  for (let r = 1; r < aoa.length; r++) {
    for (const c of moneyCols) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (cell) cell.z = MONEY;
    }
    for (const c of dateCols) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (cell && cell.t === 'd') cell.z = DATE;
    }
  }
  ws['!cols'] = [12, 14, 16, 15, 34, 15, 13, 24, 13, 11, 17, 13, 14, 26, 34, 60].map((wch) => ({ wch }));
  ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: n, c: header.length - 1 } }) };
  XLSX.utils.book_append_sheet(wb, ws, 'Cruce DIAN vs contabilidad');

  /* --- Hoja 2: resumen por tipo y observación --- */
  const kinds: DocKind[] = ['FACTURA', 'NOTA_CREDITO', 'NOTA_DEBITO', 'DOC_SOPORTE', 'OTRO'];
  const obs = [...new Set(rows.map((r) => r.observacion))];
  const res: unknown[][] = [
    ['RESUMEN DEL CRUCE DIAN vs. CONTABILIDAD'],
    ['Reporte DIAN: ' + meta.dianFile + ' · Auxiliar: ' + meta.ledgerFile],
    [],
    ['Tipo', 'Observación', 'Documentos', 'Total DIAN', 'Total contabilidad', 'Diferencia'],
  ];
  for (const k of kinds) {
    for (const o of obs) {
      const sel = rows.filter((r) => r.kind === k && r.observacion === o);
      if (!sel.length) continue;
      const sum = (f: (r: DianCrossRow) => number | null) => r2(sel.reduce((a, r) => a + (f(r) ?? 0), 0));
      res.push([DOC_KIND_LABEL[k], o, sel.length, sum((r) => r.totalDian), sum((r) => r.totalContab), sum((r) => r.diferencia)]);
    }
  }
  const all = (f: (r: DianCrossRow) => number | null) => r2(rows.reduce((a, r) => a + (f(r) ?? 0), 0));
  res.push([]);
  res.push(['TOTAL NETO', '', rows.length, all((r) => r.totalDian), all((r) => r.totalContab), all((r) => r.diferencia)]);
  res.push([]);
  res.push(['Las notas crédito restan (valores negativos). "Diferencia" = DIAN − contabilidad, después de retenciones.']);
  const ws2 = XLSX.utils.aoa_to_sheet(res);
  for (let r = 4; r < res.length; r++) {
    for (const c of [3, 4, 5]) {
      const cell = ws2[XLSX.utils.encode_cell({ r, c })];
      if (cell && typeof cell.v === 'number') cell.z = MONEY;
    }
  }
  ws2['!cols'] = [18, 30, 12, 18, 20, 16].map((wch) => ({ wch }));
  XLSX.utils.book_append_sheet(wb, ws2, 'Resumen');

  /* --- Hoja 3: observaciones y marcas de revisado del usuario --- */
  const noted = buildDianNoteRows(dian, ledger, applyReviewed(dian, ledger, result, reviewed), notes);
  if (noted.length) {
    const ws3 = XLSX.utils.json_to_sheet(noted, { cellDates: true });
    for (let r = 1; r <= noted.length; r++) {
      const date = ws3[XLSX.utils.encode_cell({ r, c: 1 })];
      if (date && date.t === 'd') date.z = DATE;
      const value = ws3[XLSX.utils.encode_cell({ r, c: 6 })];
      if (value) value.z = MONEY;
    }
    ws3['!cols'] = [14, 12, 14, 24, 15, 34, 15, 26, 44].map((wch) => ({ wch }));
    ws3['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: noted.length, c: 8 } }) };
    XLSX.utils.book_append_sheet(wb, ws3, 'Observaciones');
  }

  const d = new Date();
  const name =
    fileName ??
    'Cruce_DIAN_contabilidad_' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '.xlsx';
  XLSX.writeFile(wb, name, { compression: true, cellDates: true });
  return name;
}

/**
 * Reporte cruzado DIAN ↔ contabilidad en Excel.
 *
 * Una fila por documento DIAN (facturas, notas crédito y notas débito) con
 * su registro contable al lado, más una fila por cada registro contable que
 * no está en la DIAN:
 *
 *   Fecha | Tipo | DIAN | Total DIAN | Contabilidad | Total contabilidad | Diferencia | Observación
 *
 * Las notas crédito van en negativo, así los totales quedan netos.
 */

import * as XLSX from 'xlsx';
import type { DianMatch, DianReconciliationResult, DianTx, LedgerTx } from '../types';
import { DIAN_STATUS_LABEL } from '../types';
import { formatNit } from '../normalize/nit';
import { dianDocKind, DOC_KIND_LABEL, kindSign, ledgerDocKind, type DocKind } from '../reconciliation/dianDocKind';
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
export function buildDianCrossRows(dian: DianTx[], ledger: LedgerTx[], result: DianReconciliationResult): DianCrossRow[] {
  const ledgerById = new Map(ledger.map((l) => [l.id, l]));
  const rows: DianCrossRow[] = [];

  for (const d of dian) {
    const kind = dianDocKind(d);
    const sign = kindSign(kind);
    const status = result.dianStatus.get(d.id) ?? 'NO_CONCILIADO';
    const m = result.byDian.get(d.id);
    const l = m ? ledgerById.get(m.ledgerId) : undefined;
    const ret = m?.withholdings?.length ? r2(m.withholdings.reduce((a, w) => a + w.amount, 0)) : null;
    const detail: string[] = [];
    if (m?.withholdings?.length) {
      detail.push(m.withholdings.map((w) => w.label + ' ' + w.amount.toLocaleString('es-CO') + (w.inferred ? ' (deducida)' : '')).join(' + '));
    }
    if (m?.ledgerIva !== undefined && m.ledgerIva !== null && d.tax > 0 && Math.abs(m.ledgerIva - d.tax) > 1) {
      detail.push('IVA contabilizado ' + m.ledgerIva.toLocaleString('es-CO') + ' vs. IVA factura ' + d.tax.toLocaleString('es-CO'));
    }
    if (!l && status === 'NO_CONCILIADO') detail.push('No está en la contabilidad');
    if (status === 'NO_VALIDO') detail.push('Documento ' + (d.statusRaw || 'no válido') + ' ante la DIAN');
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
      cuenta: l?.accountCode ?? '',
      totalContab: l ? r2(sign * Math.abs(l.amount)) : null,
      retenciones: ret !== null ? r2(sign * ret) : null,
      diferencia: l ? r2(sign * (m?.amountDiff ?? 0)) : r2(sign * d.amount),
      observacion: observation(status, m),
      detalle: detail.join(' · '),
      kind,
      origen: 'DIAN',
    });
  }

  // Registros contables sin documento DIAN. Las líneas de IVA/retención del
  // comprobante de una factura cruzada ya están cubiertas (estado CONCILIADO).
  for (const l of ledger) {
    if (result.byLedger.has(l.id)) continue;
    const status = result.ledgerStatus.get(l.id) ?? 'NO_CONCILIADO';
    if (status === 'CONCILIADO') continue;
    // Tercero que no aparece en el reporte DIAN: sólo se lista si el registro
    // es claramente una factura o nota (no pagos, cruces ni ajustes).
    const lk = ledgerDocKind(l);
    if (status === 'FUERA_DE_ALCANCE' && !lk) continue;
    const kind = lk ?? 'FACTURA';
    const sign = kindSign(kind);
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
      observacion: status === 'IGNORADO' ? 'Ignorado' : 'No conciliado',
      detalle:
        (status === 'FUERA_DE_ALCANCE' ? 'No está en la DIAN (el tercero no tiene documentos en el reporte)' : 'No está en la DIAN') +
        (l.description ? ' · ' + l.description : ''),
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

const MONEY = '#,##0;(#,##0);-';
const DATE = 'dd/mm/yyyy';

export function exportDianCross(
  dian: DianTx[],
  ledger: LedgerTx[],
  result: DianReconciliationResult,
  meta: { dianFile: string; ledgerFile: string },
  fileName?: string,
): string {
  const rows = buildDianCrossRows(dian, ledger, result);
  const wb = XLSX.utils.book_new();

  /* --- Hoja 1: cruce --- */
  const header = [
    'Fecha', 'Tipo', 'DIAN', 'NIT', 'Tercero', 'Total DIAN', 'IVA DIAN', 'Contabilidad', 'Fecha contable', 'Cuenta',
    'Total contabilidad', 'Retenciones', 'Diferencia', 'Observación', 'Detalle',
  ];
  const aoa: unknown[][] = [header];
  for (const r of rows) {
    aoa.push([
      r.fecha, r.tipo, r.dianDoc, r.nit, r.tercero, r.totalDian, r.ivaDian, r.contabDoc, r.fechaContable, r.cuenta,
      r.totalContab, r.retenciones, r.diferencia, r.observacion, r.detalle,
    ]);
  }
  const n = rows.length;
  // Totales con fórmula: se recalculan si se filtra o edita el archivo.
  aoa.push([]);
  aoa.push(['TOTAL', '', '', '', '', { f: `SUBTOTAL(9,F2:F${n + 1})` }, { f: `SUBTOTAL(9,G2:G${n + 1})` }, '', '', '',
    { f: `SUBTOTAL(9,K2:K${n + 1})` }, { f: `SUBTOTAL(9,L2:L${n + 1})` }, { f: `SUBTOTAL(9,M2:M${n + 1})` }, '', 'Suma de las filas visibles (respeta los filtros)']);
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
  ws['!cols'] = [12, 14, 16, 15, 34, 15, 13, 24, 13, 11, 17, 13, 14, 26, 60].map((wch) => ({ wch }));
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

  const d = new Date();
  const name =
    fileName ??
    'Cruce_DIAN_contabilidad_' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '.xlsx';
  XLSX.writeFile(wb, name, { compression: true, cellDates: true });
  return name;
}

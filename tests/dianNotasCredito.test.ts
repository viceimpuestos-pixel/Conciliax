/**
 * Notas crédito (dic. 2026): una nota crédito que anula una factura del mismo
 * tercero y valor se cruza con el registro contable que lleva el número de la
 * factura, y si ninguna de las dos está en la contabilidad se compensan.
 */
import { describe, it, expect } from 'vitest';
import { detectMapping } from '../src/core/parsing/columnMap';
import { buildDianDataset, buildLedgerDataset } from '../src/core/parsing/buildDataset';
import { reconcileDian, DEFAULT_DIAN_CONFIG } from '../src/core/reconciliation/dianEngine';
import { buildDianCrossRows } from '../src/core/export/dianExcel';
import type { RawSheet } from '../src/core/types';

const sheet = (headers: string[], rows: unknown[][]): RawSheet => ({
  fileName: 'x.xlsx', sheetName: 'h', sheetNames: ['h'], headerRowIndex: 0, headers, rows, totalRows: rows.length,
});

const DIAN_H = ['TIPO DE DOCUMENTO', 'NIT EMISOR', 'NOMBRE EMISOR', 'PREFIJO', 'FOLIO', 'FECHA EMISION', 'TOTAL', 'IVA'];
const LEDGER_H = ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'NUMERO FACTURA', 'DESCRIPCION', 'DEBITO', 'CREDITO'];

function run(dianRows: unknown[][], ledgerRows: unknown[][]) {
  const ds = sheet(DIAN_H, dianRows);
  const ls = sheet(LEDGER_H, ledgerRows);
  const dian = buildDianDataset(ds, detectMapping(ds, 'dian').mapping);
  const ledger = buildLedgerDataset(ls, detectMapping(ls, 'ledger').mapping, { ledgerSign: 'credito-ingreso' });
  const result = reconcileDian({ dian: dian.rows, ledger: ledger.rows, config: DEFAULT_DIAN_CONFIG });
  const doc = (num: string) => dian.rows.find((d) => d.number === num)!;
  const status = (num: string) => result.dianStatus.get(doc(num).id);
  const match = (num: string) => result.byDian.get(doc(num).id);
  return { dian, ledger, result, status, match, rows: () => buildDianCrossRows(dian.rows, ledger.rows, result) };
}

const FEV163 = ['Factura electrónica', '73072511', 'TRANSPORTES UNO', 'FEV', '163', '11/11/2026', 250000, 0];
const NC216 = ['Nota de crédito electrónica', '73072511', 'TRANSPORTES UNO', 'NC', '216', '12/11/2026', 250000, 0];

describe('notas crédito que anulan una factura', () => {
  it('se cruza con el registro contable que lleva el número de la factura anulada', () => {
    const r = run([FEV163, NC216], [
      ['11/11/2026', '22050505', '73072511', 'TRANSPORTES UNO', 'FC-1001-0', 'FEV 163', 'CUENTA POR PAGAR', 0, 250000],
      ['11/11/2026', '51359503', '73072511', 'TRANSPORTES UNO', 'FC-1001-0', 'FEV 163', 'TRANSPORTE', 250000, 0],
      ['12/11/2026', '22050505', '73072511', 'TRANSPORTES UNO', 'NC-2001-0', 'FEV 163', 'ANULA FEV 163', 250000, 0],
      ['12/11/2026', '51359503', '73072511', 'TRANSPORTES UNO', 'NC-2001-0', '', 'ANULACION SERVICIO', 0, 250000],
    ]);
    expect(r.status('163')).toBe('CONCILIADO');
    expect(r.status('216')).toBe('CONCILIADO');
    expect(r.match('216')!.reasons.some((x) => x.code === 'DOCUMENTO_NC')).toBe(true);
    for (const l of r.ledger.rows) expect(r.result.ledgerStatus.get(l.id)).toBe('CONCILIADO');
  });

  it('factura y nota crédito sin registro contable se compensan', () => {
    const r = run(
      [
        ['Factura electrónica', '901075358', 'GRUPO DOS SAS', 'FEJV', '18377', '17/11/2026', 183500, 0],
        ['Nota de crédito electrónica', '901075358', 'GRUPO DOS SAS', 'NCPJ', '127', '17/11/2026', 183500, 0],
        ['Factura electrónica', '901075358', 'GRUPO DOS SAS', 'FEJV', '18385', '17/11/2026', 129000, 0],
      ],
      [['18/11/2026', '22050505', '901075358', 'GRUPO DOS SAS', 'FC-3001-0', 'FEJV18385', 'CUENTA POR PAGAR', 0, 129000]],
    );
    expect(r.status('18377')).toBe('ANULADO_NC');
    expect(r.status('127')).toBe('ANULADO_NC');
    expect(r.status('18385')).toBe('CONCILIADO');
    expect(r.result.unmatchedDian).toHaveLength(0);
    const row = r.rows().find((x) => x.dianDoc === 'FEJV 18377')!;
    expect(row.detalle).toContain('Anulada por la nota crédito NCPJ 127');
  });

  it('una nota crédito anterior a la factura no la anula', () => {
    const r = run(
      [
        ['Nota de crédito electrónica', '860038299', 'SEGUROS TRES', 'NCSM', '7569', '19/11/2026', 246050, 0],
        ['Factura electrónica', '860038299', 'SEGUROS TRES', 'SMSC', '73638', '26/11/2026', 246050, 0],
      ],
      [['26/11/2026', '22050505', '860038299', 'SEGUROS TRES', 'FC-4001-0', 'SMSC - 70000', 'CUENTA POR PAGAR', 0, 99000]],
    );
    expect(r.status('7569')).toBe('NO_CONCILIADO');
    expect(r.status('73638')).toBe('NO_CONCILIADO');
  });

  it('una nota crédito por otro valor no anula la factura', () => {
    const r = run(
      [FEV163, ['Nota de crédito electrónica', '73072511', 'TRANSPORTES UNO', 'NC', '217', '12/11/2026', 50000, 0]],
      [],
    );
    expect(r.status('163')).toBe('NO_CONCILIADO');
    expect(r.status('217')).toBe('NO_CONCILIADO');
  });
  it('IVA con diferencia de redondeo de pocos pesos no es diferencia de valor', () => {
    const r = run(
      [['Factura electrónica', '900059238', 'SUPERMERCADO SAS', '10FT', '142335737', '18/11/2026', 217977, 20927.93]],
      [
        ['23/11/2026', '22050505', '900059238', 'SUPERMERCADO SAS', 'FC-5001-0', '10FT-', 'CUENTA POR PAGAR, FACTURA: 10FT-142335737', 0, 217977],
        ['23/11/2026', '24080201', '900059238', 'SUPERMERCADO SAS', 'FC-5001-0', '', 'IVA DESCONTABLE POR COMPRAS', 20929, 0],
        ['23/11/2026', '51952501', '900059238', 'SUPERMERCADO SAS', 'FC-5001-0', '10FT-', 'ELEMENTOS DE ASEO', 197048, 0],
      ],
    );
    expect(r.status('142335737')).toBe('CONCILIADO');
  });
  it('nota crédito con el número partido en la descripción ("No. 2- 2438")', () => {
    const r = run(
      [['Nota de crédito electrónica', '901085534', 'PUERTO UNO SAS', '', 'NC22438', '18/12/2026', 647900, 0]],
      [['19/12/2026', '61453518', '901085534', 'PUERTO UNO SAS', 'NC-50506-0', '', 'SE APLICA NOTA CREDITO No. 2- 2438', 0, 647900]],
    );
    expect(r.status('NC22438')).toBe('CONCILIADO');
  });
});

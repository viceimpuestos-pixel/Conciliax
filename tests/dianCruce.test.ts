/**
 * Reporte cruzado DIAN ↔ contabilidad y notas crédito.
 */
import { describe, it, expect } from 'vitest';
import { detectMapping } from '../src/core/parsing/columnMap';
import { buildDianDataset, buildLedgerDataset } from '../src/core/parsing/buildDataset';
import { reconcileDian, DEFAULT_DIAN_CONFIG } from '../src/core/reconciliation/dianEngine';
import { buildDianCrossRows } from '../src/core/export/dianExcel';
import { dianDocKind } from '../src/core/reconciliation/dianDocKind';
import type { RawSheet } from '../src/core/types';

const sheet = (headers: string[], rows: unknown[][]): RawSheet => ({
  fileName: 'x.xlsx', sheetName: 'h', sheetNames: ['h'], headerRowIndex: 0, headers, rows, totalRows: rows.length,
});

function build(dianRows: unknown[][], ledgerRows: unknown[][]) {
  const ds = sheet(['TIPO DE DOCUMENTO', 'NIT RECEPTOR', 'NOMBRE RECEPTOR', 'PREFIJO', 'FOLIO', 'FECHA EMISION', 'TOTAL', 'IVA'], dianRows);
  const ls = sheet(['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'DESCRIPCION', 'DEBITO', 'CREDITO'], ledgerRows);
  const dian = buildDianDataset(ds, detectMapping(ds, 'dian').mapping);
  const ledger = buildLedgerDataset(ls, detectMapping(ls, 'ledger').mapping, { ledgerSign: 'credito-ingreso' });
  const result = reconcileDian({ dian: dian.rows, ledger: ledger.rows, config: DEFAULT_DIAN_CONFIG });
  return { dian, ledger, result };
}

describe('reporte cruzado DIAN vs. contabilidad', () => {
  const { dian, ledger, result } = build(
    [
      ['Factura electrónica', '900111222', 'CLIENTE UNO SAS', 'FVE', '01', '01/10/2026', 10000, 1597],
      ['Factura electrónica', '900111222', 'CLIENTE UNO SAS', 'FVE', '02', '01/10/2026', 10000, 1597],
      ['Factura electrónica', '900333444', 'CLIENTE DOS SAS', 'FVE', '03', '01/10/2026', 10000, 1597],
      ['Nota Crédito electrónica', '900333444', 'CLIENTE DOS SAS', 'NCE', '7', '05/10/2026', 10000, 1597],
    ],
    [
      ['01/10/2026', '41450501', '900111222', 'CLIENTE UNO SAS', 'FVE01', 'FACTURA FVE01', 0, 10000],
      ['01/10/2026', '41450501', '900333444', 'CLIENTE DOS SAS', 'FVE03', 'FACTURA FVE03', 0, 10000],
      ['05/10/2026', '41750501', '900333444', 'CLIENTE DOS SAS', 'NCE7', 'NOTA CREDITO NCE7 A FACTURA FVE03', 10000, 0],
      ['20/10/2026', '41450501', '900555666', 'CLIENTE TRES SAS', 'FVE09', 'FACTURA FVE09', 0, 5000],
    ],
  );
  const rows = buildDianCrossRows(dian.rows, ledger.rows, result);

  it('una fila por documento DIAN con su registro contable al lado', () => {
    const byDoc = Object.fromEntries(rows.filter((r) => r.dianDoc).map((r) => [r.dianDoc, r]));
    expect(byDoc['FVE 01']).toMatchObject({ totalDian: 10000, contabDoc: 'FVE01', totalContab: 10000, diferencia: 0, observacion: 'Conciliado' });
    expect(byDoc['FVE 02']).toMatchObject({ totalDian: 10000, contabDoc: '', totalContab: null, observacion: 'No conciliado' });
    expect(byDoc['FVE 03']).toMatchObject({ contabDoc: 'FVE03', observacion: 'Conciliado' });
  });

  it('las notas crédito aparecen, en negativo, cruzadas con su registro', () => {
    const nc = rows.find((r) => r.dianDoc === 'NCE 7')!;
    expect(nc.tipo).toBe('Nota crédito');
    expect(nc).toMatchObject({ totalDian: -10000, totalContab: -10000, contabDoc: 'NCE7', observacion: 'Conciliado' });
  });

  it('los registros contables sin documento DIAN también salen', () => {
    const extra = rows.find((r) => r.contabDoc === 'FVE09')!;
    expect(extra).toMatchObject({ dianDoc: '', totalDian: null, totalContab: 5000, observacion: 'No conciliado' });
    expect(extra.detalle).toContain('No está en la DIAN');
  });

  it('ordena por fecha', () => {
    const times = rows.map((r) => r.fecha?.getTime() ?? 0);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });
});

describe('notas crédito en el motor', () => {
  it('reconoce el tipo por la columna o por el prefijo', () => {
    const base = { id: 'x', rowIndex: 1, nit: '1', nitRaw: '1', thirdPartyName: '', number: '1', documentKey: '', cufe: '', issueDate: null, validationDate: null, amount: 1, tax: 0, status: 'VALIDADO' as const, statusRaw: '', raw: {} };
    expect(dianDocKind({ ...base, documentType: 'Nota Crédito electrónica', prefix: 'X' })).toBe('NOTA_CREDITO');
    expect(dianDocKind({ ...base, documentType: '', prefix: 'NC' })).toBe('NOTA_CREDITO');
    expect(dianDocKind({ ...base, documentType: 'Factura electrónica', prefix: 'FVE' })).toBe('FACTURA');
  });

  it('una nota crédito no se cruza con una factura del mismo valor y tercero', () => {
    const { dian, result } = build(
      [['Nota Crédito electrónica', '900333444', 'CLIENTE DOS SAS', 'NCE', '8', '05/10/2026', 10000, 0]],
      [['05/10/2026', '41450501', '900333444', 'CLIENTE DOS SAS', 'FVE04', 'FACTURA FVE04', 0, 10000]],
    );
    expect(result.byDian.has(dian.rows[0].id)).toBe(false);
  });
});

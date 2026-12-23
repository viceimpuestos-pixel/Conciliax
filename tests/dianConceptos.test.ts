/**
 * Facturas con varios conceptos (dic. 2026): una factura electrónica trae un
 * solo total en el reporte DIAN, pero en el auxiliar queda una línea por
 * concepto con el mismo número. El cruce debe sumarlas todas, no tomar una.
 */
import { describe, it, expect } from 'vitest';
import { detectMapping } from '../src/core/parsing/columnMap';
import { buildDianDataset, buildLedgerDataset } from '../src/core/parsing/buildDataset';
import { reconcileDian, DEFAULT_DIAN_CONFIG } from '../src/core/reconciliation/dianEngine';
import { buildDianCrossRows } from '../src/core/export/dianExcel';
import { EMPTY_DIAN_OVERRIDES, type RawSheet } from '../src/core/types';

const sheet = (headers: string[], rows: unknown[][]): RawSheet => ({
  fileName: 'x.xlsx', sheetName: 'h', sheetNames: ['h'], headerRowIndex: 0, headers, rows, totalRows: rows.length,
});

const DIAN_H = ['TIPO DE DOCUMENTO', 'NIT RECEPTOR', 'NOMBRE RECEPTOR', 'PREFIJO', 'FOLIO', 'FECHA EMISION', 'TOTAL', 'IVA'];
const LEDGER_H = ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'DESCRIPCION', 'DEBITO', 'CREDITO'];

function run(dianRows: unknown[][], ledgerRows: unknown[][], ledgerHeaders = LEDGER_H) {
  const ds = sheet(DIAN_H, dianRows);
  const ls = sheet(ledgerHeaders, ledgerRows);
  const dian = buildDianDataset(ds, detectMapping(ds, 'dian').mapping);
  const ledger = buildLedgerDataset(ls, detectMapping(ls, 'ledger').mapping, { ledgerSign: 'credito-ingreso' });
  const result = reconcileDian({ dian: dian.rows, ledger: ledger.rows, config: DEFAULT_DIAN_CONFIG });
  const doc = (num: string) => dian.rows.find((d) => d.number === num)!;
  const status = (num: string) => result.dianStatus.get(doc(num).id);
  const match = (num: string) => result.byDian.get(doc(num).id);
  const accounts = (num: string) =>
    (match(num)?.ledgerIds ?? []).map((id) => ledger.rows.find((l) => l.id === id)!.accountCode).sort();
  return { dian, ledger, result, status, match, accounts, rows: () => buildDianCrossRows(dian.rows, ledger.rows, result) };
}

const FC100 = ['Factura electrónica', '900111222', 'CLIENTE UNO SAS', 'FC', '100', '01/10/2026', 1190000, 190000];

describe('factura con varios conceptos en el auxiliar', () => {
  it('auxiliar de ingresos: suma los tres conceptos y los compara con la base sin IVA', () => {
    const r = run([FC100], [
      ['01/10/2026', '41450501', '900111222', 'CLIENTE UNO SAS', 'FC100', 'INTERMEDIACION ADUANERA FC100', 0, 600000],
      ['01/10/2026', '41450502', '900111222', 'CLIENTE UNO SAS', 'FC100', 'ALMACENAJE FC100', 0, 300000],
      ['01/10/2026', '41450503', '900111222', 'CLIENTE UNO SAS', 'FC100', 'TRANSPORTE FC100', 0, 100000],
    ]);
    expect(r.status('100')).toBe('CONCILIADO');
    const m = r.match('100')!;
    expect(m.ledgerIds).toHaveLength(3);
    expect(m.ledgerAmount).toBe(1000000);
    expect(m.comparedTo).toBe('BASE');
    expect(m.amountDiff).toBe(0);
    // Ninguno de los conceptos queda suelto como "sin soporte DIAN".
    for (const l of r.ledger.rows) expect(r.result.ledgerStatus.get(l.id)).toBe('CONCILIADO');
    const row = r.rows().find((x) => x.dianDoc === 'FC 100')!;
    expect(row).toMatchObject({ totalDian: 1190000, totalContab: 1000000, diferencia: 0, observacion: 'Conciliado' });
    expect(row.detalle).toContain('Factura con 3 conceptos');
    expect(row.detalle).toContain('base sin IVA');
    expect(r.rows()).toHaveLength(1);
  });

  it('factura sin IVA: la suma de los conceptos contra el total', () => {
    const r = run(
      [['Factura electrónica', '900111222', 'CLIENTE UNO SAS', 'FC', '101', '02/10/2026', 850000, 0]],
      [
        ['02/10/2026', '41450501', '900111222', 'CLIENTE UNO SAS', 'FC101', 'INTERMEDIACION', 0, 500000],
        ['02/10/2026', '41450504', '900111222', 'CLIENTE UNO SAS', 'FC101', 'DESCARGUE', 0, 350000],
      ],
    );
    expect(r.status('101')).toBe('CONCILIADO');
    expect(r.match('101')).toMatchObject({ ledgerAmount: 850000, comparedTo: 'TOTAL', amountDiff: 0 });
  });

  it('compras: varios gastos de la misma factura del proveedor', () => {
    const r = run(
      [['Factura electrónica', '800222333', 'PROVEEDOR SAS', 'FE', '77', '03/10/2026', 595000, 95000]],
      [
        ['03/10/2026', '51359501', '800222333', 'PROVEEDOR SAS', 'FE77', 'MANTENIMIENTO', 300000, 0],
        ['03/10/2026', '51959501', '800222333', 'PROVEEDOR SAS', 'FE77', 'REPUESTOS', 200000, 0],
      ],
    );
    expect(r.status('77')).toBe('CONCILIADO');
    expect(r.match('77')).toMatchObject({ ledgerAmount: 500000, comparedTo: 'BASE' });
  });

  it('si la suma no cuadra, la diferencia es la de la factura completa', () => {
    const r = run([FC100], [
      ['01/10/2026', '41450501', '900111222', 'CLIENTE UNO SAS', 'FC100', 'INTERMEDIACION', 0, 600000],
      ['01/10/2026', '41450502', '900111222', 'CLIENTE UNO SAS', 'FC100', 'ALMACENAJE', 0, 300000],
    ]);
    expect(r.status('100')).toBe('DIF_VALOR');
    const m = r.match('100')!;
    expect(m.ledgerIds).toHaveLength(2);
    expect(m.amountDiff).toBe(100000);
    expect(m.reasons.find((x) => x.code === 'VALOR_DIFERENTE')!.label).toContain('Suma de 2 conceptos');
  });

  it('no mezcla los conceptos de otra factura del mismo cliente (FC100 vs FC1000)', () => {
    const r = run(
      [FC100, ['Factura electrónica', '900111222', 'CLIENTE UNO SAS', 'FC', '1000', '01/10/2026', 238000, 38000]],
      [
        ['01/10/2026', '41450501', '900111222', 'CLIENTE UNO SAS', 'FC100', 'INTERMEDIACION', 0, 600000],
        ['01/10/2026', '41450502', '900111222', 'CLIENTE UNO SAS', 'FC100', 'ALMACENAJE', 0, 400000],
        ['01/10/2026', '41450501', '900111222', 'CLIENTE UNO SAS', 'FC1000', 'INTERMEDIACION', 0, 150000],
        ['01/10/2026', '41450502', '900111222', 'CLIENTE UNO SAS', 'FC1000', 'ALMACENAJE', 0, 50000],
      ],
    );
    expect(r.status('100')).toBe('CONCILIADO');
    expect(r.status('1000')).toBe('CONCILIADO');
    expect(r.match('100')!.ledgerAmount).toBe(1000000);
    expect(r.match('1000')!.ledgerAmount).toBe(200000);
  });

  it('comprobante completo: la cuenta por cobrar sigue siendo la línea principal', () => {
    const r = run([FC100], [
      ['01/10/2026', '13050501', '900111222', 'CLIENTE UNO SAS', 'FC100', 'FACTURA FC100', 1190000, 0],
      ['01/10/2026', '41450501', '900111222', 'CLIENTE UNO SAS', 'FC100', 'INTERMEDIACION', 0, 600000],
      ['01/10/2026', '41450502', '900111222', 'CLIENTE UNO SAS', 'FC100', 'ALMACENAJE', 0, 400000],
      ['01/10/2026', '24080101', '900111222', 'CLIENTE UNO SAS', 'FC100', 'IVA GENERADO', 0, 190000],
    ]);
    expect(r.status('100')).toBe('CONCILIADO');
    const m = r.match('100')!;
    expect(r.ledger.rows.find((l) => l.id === m.ledgerId)!.accountCode).toBe('13050501');
    expect(m.comparedTo).toBe('TOTAL');
    for (const l of r.ledger.rows) expect(r.result.ledgerStatus.get(l.id)).toBe('CONCILIADO');
  });

  it('comprobante interno con dos facturas del mismo proveedor: agrupa por número de factura', () => {
    const H = ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'NUMERO FACTURA', 'DESCRIPCION', 'DEBITO', 'CREDITO'];
    const r = run(
      [
        ['Factura electrónica', '800222333', 'PROVEEDOR SAS', 'FE', '80', '03/10/2026', 119000, 19000],
        ['Factura electrónica', '800222333', 'PROVEEDOR SAS', 'FE', '81', '03/10/2026', 238000, 38000],
      ],
      [
        ['03/10/2026', '51359501', '800222333', 'PROVEEDOR SAS', 'CC-500', 'FE80', 'MANTENIMIENTO', 60000, 0],
        ['03/10/2026', '51959501', '800222333', 'PROVEEDOR SAS', 'CC-500', 'FE80', 'REPUESTOS', 40000, 0],
        ['03/10/2026', '51359501', '800222333', 'PROVEEDOR SAS', 'CC-500', 'FE81', 'MANTENIMIENTO', 150000, 0],
        ['03/10/2026', '51959501', '800222333', 'PROVEEDOR SAS', 'CC-500', 'FE81', 'REPUESTOS', 50000, 0],
      ],
      H,
    );
    expect(r.status('80')).toBe('CONCILIADO');
    expect(r.status('81')).toBe('CONCILIADO');
    expect(r.match('80')!.ledgerAmount).toBe(100000);
    expect(r.match('81')!.ledgerAmount).toBe(200000);
  });

  it('un solo concepto igual a la base sin IVA también concilia', () => {
    const r = run([FC100], [['01/10/2026', '41450501', '900111222', 'CLIENTE UNO SAS', 'FC100', 'INTERMEDIACION', 0, 1000000]]);
    expect(r.status('100')).toBe('CONCILIADO');
    expect(r.match('100')!.comparedTo).toBe('BASE');
  });

  it('vínculo manual con un concepto trae los demás de la misma factura', () => {
    const ds = sheet(DIAN_H, [FC100]);
    const ls = sheet(LEDGER_H, [
      ['01/10/2026', '41450501', '900111222', 'CLIENTE UNO SAS', 'FC100', 'INTERMEDIACION', 0, 600000],
      ['01/10/2026', '41450502', '900111222', 'CLIENTE UNO SAS', 'FC100', 'ALMACENAJE', 0, 400000],
    ]);
    const dian = buildDianDataset(ds, detectMapping(ds, 'dian').mapping);
    const ledger = buildLedgerDataset(ls, detectMapping(ls, 'ledger').mapping, { ledgerSign: 'credito-ingreso' });
    const result = reconcileDian({
      dian: dian.rows,
      ledger: ledger.rows,
      config: DEFAULT_DIAN_CONFIG,
      overrides: { ...EMPTY_DIAN_OVERRIDES, manualLinks: [{ dianId: dian.rows[0].id, ledgerId: ledger.rows[1].id }] },
    });
    const m = result.byDian.get(dian.rows[0].id)!;
    expect(m.origin).toBe('manual');
    expect(m.ledgerIds).toHaveLength(2);
    expect(m.amountDiff).toBe(0);
  });
  it('comprobante de venta FV-61488-CGF: los ingresos sin número de factura se agrupan con la factura CGF 61488', () => {
    // Así llegan las ventas en el auxiliar real: el número de factura sólo va
    // en la cuenta por cobrar; los ingresos llevan el comprobante tipo-número-prefijo.
    const H = ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'NUMERO FACTURA', 'DESCRIPCION', 'DEBITO', 'CREDITO'];
    const r = run(
      [
        ['Factura electrónica', '900111222', 'CLIENTE UNO SAS', 'CGF', '61488', '05/10/2026', 595000, 95000],
        ['Factura electrónica', '900111222', 'CLIENTE UNO SAS', 'CGF', '614880', '05/10/2026', 238000, 38000],
      ],
      [
        ['05/10/2026', '41709510', '900111222', 'CLIENTE UNO SAS', 'FV-61488-CGF', '', 'COMISION IMPORTACION', 0, 400000],
        ['05/10/2026', '41709510', '900111222', 'CLIENTE UNO SAS', 'FV-61488-CGF', '', 'GASTOS OPERACIONALES', 0, 60000],
        ['05/10/2026', '41709510', '900111222', 'CLIENTE UNO SAS', 'FV-61488-CGF', '', 'ELABORACION DECLARACION', 0, 40000],
        ['05/10/2026', '41709510', '900111222', 'CLIENTE UNO SAS', 'FV-614880-CGF', '', 'COMISION IMPORTACION', 0, 150000],
        ['05/10/2026', '41709510', '900111222', 'CLIENTE UNO SAS', 'FV-614880-CGF', '', 'GASTOS OPERACIONALES', 0, 50000],
      ],
      H,
    );
    expect(r.status('61488')).toBe('CONCILIADO');
    expect(r.match('61488')!.ledgerIds).toHaveLength(3);
    expect(r.match('61488')!.ledgerAmount).toBe(500000);
    expect(r.match('61488')!.comparedTo).toBe('BASE');
    expect(r.status('614880')).toBe('CONCILIADO');
    expect(r.match('614880')!.ledgerAmount).toBe(200000);
  });
  it('comprobante sin número de factura: agrupa sus líneas si la suma cuadra con la factura', () => {
    const H = ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'NUMERO FACTURA', 'DESCRIPCION', 'DEBITO', 'CREDITO'];
    const r = run(
      [['Factura electrónica', '806015647', 'TECNOLOGIA UNO SAS', 'ECGC', '14985', '12/12/2026', 3930000, 448655.46]],
      [
        ['14/12/2026', '15241001', '806015647', 'TECNOLOGIA UNO SAS', 'NC-50471-0', '', 'SILLA DE OFICINA', 460000, 0],
        ['14/12/2026', '15241003', '806015647', 'TECNOLOGIA UNO SAS', 'NC-50471-0', '', 'COMPRA DE DOS CELULARES', 1120000, 0],
        ['14/12/2026', '15442003', '806015647', 'TECNOLOGIA UNO SAS', 'NC-50471-0', '', 'AIRE ACONDICIONADO', 2350000, 0],
        ['14/12/2026', '15241003', '806015647', 'TECNOLOGIA UNO SAS', 'NC-50480-0', '', 'OTRA COMPRA', 99000, 0],
      ],
      H,
    );
    const m = r.match('14985')!;
    expect(m.ledgerIds).toHaveLength(3);
    expect(m.ledgerAmount).toBe(3930000);
    expect(m.amountDiff).toBe(0);
    // Sin número de factura que lo confirme, queda para revisión, no como diferencia.
    expect(['CONCILIADO', 'PROBABLE', 'REVISION']).toContain(r.status('14985'));
  });

  it('comprobante cuya suma no cuadra y no trae número: no se agrupa', () => {
    const H = ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'NUMERO FACTURA', 'DESCRIPCION', 'DEBITO', 'CREDITO'];
    const r = run(
      [['Factura electrónica', '806015647', 'TECNOLOGIA UNO SAS', 'ECGC', '14986', '12/12/2026', 5000000, 0]],
      [
        ['14/12/2026', '15241001', '806015647', 'TECNOLOGIA UNO SAS', 'NC-50471-0', '', 'SILLA', 460000, 0],
        ['14/12/2026', '15241003', '806015647', 'TECNOLOGIA UNO SAS', 'NC-50471-0', '', 'CELULARES', 1120000, 0],
      ],
      H,
    );
    expect((r.match('14986')?.ledgerIds ?? []).length).toBeLessThan(2);
  });

  it('número de factura cortado al prefijo ("10FT-"): agrupa el comprobante y explica la diferencia', () => {
    const H = ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'NUMERO FACTURA', 'DESCRIPCION', 'DEBITO', 'CREDITO'];
    const r = run(
      [['Factura electrónica', '900059238', 'SUPERMERCADO SAS', '10FT', '142337124', '04/12/2026', 2832724, 313201.77]],
      [
        ['09/12/2026', '51952501', '900059238', 'SUPERMERCADO SAS', 'FC-354596-0', '10FT-', 'ELEMENTOS DE ASEO', 1405662, 0],
        ['09/12/2026', '51952502', '900059238', 'SUPERMERCADO SAS', 'FC-354596-0', '10FT-', 'ELEMENTOS DE CAFETERIA', 1159986, 0],
      ],
      H,
    );
    const m = r.match('142337124')!;
    expect(m.ledgerIds).toHaveLength(2);
    expect(m.ledgerAmount).toBe(2565648);
    expect(r.status('142337124')).toBe('DIF_VALOR');
    expect(m.reasons.some((x) => x.code === 'DOCUMENTO_PREFIJO')).toBe(true);
    expect(m.reasons.map((x) => x.label).join(' ')).toContain('del IVA quedó en el gasto');
  });
  it('vínculo manual de varios registros: se suman como una sola factura', () => {
    const ds = sheet(DIAN_H, [['Factura electrónica', '900111222', 'CLIENTE UNO SAS', 'ZZ', '777', '01/10/2026', 1190000, 190000]]);
    const ls = sheet(LEDGER_H, [
      ['03/10/2026', '51952501', '900111222', 'CLIENTE UNO SAS', 'X-1', 'ASEO', 700000, 0],
      ['03/10/2026', '51952502', '900111222', 'CLIENTE UNO SAS', 'X-2', 'CAFETERIA', 300000, 0],
      ['03/10/2026', '51952502', '900111222', 'CLIENTE UNO SAS', 'X-3', 'OTRA', 55000, 0],
    ]);
    const dian = buildDianDataset(ds, detectMapping(ds, 'dian').mapping);
    const ledger = buildLedgerDataset(ls, detectMapping(ls, 'ledger').mapping, { ledgerSign: 'credito-ingreso' });
    const result = reconcileDian({
      dian: dian.rows,
      ledger: ledger.rows,
      config: DEFAULT_DIAN_CONFIG,
      overrides: {
        ...EMPTY_DIAN_OVERRIDES,
        manualLinks: [
          { dianId: dian.rows[0].id, ledgerId: ledger.rows[0].id },
          { dianId: dian.rows[0].id, ledgerId: ledger.rows[1].id },
        ],
      },
    });
    const m = result.byDian.get(dian.rows[0].id)!;
    expect(m.origin).toBe('manual');
    expect(m.ledgerIds).toEqual([ledger.rows[0].id, ledger.rows[1].id]);
    expect(m.ledgerAmount).toBe(1000000);
    expect(m.amountDiff).toBe(0);
    expect(result.ledgerStatus.get(ledger.rows[0].id)).toBe('CONCILIADO');
    expect(result.ledgerStatus.get(ledger.rows[1].id)).toBe('CONCILIADO');
    expect(result.ledgerStatus.get(ledger.rows[2].id)).not.toBe('CONCILIADO');
  });
});

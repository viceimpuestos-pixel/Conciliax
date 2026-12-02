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

describe('casos reales de noviembre', () => {
  const { dian, ledger, result } = build(
    [
      ['Factura electrónica', '890112394', 'COOPERATIVA DE TRANSPORTADORES DE VILLA ANDALUCIA', 'FEB', '4720', '25/11/2026', 1273568.4, 19068],
      ['Factura electrónica', '830095213', 'ORGANIZACION TERPEL S.A.', 'G571', '119387', '26/11/2026', 89158, 0],
      ['Factura electrónica', '806005346', 'TERMINAL DE CONTENEDORES DE CARTAGENA', 'TC', '13152893', '03/11/2026', 2687080, 0],
    ],
    [
      ['26/11/2026', '22050505', '890112394', 'COOPERATIVA DE TRANSPORTADORES DE VILLA ANDALUCIA', 'FC-192412-0', 'CUENTA POR PAGAR, FACTURA: FEB4720', 0, 1273568],
      ['27/11/2026', '22050505', '830095213', 'ORGANIZACION TERPEL S.A.', 'FC-353550-0', 'CUENTA POR PAGAR, FACTURA: G571 - 119387', 0, 80158],
      ['03/11/2026', '22050501', '800084048', 'SOCIEDAD PORTUARIA TERMINAL DE CONTENEDORES', 'FC-175778-0', 'CUENTA POR PAGAR, FACTURA: 13152893, DO: 269419141', 0, 2687080],
      ['03/11/2026', '22050505', '66824764', 'MARIA FERNANDA RAMIREZ CALERO', 'FC-175779-0', 'CUENTA POR PAGAR, FACTURA: 031126, DO: null', 0, 70000],
      ['15/08/2026', '22050505', '12185315', 'RICARDO GARZON AVILES', 'FC-100000-0', 'CUENTA POR PAGAR, FACTURA: 15/08/2026', 0, 751898],
    ],
  );
  const rows = buildDianCrossRows(dian.rows, ledger.rows, result);
  const doc = (n: string) => rows.find((r) => r.dianDoc === n)!;
  const contab = (n: string) => rows.find((r) => !r.dianDoc && r.contabDoc.startsWith(n))!;

  it('centavos de la DIAN no son diferencia de valor (FEB 4720)', () => {
    expect(doc('FEB 4720').observacion).toBe('Conciliado');
    expect(doc('FEB 4720').detalle).toContain('centavos');
  });

  it('señala el posible error de digitación (Terpel 89.158 vs 80.158)', () => {
    const t = doc('G571 119387');
    expect(t.observacion).toBe('Diferencia de valor');
    expect(t.diferencia).toBe(9000);
    expect(t.detalle).toContain('Posible error de digitación');
  });

  it('mismo número de factura en la DIAN a nombre de otro NIT', () => {
    expect(contab('FC-175778-0').detalle).toContain('En la DIAN hay un documento con ese número');
  });

  it('tercero sin documentos en la DIAN: explica el documento soporte', () => {
    expect(contab('FC-175779-0').detalle).toContain('documento soporte');
  });

  it('registro fuera del período del reporte DIAN', () => {
    expect(contab('FC-100000-0').detalle).toContain('fuera del período');
  });
});

describe('digitTypo', () => {
  it('detecta un dígito cambiado o dos invertidos', async () => {
    const { digitTypo } = await import('../src/core/reconciliation/dianEngine');
    expect(digitTypo(89158, 80158)).toBe('un dígito distinto');
    expect(digitTypo(12345, 12435)).toBe('dos dígitos invertidos');
    expect(digitTypo(1709145, 1651695)).toBeNull();
  });
});

describe('autorretención de una factura de venta (FV-25677-BQF · BDP)', () => {
  const dianRow = ['Factura electrónica', '806008047', 'BDP COLOMBIA S.A.S', 'BQF', '25677', '24/11/2026', 162164, 25891];
  const autoret = ['24/11/2026', '23657005', '806008047', 'BDP COLOMBIA S.A.S', 'FV-25677-BQF', 'AUTORETENCION CREE 1.10%', 0, 1499];

  it('si el auxiliar sólo trae la autorretención, la explica en la fila de la factura', () => {
    const { dian, ledger, result } = build([dianRow], [autoret]);
    const rows = buildDianCrossRows(dian.rows, ledger.rows, result);
    expect(rows).toHaveLength(1);
    expect(rows[0].dianDoc).toBe('BQF 25677');
    expect(rows[0].detalle).toContain('sólo aparece Autorretención 1.499');
    expect(rows[0].detalle).toContain('cobrar (13)');
  });

  it('con la cuenta por cobrar, concilia y la autorretención no cuenta como retención', () => {
    const { dian, ledger, result } = build(
      [dianRow],
      [['24/11/2026', '13050505', '806008047', 'BDP COLOMBIA S.A.S', 'FV-25677-BQF', 'FACTURA DE VENTA FV-25677-BQF', 162164, 0], autoret],
    );
    const rows = buildDianCrossRows(dian.rows, ledger.rows, result);
    expect(rows).toHaveLength(1);
    expect(rows[0].observacion).toBe('Conciliado');
  });
});

describe('sólo facturas en el lado contable', () => {
  const { dian, ledger, result } = build(
    [
      ['Factura electrónica', '900092385', 'UNE TELECOMUNICACIONES S.A', 'FOPU', '2201715', '18/11/2026', 919980, 0],
      ['Factura electrónica', '900092385', 'UNE TELECOMUNICACIONES S.A', 'FOPU', '2224524', '18/11/2026', 1619976, 258652],
      ['Factura electrónica', '900092385', 'UNE TELECOMUNICACIONES S.A', 'FOPU', '1251190', '18/10/2026', 919980, 0],
      ['Factura electrónica', '800215775', 'SOCIEDAD PORTUARIA REGIONAL', 'FESP', '1', '03/11/2026', 1000, 0],
    ],
    [
      ['23/11/2026', '22050505', '900092385', 'UNE TELECOMUNICACIONES S.A', 'FC-353007-0', 'CUENTA POR PAGAR, FACTURA: FOPU2224524, DO: null', 0, 1619976],
      ['23/11/2026', '24080301', '900092385', 'UNE TELECOMUNICACIONES S.A', 'FC-353007-0', 'IVA DESCONTABLE POR SERVICIOS 16%', 258652, 0],
      ['23/11/2026', '51353507', '900092385', 'UNE TELECOMUNICACIONES S.A', 'FC-353007-0', 'INTERNET', 1361324, 0],
      ['07/11/2026', '22050505', '900092385', 'UNE TELECOMUNICACIONES S.A', 'NB-369547-0', 'PAGO FACTURA FOPU1251190', 919980, 0],
      ['03/11/2026', '22050505', '900092385', 'UNE TELECOMUNICACIONES S.A', 'NC-3234-0', 'PAGO FOPU1235674', 1735490, 0],
      ['03/11/2026', '22050501', '800215775', 'SOCIEDAD PORTUARIA REGIONAL', 'FC-176168-0', 'CUENTA POR PAGAR, FACTURA: 103684074, DO: 269419500', 0, 1037400],
    ],
  );
  const rows = buildDianCrossRows(dian.rows, ledger.rows, result);
  const ledgerOnly = rows.filter((r) => !r.dianDoc);

  it('no lista pagos, notas contables ni gasto/IVA de una factura cruzada', () => {
    expect(ledgerOnly.map((r) => r.contabDoc)).toEqual([expect.stringContaining('FC-176168-0')]);
    expect(rows.some((r) => r.tipo === 'Nota crédito')).toBe(false);
  });

  it('gasto de un DO de cliente sale como pago a terceros', () => {
    expect(ledgerOnly[0].observacion).toBe('Pago a terceros (DO)');
  });

  it('factura sólo pagada: avisa que falta la causación', () => {
    expect(rows.find((r) => r.dianDoc === 'FOPU 1251190')!.detalle).toContain('sólo aparece el pago (NB-369547-0');
    expect(rows.find((r) => r.dianDoc === 'FOPU 2201715')!.detalle).toContain('ninguno es esta factura');
  });
});

/**
 * Revisión del cruce DIAN (dic. 2026): emisor/receptor, comprobantes con
 * varias facturas, NIT con DV, "NC" de nota contable, fechas y redondeo.
 */
import { describe, it, expect } from 'vitest';
import { detectMapping } from '../src/core/parsing/columnMap';
import { buildDianDataset, buildLedgerDataset } from '../src/core/parsing/buildDataset';
import { reconcileDian, DEFAULT_DIAN_CONFIG } from '../src/core/reconciliation/dianEngine';
import type { RawSheet } from '../src/core/types';

const sheet = (headers: string[], rows: unknown[][]): RawSheet => ({
  fileName: 'x.xlsx', sheetName: 'h', sheetNames: ['h'], headerRowIndex: 0, headers, rows, totalRows: rows.length,
});
const LEDGER_HEADERS = ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'DESCRIPCION', 'DEBITO', 'CREDITO'];

function run(dianHeaders: string[], dianRows: unknown[][], ledgerRows: unknown[][]) {
  const ds = sheet(dianHeaders, dianRows);
  const ls = sheet(LEDGER_HEADERS, ledgerRows);
  const dian = buildDianDataset(ds, detectMapping(ds, 'dian').mapping);
  const ledger = buildLedgerDataset(ls, detectMapping(ls, 'ledger').mapping, { ledgerSign: 'credito-ingreso' });
  const result = reconcileDian({ dian: dian.rows, ledger: ledger.rows, config: DEFAULT_DIAN_CONFIG });
  const ledgerStatus = (desc: string) => result.ledgerStatus.get(ledger.rows.find((l) => l.description === desc)!.id);
  const dianStatus = (num: string) => result.dianStatus.get(dian.rows.find((d) => d.number === num)!.id);
  return { dian, ledger, result, ledgerStatus, dianStatus };
}

const SIMPLE = ['TIPO DE DOCUMENTO', 'NIT EMISOR', 'NOMBRE EMISOR', 'PREFIJO', 'FOLIO', 'FECHA EMISION', 'TOTAL', 'IVA'];

describe('listado DIAN con NIT emisor y receptor', () => {
  const headers = ['Tipo de documento', 'Folio', 'Prefijo', 'Fecha Emisión', 'NIT Emisor', 'Nombre Emisor', 'NIT Receptor', 'Nombre Receptor', 'IVA', 'Total', 'Estado', 'Grupo'];
  const OWN = '890404619';

  it('en documentos emitidos el tercero es el receptor', () => {
    const { dian, dianStatus } = run(
      headers,
      [
        ['Factura electrónica', '501', 'FVE', '01/11/2026', OWN, 'MI EMPRESA', '900111222', 'CLIENTE UNO', 190, 1190, 'Aprobado', 'Emitido'],
        ['Factura electrónica', '502', 'FVE', '01/11/2026', OWN, 'MI EMPRESA', '900333444', 'CLIENTE DOS', 190, 2380, 'Aprobado', 'Emitido'],
      ],
      [['01/11/2026', '41450501', '900111222', 'CLIENTE UNO', 'FVE501', 'FACTURA FVE501', 0, 1190]],
    );
    expect(dian.rows.map((d) => d.nit)).toEqual(['900111222', '900333444']);
    expect(dian.rows[0].thirdPartyName).toBe('CLIENTE UNO');
    expect(dianStatus('501')).toBe('CONCILIADO');
  });

  it('en documentos recibidos el tercero sigue siendo el emisor', () => {
    const { dian } = run(
      headers,
      [
        ['Factura electrónica', '10', 'FE', '01/11/2026', '900111222', 'PROVEEDOR', OWN, 'MI EMPRESA', 190, 1190, 'Aprobado', 'Recibido'],
        ['Factura electrónica', '11', 'FE', '01/11/2026', '900333444', 'OTRO', OWN, 'MI EMPRESA', 190, 1190, 'Aprobado', 'Recibido'],
      ],
      [['01/11/2026', '22050501', '900111222', 'PROVEEDOR', 'FE10', 'FACTURA FE10', 0, 1190]],
    );
    expect(dian.rows.map((d) => d.nit)).toEqual(['900111222', '900333444']);
  });
});

describe('comprobante con facturas de varios proveedores', () => {
  const r = run(
    SIMPLE,
    [
      ['Factura electrónica', '900111222', 'P1', 'FE', '10', '01/10/2026', 1190000, 190000],
      ['Factura electrónica', '900333444', 'P2', 'FE', '20', '01/10/2026', 1190000, 190000],
    ],
    [
      ['01/10/2026', '51350501', '900111222', 'P1', 'CC-100', 'GASTO FE10', 1000000, 0],
      ['01/10/2026', '24080501', '900111222', 'P1', 'CC-100', 'IVA FE10', 190000, 0],
      ['01/10/2026', '23654001', '900111222', 'P1', 'CC-100', 'RTE FTE FE10', 0, 40000],
      ['01/10/2026', '22050501', '900111222', 'P1', 'CC-100', 'FACTURA FE10', 0, 1150000],
      ['01/10/2026', '51350501', '900333444', 'P2', 'CC-100', 'GASTO FE20', 1000000, 0],
      ['01/10/2026', '24080501', '900333444', 'P2', 'CC-100', 'IVA FE20', 190000, 0],
      ['01/10/2026', '22050501', '900333444', 'P2', 'CC-100', 'FACTURA FE20', 0, 1190000],
      ['01/10/2026', '22050501', '900555666', 'P3', 'CC-100', 'FACTURA FE77 SIN DIAN', 0, 300000],
      ['01/10/2026', '22050501', '900555666', 'P3', 'CP-9', 'FACTURA FE78 SIN DIAN', 0, 100000],
    ],
  );

  it('el IVA y las retenciones de un proveedor no se suman a la factura de otro', () => {
    expect(r.dianStatus('10')).toBe('CONCILIADO');
    expect(r.dianStatus('20')).toBe('CONCILIADO');
    const m = r.result.byDian.get(r.dian.rows[0].id)!;
    expect((m.withholdings ?? []).map((w) => w.amount)).toEqual([40000]);
    expect(m.ledgerIva).toBe(190000);
  });

  it('la línea de otro tercero del mismo comprobante no queda tapada', () => {
    expect(r.ledgerStatus('GASTO FE20')).toBe('CONCILIADO');
    expect(r.ledgerStatus('FACTURA FE77 SIN DIAN')).not.toBe('CONCILIADO');
  });
});

describe('NIT con DV en la DIAN y sin DV en el auxiliar', () => {
  it('las líneas sin factura salen sin soporte, no fuera de alcance', () => {
    const r = run(
      SIMPLE,
      [['Factura electrónica', '8002421062', 'PROV', 'FE', '10', '01/10/2026', 1190, 190]],
      [
        ['01/10/2026', '22050501', '800242106', 'PROV', 'CP-1', 'FACTURA FE10', 0, 1190],
        ['05/10/2026', '22050501', '800242106', 'PROV', 'CP-2', 'FACTURA FE99 SIN DIAN', 0, 5000],
      ],
    );
    expect(r.dianStatus('10')).toBe('CONCILIADO');
    expect(r.ledgerStatus('FACTURA FE99 SIN DIAN')).toBe('NO_CONCILIADO');
  });
});

describe('"NC" de nota contable en el auxiliar', () => {
  it('no se toma como nota crédito', () => {
    const r = run(
      SIMPLE,
      [['Factura electrónica', '900111222', 'P1', 'FE', '10', '01/10/2026', 1190, 190]],
      [['01/10/2026', '22050501', '900111222', 'P1', 'NC-55', 'NC CAUSACION FE10', 0, 1190]],
    );
    expect(r.dianStatus('10')).toBe('CONCILIADO');
  });

  it('una nota crédito con su número pegado sí lo es', () => {
    const r = run(
      SIMPLE,
      [['Factura electrónica', '900111222', 'P1', 'FE', '10', '01/10/2026', 1190, 190]],
      [['01/10/2026', '22050501', '900111222', 'P1', 'X-1', 'SE APLICA NC162129 FE10', 1190, 0]],
    );
    expect(r.dianStatus('10')).toBe('NO_CONCILIADO');
  });
});

describe('fecha de causación', () => {
  it('con el mismo número de factura, causarla semanas después no es diferencia de fecha', () => {
    const r = run(
      SIMPLE,
      [['Factura electrónica', '900111222', 'P1', 'FE', '10', '05/11/2026', 1190, 190]],
      [['21/11/2026', '22050501', '900111222', 'P1', 'FC-1', 'CUENTA POR PAGAR, FACTURA: FE 10', 0, 1190]],
    );
    expect(r.dianStatus('10')).toBe('CONCILIADO');
  });

  it('más de 60 días después también cruza si el número coincide', () => {
    const r = run(
      SIMPLE,
      [['Factura electrónica', '900111222', 'P1', 'FE', '10', '01/08/2026', 1190, 190]],
      [['15/10/2026', '22050501', '900111222', 'P1', 'FE10', 'FACTURA FE10', 0, 1190]],
    );
    expect(r.dianStatus('10')).toBe('DIF_FECHA');
    expect(r.result.byDian.size).toBe(1);
  });
});

describe('redondeo', () => {
  it('con el número de factura, hasta 10 pesos es redondeo', () => {
    const r = run(
      SIMPLE,
      [['Factura electrónica', '800153993', 'COMCEL', '3', '292778015', '05/11/2026', 457647.82, 0]],
      [['11/11/2026', '22050505', '800153993', 'COMCEL', 'FC-1', 'CUENTA POR PAGAR, FACTURA: 3 - 292778015', 0, 457650]],
    );
    expect(r.dianStatus('292778015')).toBe('CONCILIADO');
  });

  it('una diferencia real se sigue marcando', () => {
    const r = run(
      SIMPLE,
      [['Factura electrónica', '830095213', 'TERPEL', 'G571', '119387', '26/11/2026', 89158, 0]],
      [['27/11/2026', '22050505', '830095213', 'TERPEL', 'FC-2', 'CUENTA POR PAGAR, FACTURA: G571 - 119387', 0, 80158]],
    );
    expect(r.dianStatus('119387')).toBe('DIF_VALOR');
  });
});

/**
 * Regresión: al cargar el reporte DIAN y el auxiliar deben quedar listos los
 * datos, para que aparezca el paso "Ejecutar la conciliación".
 */
import { describe, it, expect } from 'vitest';
import * as XLSX from 'xlsx';
import { useStore } from '../src/state/store';

function xlsxFile(name: string, rows: unknown[][]): File {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Hoja1');
  const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return new File([buf], name);
}

describe('store DIAN', () => {
  it('construye los datos al cargar los dos archivos, sin tocar opciones', async () => {
    const st = useStore.getState();
    st.clearDian();
    await st.loadDianDocFile(
      xlsxFile('dian.xlsx', [
        ['NIT EMISOR', 'RAZON SOCIAL EMISOR', 'PREFIJO', 'NUMERO FACTURA', 'FECHA EMISION', 'VALOR TOTAL', 'IVA'],
        ['806011845', 'ABINTEC SAS', 'FESI', '880', '03/11/2026', 1709145, 272889],
      ]),
    );
    expect(useStore.getState().dianDataset).toBeNull(); // falta el auxiliar
    await useStore.getState().loadDianLedgerFile(
      xlsxFile('aux.xlsx', [
        ['FECHA', 'CUENTA', 'NIT TERCERO', 'NOMBRE TERCERO', 'DOCUMENTO', 'NUMERO FACTURA', 'DESCRIPCION', 'DEBITO', 'CREDITO'],
        ['07/11/2026', '22050505', '806011845', 'ABINTEC SAS', 'FC-351524-0', 'FESI 880', 'CUENTA POR PAGAR', 0, 1651695],
      ]),
    );
    const s = useStore.getState();
    expect(s.dianDataset?.rows).toHaveLength(1);
    expect(s.dianLedgerDataset?.rows).toHaveLength(1);
    await s.runDian();
    expect(useStore.getState().dianResult?.matches).toHaveLength(1);
  });
});

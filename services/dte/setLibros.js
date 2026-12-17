// Libros de Ventas y Compras del Set de Pruebas de certificación (inst_set_pruebas.pdf), como
// datos puros. Detalle del set vigente en docs/INTEGRACION_DTE.md §5.0b.
//
//   - Libro de Ventas (5239167): los documentos del Set Básico TAL COMO SE ENVIARON al SII
//     (mismos folios, fecha y montos), FolioNotificacion 1.
//   - Libro de Compras (5239168): las compras inventadas por el set, mismo período que ventas,
//     FolioNotificacion 2, factor de proporcionalidad del IVA de uso común 0,60.

import { computeMontosFactura } from './dteXml.js';
import { SET_BASICO_5239166, RECEPTOR_SET, armarDocumentosSet } from './setPruebas.js';
import { detalleVenta, detalleCompra } from './libroCompraVenta.js';

/**
 * Envío del Set Básico aprobado por el SII (Track ID 0266209814, EPR 8/8 aceptados).
 * Folios en el orden del set: 33 #4-7 (casos 1-4), 61 #2-4 (casos 5-7), 56 #1 (caso 8).
 */
export const SET_BASICO_ENVIADO = {
    trackId: '0266209814',
    fechaEmision: '2026-12-16',
    folioPorCaso: new Map([
        ['5239166-1', 4], ['5239166-2', 5], ['5239166-3', 6], ['5239166-4', 7],
        ['5239166-5', 2], ['5239166-6', 3], ['5239166-7', 4],
        ['5239166-8', 1],
    ]),
};

export const PERIODO_SET = '2026-12';

/** Carátula común de los libros del set (certificación). */
const CARATULA_SET = { periodo: PERIODO_SET, tipoLibro: 'ESPECIAL', tipoEnvio: 'TOTAL' };

/**
 * Libro de Ventas 5239167: una fila por documento del Set Básico enviado, con los montos
 * recalculados con la misma función que usó la emisión (dteXml.computeMontosFactura).
 */
export function libroVentasSet() {
    const { fechaEmision, folioPorCaso } = SET_BASICO_ENVIADO;
    const detalles = armarDocumentosSet(SET_BASICO_5239166, folioPorCaso, fechaEmision).map((d) =>
        detalleVenta({
            tipoDte: d.tipoDte,
            folio: d.folio,
            fechaEmision,
            receptor: RECEPTOR_SET,
            montos: computeMontosFactura(d.detalle, 0.19, d.descuentosGlobales),
        }));
    return { ...CARATULA_SET, tipoOperacion: 'VENTA', folioNotificacion: 1, detalles };
}

// Proveedor ficticio para las compras del set (el SII pide RUT válidos; no se verifica que exista).
const RUT_PROVEEDOR_SET = '78885550-8';

// Tipos de documento de compra del set (tabla de TpoDoc, Formato IECV).
const FACTURA = 30;
const FACTURA_ELECTRONICA = 33;
const NOTA_CREDITO = 60;
const FACTURA_COMPRA_ELECTRONICA = 46;

// IVA no recuperable, código 4: entrega gratuita (premios o regalos) del proveedor.
const IVA_NO_REC_ENTREGA_GRATUITA = 4;

/** Libro de Compras 5239168, en el orden del set. Fechas dentro del período, una por día. */
const COMPRAS_5239168 = [
    { tipoDoc: FACTURA, folio: 234, fecha: '2026-12-01', montoNeto: 43315 }, // del giro con derecho a crédito
    { tipoDoc: FACTURA_ELECTRONICA, folio: 32, fecha: '2026-12-02', montoExento: 10077, montoNeto: 9935 }, // del giro con derecho a crédito
    { tipoDoc: FACTURA, folio: 781, fecha: '2026-12-03', montoNeto: 30051, ivaUsoComun: true },
    { tipoDoc: NOTA_CREDITO, folio: 451, fecha: '2026-12-04', montoNeto: 2863 }, // descuento a factura 234
    { tipoDoc: FACTURA_ELECTRONICA, folio: 67, fecha: '2026-12-05', montoNeto: 11479, codIvaNoRecuperable: IVA_NO_REC_ENTREGA_GRATUITA },
    { tipoDoc: FACTURA_COMPRA_ELECTRONICA, folio: 9, fecha: '2026-12-06', montoNeto: 10303, retencionTotalIva: true },
    { tipoDoc: NOTA_CREDITO, folio: 211, fecha: '2026-12-07', montoNeto: 7626 }, // descuento a factura electrónica 32
];

/** Libro de Compras 5239168. */
export function libroComprasSet() {
    return {
        ...CARATULA_SET,
        tipoOperacion: 'COMPRA',
        folioNotificacion: 2,
        factorProporcionalidad: 0.6,
        detalles: COMPRAS_5239168.map((c) => detalleCompra({ ...c, rutProveedor: RUT_PROVEEDOR_SET })),
    };
}

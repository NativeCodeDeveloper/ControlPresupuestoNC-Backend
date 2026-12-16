// Set de Pruebas de certificación del SII como datos puros, y su conversión a documentos listos
// para `dteXml.buildDte`. Construcción según el ejemplo oficial de LibreDTE
// (examples/010-set_pruebas_basico.php) y las instrucciones del SII (inst_set_pruebas.pdf):
//   - NmbItem con el texto del set tal cual, incluido "AFECTO" / "SERVICIO EXENTO".
//   - Primera <Referencia>: TpoDocRef "SET", FolioRef = folio del propio documento, RazonRef
//     "CASO xxxxx-x". Las referencias reales (NC/ND al documento que corrigen) van desde la línea 2.
//   - Los documentos se envían todos en un solo <EnvioDTE>, en el orden del set.
// Detalle del set vigente en docs/INTEGRACION_DTE.md §5.0b.

/**
 * @typedef {Object} CasoSet
 * @property {string} caso - número de caso del SII, ej. '5239166-1'
 * @property {33|56|61} tipoDte
 * @property {Array} detalle - líneas como en buildDte (sin precio = línea de solo texto)
 * @property {Array} [descuentosGlobales]
 * @property {{ caso: string, codRef: 1|2|3, razonRef: string }} [referencia] - documento del set al
 *   que apunta una NC/ND (CodRef 1 anula, 2 corrige texto, 3 corrige montos)
 */

// Detalles reutilizados por las notas de crédito que copian o devuelven ítems de una factura.
const DETALLE_CASO_2 = [
    { nombre: 'Pañuelo AFECTO', cantidad: 829, precioUnitario: 6406, descuentoPct: 10 },
    { nombre: 'ITEM 2 AFECTO', cantidad: 776, precioUnitario: 5456, descuentoPct: 25 },
];
const DETALLE_CASO_3 = [
    { nombre: 'Pintura B&W AFECTO', cantidad: 73, precioUnitario: 7455 },
    { nombre: 'ITEM 2 AFECTO', cantidad: 248, precioUnitario: 4204 },
    { nombre: 'ITEM 3 SERVICIO EXENTO', cantidad: 1, precioUnitario: 35371, indExe: 1 },
];

/** SET BÁSICO, número de atención 5239166 (obtenido 2026-12-16). @type {CasoSet[]} */
export const SET_BASICO_5239166 = [
    {
        caso: '5239166-1',
        tipoDte: 33,
        detalle: [
            { nombre: 'Cajón AFECTO', cantidad: 174, precioUnitario: 3836 },
            { nombre: 'Relleno AFECTO', cantidad: 73, precioUnitario: 6398 },
        ],
    },
    { caso: '5239166-2', tipoDte: 33, detalle: DETALLE_CASO_2 },
    { caso: '5239166-3', tipoDte: 33, detalle: DETALLE_CASO_3 },
    {
        caso: '5239166-4',
        tipoDte: 33,
        detalle: [
            { nombre: 'ITEM 1 AFECTO', cantidad: 459, precioUnitario: 6491 },
            { nombre: 'ITEM 2 AFECTO', cantidad: 194, precioUnitario: 7985 },
            { nombre: 'ITEM 3 SERVICIO EXENTO', cantidad: 2, precioUnitario: 6842, indExe: 1 },
        ],
        descuentosGlobales: [{ tpoMov: 'D', tpoValor: '%', valorDR: 24 }],
    },
    {
        caso: '5239166-5',
        tipoDte: 61,
        // Corrige texto: sin montos, una línea de solo texto (el XSD exige al menos un <Detalle>).
        detalle: [{ nombre: 'Cajón AFECTO' }],
        referencia: { caso: '5239166-1', codRef: 2, razonRef: 'CORRIGE GIRO DEL RECEPTOR' },
    },
    {
        caso: '5239166-6',
        tipoDte: 61,
        // Devolución: cantidades del set con el precio y descuento de la factura del caso 2.
        detalle: [
            { ...DETALLE_CASO_2[0], cantidad: 304 },
            { ...DETALLE_CASO_2[1], cantidad: 526 },
        ],
        referencia: { caso: '5239166-2', codRef: 3, razonRef: 'DEVOLUCION DE MERCADERIAS' },
    },
    {
        caso: '5239166-7',
        tipoDte: 61,
        // Anula la factura del caso 3: la copia completa.
        detalle: DETALLE_CASO_3,
        referencia: { caso: '5239166-3', codRef: 1, razonRef: 'ANULA FACTURA' },
    },
    {
        caso: '5239166-8',
        tipoDte: 56,
        // Anula la NC del caso 5, que no tiene montos: misma línea de solo texto.
        detalle: [{ nombre: 'Cajón AFECTO' }],
        referencia: { caso: '5239166-5', codRef: 1, razonRef: 'ANULA NOTA DE CREDITO ELECTRONICA' },
    },
];

/** Receptor ficticio para el set (en certificación basta un RUT válido). */
export const RECEPTOR_SET = {
    rut: '55666777-2',
    nombre: 'Empresa de Pruebas S.A.',
    giro: 'Servicios juridicos',
    direccion: 'Av. Providencia 1234',
    comuna: 'Santiago',
};

/**
 * Convierte los casos del set en documentos para `buildDte`, con los folios ya asignados y las
 * referencias resueltas (SET en la línea 1; la NC/ND apunta al folio y tipo del caso referenciado).
 * @param {CasoSet[]} casos
 * @param {Map<string, number>} folioPorCaso - folio asignado a cada caso
 * @param {string} fechaEmision - AAAA-MM-DD (también FchRef: todo el set se emite el mismo día)
 * @returns {Array<{ caso: string, tipoDte: number, folio: number, detalle: Array, descuentosGlobales: Array, referencias: Array }>}
 */
export function armarDocumentosSet(casos, folioPorCaso, fechaEmision) {
    const casoPorNumero = new Map(casos.map((c) => [c.caso, c]));
    return casos.map((c) => {
        const folio = folioPorCaso.get(c.caso);
        const referencias = [{ tpoDocRef: 'SET', folioRef: folio, fchRef: fechaEmision, razonRef: `CASO ${c.caso}` }];
        if (c.referencia) {
            const referido = casoPorNumero.get(c.referencia.caso);
            if (!referido) throw new Error(`El caso ${c.caso} referencia a ${c.referencia.caso}, que no está en el set`);
            referencias.push({
                tpoDocRef: referido.tipoDte,
                folioRef: folioPorCaso.get(referido.caso),
                fchRef: fechaEmision,
                codRef: c.referencia.codRef,
                razonRef: c.referencia.razonRef,
            });
        }
        return {
            caso: c.caso,
            tipoDte: c.tipoDte,
            folio,
            detalle: c.detalle,
            descuentosGlobales: c.descuentosGlobales || [],
            referencias,
        };
    });
}

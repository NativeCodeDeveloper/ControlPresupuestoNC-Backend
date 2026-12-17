import { signDocumento } from './signXml.js';
import { timestampChile } from './fechas.js';

// Información Electrónica de Compras y Ventas (IECV): el XML <LibroCompraVenta> que se sube al
// SII por el mismo DTEUpload de los DTE. Formato oficial: LibroCV_v10.xsd (en ./schemas).
//
// Un libro tiene:
//   - <Caratula>: quién envía, período, tipo de libro y de envío.
//   - <ResumenPeriodo>: un <TotalesPeriodo> por tipo de documento (cantidad y montos sumados).
//   - <Detalle>: una fila por documento.
//   - <TmstFirma>, y la <Signature> del <EnvioLibro> como hermana dentro de <LibroCompraVenta>.
//
// En certificación (Set de Pruebas, inst_set_pruebas.pdf) el libro es ESPECIAL/TOTAL con el
// FolioNotificacion que indica el SII (1 ventas, 2 compras) y NroResol 0.

const TASA_IVA = 19;
// Código de "Otros impuestos" del IVA retenido total (factura de compra con retención total).
export const COD_IMP_IVA_RETENIDO_TOTAL = 15;

const XML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const escapeXml = (value, maxLength) => String(value ?? '').slice(0, maxLength).replace(/[&<>"']/g, (c) => XML_ENTITIES[c]);

const tag = (name, value) => (value === undefined || value === null || value === '' ? '' : `<${name}>${value}</${name}>\n`);

const ivaDe = (monto) => Math.round(monto * (TASA_IVA / 100));

/**
 * @typedef {Object} DetalleLibro
 * @property {number} tipoDoc - TpoDoc (33, 56, 61, 30, 60, 46...)
 * @property {number} folio - NroDoc
 * @property {string} fecha - FchDoc, AAAA-MM-DD
 * @property {string} rut - RUTDoc: receptor (ventas) o proveedor (compras)
 * @property {string} [razonSocial]
 * @property {number} [montoExento]
 * @property {number} [montoNeto]
 * @property {number} [iva] - IVA recuperable (MntIVA)
 * @property {{ codigo: number, monto: number }} [ivaNoRecuperable]
 * @property {number} [ivaUsoComun]
 * @property {Array<{ codigo: number, tasa: number, monto: number }>} [otrosImpuestos]
 * @property {number} [ivaRetenidoTotal]
 * @property {number} montoTotal
 */

/**
 * Fila del libro de ventas a partir de un DTE emitido. Las NC/ND van con montos positivos: el SII
 * las resta por su tipo de documento.
 * @param {{ tipoDte: number, folio: number, fechaEmision: string, receptor: { rut: string, nombre?: string }, montos: { montoNeto: number, iva: number, montoExento: number, montoTotal: number } }} dte
 * @returns {DetalleLibro}
 */
export function detalleVenta({ tipoDte, folio, fechaEmision, receptor, montos }) {
    return {
        tipoDoc: tipoDte,
        folio,
        fecha: fechaEmision,
        rut: receptor.rut,
        razonSocial: receptor.nombre,
        montoExento: montos.montoExento,
        montoNeto: montos.montoNeto,
        iva: montos.iva,
        montoTotal: montos.montoTotal,
    };
}

/**
 * Fila del libro de compras: calcula el IVA según cómo se trate el crédito fiscal del documento.
 *   - Normal: IVA recuperable en MntIVA.
 *   - `ivaUsoComun`: el IVA va en IVAUsoComun (no en MntIVA); el crédito proporcional se calcula
 *     en el resumen con el factor de proporcionalidad del período.
 *   - `codIvaNoRecuperable`: el IVA va en IVANoRec con ese código (ej. 4 = entrega gratuita).
 *   - `retencionTotalIva` (factura de compra): el IVA se informa y además se retiene completo
 *     (OtrosImp código 15 + IVARetTotal), así que no suma al total.
 * @param {{ tipoDoc: number, folio: number, fecha: string, rutProveedor: string, montoExento?: number, montoNeto?: number, ivaUsoComun?: boolean, codIvaNoRecuperable?: number, retencionTotalIva?: boolean }} compra
 * @returns {DetalleLibro}
 */
export function detalleCompra({ tipoDoc, folio, fecha, rutProveedor, montoExento = 0, montoNeto = 0, ivaUsoComun = false, codIvaNoRecuperable, retencionTotalIva = false }) {
    const iva = ivaDe(montoNeto);
    const detalle = { tipoDoc, folio, fecha, rut: rutProveedor, montoExento, montoNeto };

    if (ivaUsoComun) detalle.ivaUsoComun = iva;
    else if (codIvaNoRecuperable) detalle.ivaNoRecuperable = { codigo: codIvaNoRecuperable, monto: iva };
    else detalle.iva = iva;

    if (retencionTotalIva) {
        detalle.otrosImpuestos = [{ codigo: COD_IMP_IVA_RETENIDO_TOTAL, tasa: TASA_IVA, monto: iva }];
        detalle.ivaRetenidoTotal = iva;
    }

    detalle.montoTotal = montoExento + montoNeto + iva - (detalle.ivaRetenidoTotal || 0);
    return detalle;
}

/**
 * Totales del período por tipo de documento (<TotalesPeriodo>), ordenados por tipo.
 * @param {DetalleLibro[]} detalles
 * @param {{ factorProporcionalidad?: number }} [opciones] - FctProp del IVA de uso común (ej. 0.6)
 */
export function resumirPeriodo(detalles, { factorProporcionalidad } = {}) {
    const porTipo = new Map();
    for (const d of detalles) {
        if (!porTipo.has(d.tipoDoc)) {
            porTipo.set(d.tipoDoc, {
                tipoDoc: d.tipoDoc, cantidad: 0, montoExento: 0, montoNeto: 0, iva: 0,
                ivaNoRecuperable: new Map(), ivaUsoComun: 0, otrosImpuestos: new Map(), ivaRetenidoTotal: 0, montoTotal: 0,
            });
        }
        const t = porTipo.get(d.tipoDoc);
        t.cantidad++;
        t.montoExento += d.montoExento || 0;
        t.montoNeto += d.montoNeto || 0;
        t.iva += d.iva || 0;
        t.ivaUsoComun += d.ivaUsoComun || 0;
        t.ivaRetenidoTotal += d.ivaRetenidoTotal || 0;
        t.montoTotal += d.montoTotal;
        if (d.ivaNoRecuperable) {
            const { codigo, monto } = d.ivaNoRecuperable;
            const acumulado = t.ivaNoRecuperable.get(codigo) || { operaciones: 0, monto: 0 };
            t.ivaNoRecuperable.set(codigo, { operaciones: acumulado.operaciones + 1, monto: acumulado.monto + monto });
        }
        for (const { codigo, monto } of d.otrosImpuestos || []) {
            t.otrosImpuestos.set(codigo, (t.otrosImpuestos.get(codigo) || 0) + monto);
        }
    }

    return [...porTipo.values()]
        .sort((a, b) => a.tipoDoc - b.tipoDoc)
        .map((t) => {
            if (t.ivaUsoComun && !factorProporcionalidad) {
                throw new Error(`Hay IVA de uso común en documentos tipo ${t.tipoDoc} y falta el factor de proporcionalidad`);
            }
            return {
                ...t,
                factorProporcionalidad: t.ivaUsoComun ? factorProporcionalidad : null,
                creditoIvaUsoComun: t.ivaUsoComun ? Math.round(t.ivaUsoComun * factorProporcionalidad) : 0,
            };
        });
}

// Orden de los elementos según LibroCV_v10.xsd (TotalesPeriodo).
function buildTotalesPeriodo(t) {
    const ivaNoRecXml = [...t.ivaNoRecuperable]
        .map(([codigo, { operaciones, monto }]) =>
            `<TotIVANoRec>\n${tag('CodIVANoRec', codigo)}${tag('TotOpIVANoRec', operaciones)}${tag('TotMntIVANoRec', monto)}</TotIVANoRec>\n`)
        .join('');
    const otrosImpXml = [...t.otrosImpuestos]
        .map(([codigo, monto]) => `<TotOtrosImp>\n${tag('CodImp', codigo)}${tag('TotMntImp', monto)}</TotOtrosImp>\n`)
        .join('');
    return (
        `<TotalesPeriodo>\n` +
        tag('TpoDoc', t.tipoDoc) +
        tag('TotDoc', t.cantidad) +
        tag('TotMntExe', t.montoExento) +
        tag('TotMntNeto', t.montoNeto) +
        tag('TotMntIVA', t.iva) +
        ivaNoRecXml +
        (t.ivaUsoComun ? tag('TotIVAUsoComun', t.ivaUsoComun) + tag('FctProp', t.factorProporcionalidad) + tag('TotCredIVAUsoComun', t.creditoIvaUsoComun) : '') +
        otrosImpXml +
        (t.ivaRetenidoTotal ? tag('TotIVARetTotal', t.ivaRetenidoTotal) : '') +
        tag('TotMntTotal', t.montoTotal) +
        `</TotalesPeriodo>\n`
    );
}

// Orden de los elementos según LibroCV_v10.xsd (Detalle). Los montos en 0 se omiten, salvo
// MntTotal, que va siempre. Un documento sin montos (NC/ND que solo corrige texto) se informa con
// MntExe 0: el SII exige al menos uno de MntNeto/MntExe/MntIVA en cada fila ("LBR-3 Error en
// Detalle - Falta [MntNeto MntExe MntIVA]", Track 0266289390, 2026-12-17).
function buildDetalle(d) {
    const sinMontos = !d.montoExento && !d.montoNeto;
    const otrosImpXml = (d.otrosImpuestos || [])
        .map((o) => `<OtrosImp>\n${tag('CodImp', o.codigo)}${tag('TasaImp', o.tasa)}${tag('MntImp', o.monto)}</OtrosImp>\n`)
        .join('');
    return (
        `<Detalle>\n` +
        tag('TpoDoc', d.tipoDoc) +
        tag('NroDoc', d.folio) +
        (d.montoNeto ? tag('TasaImp', TASA_IVA) : '') +
        tag('FchDoc', d.fecha) +
        tag('RUTDoc', d.rut) +
        (d.razonSocial ? tag('RznSoc', escapeXml(d.razonSocial, 50)) : '') +
        (d.montoExento || sinMontos ? tag('MntExe', d.montoExento || 0) : '') +
        (d.montoNeto ? tag('MntNeto', d.montoNeto) : '') +
        (d.iva ? tag('MntIVA', d.iva) : '') +
        (d.ivaNoRecuperable ? `<IVANoRec>\n${tag('CodIVANoRec', d.ivaNoRecuperable.codigo)}${tag('MntIVANoRec', d.ivaNoRecuperable.monto)}</IVANoRec>\n` : '') +
        (d.ivaUsoComun ? tag('IVAUsoComun', d.ivaUsoComun) : '') +
        otrosImpXml +
        (d.ivaRetenidoTotal ? tag('IVARetTotal', d.ivaRetenidoTotal) : '') +
        tag('MntTotal', d.montoTotal) +
        `</Detalle>\n`
    );
}

/**
 * Arma el <LibroCompraVenta> completo, sin firmar (la firma la agrega `firmarLibro`).
 * @param {Object} params
 * @param {'VENTA'|'COMPRA'} params.tipoOperacion
 * @param {string} params.rutEmisor - RutEmisorLibro
 * @param {string} params.rutEnvia - titular del certificado que firma
 * @param {string} params.periodo - PeriodoTributario, AAAA-MM
 * @param {string} params.fchResol
 * @param {number} params.nroResol - 0 en certificación
 * @param {'MENSUAL'|'ESPECIAL'|'RECTIFICA'} params.tipoLibro
 * @param {'TOTAL'|'PARCIAL'|'FINAL'|'AJUSTE'} params.tipoEnvio
 * @param {number} [params.folioNotificacion] - obligatorio en libros ESPECIAL
 * @param {DetalleLibro[]} params.detalles
 * @param {number} [params.factorProporcionalidad]
 * @param {string} params.envioId - atributo ID del <EnvioLibro> (referenciado por la firma)
 * @returns {string}
 */
export function buildLibroCompraVenta({ tipoOperacion, rutEmisor, rutEnvia, periodo, fchResol, nroResol, tipoLibro, tipoEnvio, folioNotificacion, detalles, factorProporcionalidad, envioId }) {
    if (!/^\d{4}-\d{2}$/.test(periodo)) throw new Error(`Período tributario inválido: ${periodo} (formato AAAA-MM)`);
    if (tipoLibro === 'ESPECIAL' && !folioNotificacion) throw new Error('Un libro ESPECIAL requiere el FolioNotificacion que indicó el SII');
    const fueraDelPeriodo = detalles.filter((d) => !d.fecha.startsWith(periodo));
    if (fueraDelPeriodo.length) {
        throw new Error(`Documentos fuera del período ${periodo}: ${fueraDelPeriodo.map((d) => `${d.tipoDoc}#${d.folio}`).join(', ')}`);
    }

    const caratula =
        `<Caratula>\n` +
        tag('RutEmisorLibro', rutEmisor) +
        tag('RutEnvia', rutEnvia) +
        tag('PeriodoTributario', periodo) +
        tag('FchResol', fchResol) +
        tag('NroResol', nroResol) +
        tag('TipoOperacion', tipoOperacion) +
        tag('TipoLibro', tipoLibro) +
        tag('TipoEnvio', tipoEnvio) +
        tag('FolioNotificacion', folioNotificacion) +
        `</Caratula>\n`;
    const resumen = `<ResumenPeriodo>\n${resumirPeriodo(detalles, { factorProporcionalidad }).map(buildTotalesPeriodo).join('')}</ResumenPeriodo>\n`;

    return (
        `<?xml version="1.0" encoding="ISO-8859-1"?>\n` +
        `<LibroCompraVenta xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
        `xsi:schemaLocation="http://www.sii.cl/SiiDte LibroCV_v10.xsd" version="1.0">\n` +
        `<EnvioLibro ID="${envioId}">\n` +
        caratula +
        resumen +
        detalles.map(buildDetalle).join('') +
        tag('TmstFirma', timestampChile()) +
        `</EnvioLibro>\n` +
        `</LibroCompraVenta>`
    );
}

/**
 * Firma el <EnvioLibro> en sitio, con el libro ya completo: la <Signature> queda justo después,
 * dentro de <LibroCompraVenta> (mismo esquema que el SetDTE, ver envioDte.firmarSetDteEnSitio).
 * @param {string} libroXml - resultado de `buildLibroCompraVenta`
 * @param {string} envioId
 * @param {Object} pemData - certificado del emisor, ver signXml.pfxToPem
 * @returns {string}
 */
export function firmarLibro(libroXml, envioId, pemData) {
    return signDocumento(libroXml, pemData, envioId, {
        location: { reference: `//*[@ID='${envioId}']`, action: 'after' },
    });
}

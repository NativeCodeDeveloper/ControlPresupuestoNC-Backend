import { signDocumento } from './signXml.js';
import { timestampChile } from './fechas.js';

// Sobre de envío (EnvioDTE): agrupa uno o más DTE (ya firmados por dteXml.firmarDte) para
// enviarlos al SII en un solo archivo. Referencia: Instructivo Técnico Factura Electrónica, Anexo
// 3.2/3.3. Máximo 2.000 documentos por envío (Factura, Anexo 3.3.4).
//
// IMPORTANTE (confirmado contra el validador de schema real del SII, 2026-07-19): este sobre
// <EnvioDTE> es válido para TipoDTE ∈ {33,34,43,46,52,56,61,110,111,112} — NO para Boleta (39).
// El schema del SII rechaza explícitamente TipoDTE=39 aquí ("cvc-enumeration-valid"). Boleta
// Electrónica usa un sobre y trámite de envío separados (<EnvioBOLETA>, Formato Boletas
// Electrónicas v4.00) — todavía no implementado en este archivo. No usar estas funciones para
// Boleta hasta construir ese sobre específico.

const tag = (name, value) => (value === undefined || value === null || value === '' ? '' : `<${name}>${value}</${name}>\n`);

/**
 * Arma la <Caratula> del envío: identifica emisor, quién envía, y totales por tipo de documento.
 * @param {Object} params
 * @param {string} params.rutEmisor
 * @param {string} params.rutEnvia - RUT de la persona/firmante que envía (puede ser el mismo emisor)
 * @param {string} [params.rutReceptor='60803000-K'] - RUT del SII como receptor del envío
 * @param {string} params.fchResol - fecha de la Resolución SII que autoriza al emisor (AAAA-MM-DD).
 *   Es la Resolución real del contribuyente (visible en "Actualización de datos empresa
 *   autorizada" del portal SII), NO necesariamente 0/hoy — confirmar con el usuario, no asumir
 *   "0 = autorización por folios" (NATIVECODE SPA, por ejemplo, tiene Resolución N°99 de 2014).
 * @param {number} [params.nroResol=0] - número de la Resolución SII (0 solo si de verdad no hay
 *   una Resolución numerada asignada al contribuyente)
 * @param {Array<{ tipoDte: number, cantidad: number }>} params.subtotales
 */
export function buildCaratula({ rutEmisor, rutEnvia, rutReceptor = '60803000-K', fchResol, nroResol = 0, subtotales }) {
    if (!fchResol) {
        // Obligatorio por schema (cvc-complex-type.2.4.a), incluso con NroResol=0 (autorización
        // por folios, sin número de resolución) — confirmado contra el validador real del SII
        // al recibir "Invalid content was found starting with element 'NroResol'. One of
        // '{FchResol}' is expected" en la primera prueba real (2026-07-19).
        throw new Error('buildCaratula requiere fchResol (fecha de autorización SII), incluso con nroResol=0');
    }
    const timestamp = timestampChile();
    // OJO: dentro de <SubTotDTE> el tag correcto es <TpoDTE>, no <TipoDTE> (ese nombre solo es
    // correcto dentro de <IdDoc> del propio DTE) — confirmado contra el validador real del SII
    // ("Invalid content... One of '{TpoDTE}' is expected", 2026-07-19).
    const subtotalesXml = subtotales
        .map((s) => `<SubTotDTE>\n${tag('TpoDTE', s.tipoDte)}${tag('NroDTE', s.cantidad)}</SubTotDTE>\n`)
        .join('');

    return (
        `<Caratula version="1.0">\n` +
        tag('RutEmisor', rutEmisor) +
        tag('RutEnvia', rutEnvia) +
        tag('RutReceptor', rutReceptor) +
        tag('FchResol', fchResol) +
        tag('NroResol', nroResol) +
        tag('TmstFirmaEnv', timestamp) +
        subtotalesXml +
        `</Caratula>`
    );
}

/**
 * Arma el sobre <EnvioDTE> completo (carátula + los <DTE> ya firmados por `dteXml.firmarDte()`),
 * con todos sus atributos finales (incluido xsi:schemaLocation) ya en su lugar, pero sin firmar
 * todavía el <SetDTE> -- eso lo hace `firmarSetDteEnSitio`. Los DTE se insertan tal cual, sin
 * tocar su contenido: cualquier cambio después de firmarlos invalida su firma.
 * @param {Object} params
 * @param {string} params.rutEmisor
 * @param {string} params.rutEnvia
 * @param {string} [params.rutReceptor]
 * @param {string} params.fchResol
 * @param {number} [params.nroResol]
 * @param {Array<{ dteXmlFirmado: string, tipoDte: number }>} params.documentos
 * @param {string} [params.envioId]
 * @returns {{ envioXmlSinFirmar: string, envioId: string }}
 */
export function buildEnvioDte({ rutEmisor, rutEnvia, rutReceptor, fchResol, nroResol, documentos, envioId = 'SetDoc' }) {
    const cantidadesPorTipo = new Map();
    for (const d of documentos) cantidadesPorTipo.set(d.tipoDte, (cantidadesPorTipo.get(d.tipoDte) || 0) + 1);
    const subtotales = [...cantidadesPorTipo.entries()].map(([tipoDte, cantidad]) => ({ tipoDte, cantidad }));

    const caratulaXml = buildCaratula({ rutEmisor, rutEnvia, rutReceptor, fchResol, nroResol, subtotales });
    // Un <?xml?> anidado dentro de <EnvioDTE> es inválido (bug real 2026-07-19) -- se quita por si
    // viene un DTE armado con buildYFirmarDte (el prólogo no forma parte de lo firmado).
    const dtesXml = documentos
        .map((d) => d.dteXmlFirmado.replace(/^\s*<\?xml[^?]*\?>\s*/, ''))
        .join('\n');

    // xmlns declarado directamente aquí (no solo en <EnvioDTE>) -- el elemento referenciado por la
    // firma del sobre (SetDTE) debe declarar su propio namespace, no heredarlo del ancestro (ver
    // verify.js §4).
    const setDte = `<SetDTE xmlns="http://www.sii.cl/SiiDte" ID="${envioId}">\n${caratulaXml}\n${dtesXml}\n</SetDTE>`;

    const envioXmlSinFirmar =
        `<?xml version="1.0" encoding="ISO-8859-1"?>\n` +
        `<EnvioDTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
        `xsi:schemaLocation="http://www.sii.cl/SiiDte EnvioDTE_v10.xsd" version="1.0">\n` +
        setDte +
        `\n</EnvioDTE>`;

    return { envioXmlSinFirmar, envioId };
}

/**
 * Firma el <SetDTE> "en sitio": con el sobre ya ensamblado en su forma final (xsi:schemaLocation
 * incluido), insertando la <Signature> justo después del SetDTE, dentro de <EnvioDTE>.
 *
 * El SetDTE sí se firma en sitio (y los DTE no, ver dteXml.firmarDte) porque el SII valida la
 * firma del sobre con el <EnvioDTE> completo: el `xmlns:xsi` heredado tiene que estar en el
 * contexto al firmar. Confirmado contra el SII real: con este esquema el sobre llega a
 * `EPR - Envío Procesado` (2026-07-19).
 *
 * @param {string} envioXmlSinFirmar - resultado de `buildEnvioDte`
 * @param {string} envioId
 * @param {Object} pemData - certificado del emisor, ver signXml.pfxToPem
 * @returns {string} el <EnvioDTE> completo, firmado
 */
export function firmarSetDteEnSitio(envioXmlSinFirmar, envioId, pemData) {
    return signDocumento(envioXmlSinFirmar, pemData, envioId, {
        location: { reference: `//*[@ID='${envioId}']`, action: 'after' },
    });
}

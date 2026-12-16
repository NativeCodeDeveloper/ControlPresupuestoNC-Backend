import { signDocumento } from './signXml.js';
import { timestampChile } from './fechas.js';

// Sobre de envío <EnvioDTE>: agrupa uno o más DTE ya firmados (dteXml.firmarDte) en un solo
// archivo para el SII. Instructivo Técnico Factura Electrónica, Anexo 3.2/3.3; máximo 2.000
// documentos por envío.
//
// Solo sirve para TipoDTE 33, 34, 43, 46, 52, 56, 61, 110, 111 y 112: el schema rechaza Boleta
// (39/41), que va en su propio sobre <EnvioBOLETA> por la API REST de boletas (no implementado).

const tag = (name, value) => (value === undefined || value === null || value === '' ? '' : `<${name}>${value}</${name}>\n`);

/**
 * Arma la <Caratula> del envío: identifica emisor, quién envía, y totales por tipo de documento.
 * @param {Object} params
 * @param {string} params.rutEmisor
 * @param {string} params.rutEnvia - RUT del titular del certificado que firma y envía (con perfil
 *   "Enviar Documentos" en Mantención de usuarios), no necesariamente el de la empresa
 * @param {string} [params.rutReceptor='60803000-K'] - RUT del SII como receptor del envío
 * @param {string} params.fchResol - fecha de la Resolución SII (AAAA-MM-DD); obligatoria por schema
 * @param {number} [params.nroResol=0] - 0 en certificación (valor fijo según el manual del SII);
 *   en producción, el número de la Resolución de la empresa
 * @param {Array<{ tipoDte: number, cantidad: number }>} params.subtotales
 */
export function buildCaratula({ rutEmisor, rutEnvia, rutReceptor = '60803000-K', fchResol, nroResol = 0, subtotales }) {
    if (!fchResol) {
        throw new Error('buildCaratula requiere fchResol (fecha de autorización SII), incluso con nroResol=0');
    }
    const timestamp = timestampChile();
    // En <SubTotDTE> el tag es <TpoDTE>; <TipoDTE> solo existe dentro de <IdDoc>.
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

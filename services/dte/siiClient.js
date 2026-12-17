import https from 'https';
import crypto from 'crypto';
import { signWholeDocument } from './signXml.js';

// Cliente de los webservices del SII para factura electrónica (no Boleta, que usa API REST):
//   - Autenticación: CrSeed.jws (semilla) + GetTokenFromSeed.jws (token).
//   - Envío: POST multipart a /cgi_dte/UPL/DTEUpload (manual OI2003_UPDTE_MDE).
//   - Estado: QueryEstUp.jws (contadores del envío), QueryEstDte.jws (un documento puntual) y
//     wsDTECorreo (reenvío del correo de resultado).
// Todo probado contra maullin.sii.cl (certificación). Ver docs/INTEGRACION_DTE.md §4.1.

const SII_HOSTS = {
    certificacion: 'maullin.sii.cl',
    produccion: 'palena.sii.cl',
};

const SOAP_NS = 'http://DefaultNamespace';

function soapEnvelope(bodyXml) {
    return (
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" ` +
        `xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
        `<soapenv:Body>${bodyXml}</soapenv:Body></soapenv:Envelope>`
    );
}

async function soapCall(url, bodyXml, soapAction) {
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'text/xml; charset=UTF-8',
            SOAPAction: soapAction,
        },
        body: soapEnvelope(bodyXml),
    });
    const text = await res.text();
    if (!res.ok) {
        throw new Error(`SII webservice ${url} respondió ${res.status}: ${text.slice(0, 500)}`);
    }
    return text;
}

// Extrae el contenido de un tag XML por nombre, sin depender de un parser estricto — el SOAP
// response envuelve el XML de respuesta del SII como string escapado dentro de *Return. El
// servidor SOAP del SII (Axis/Java) antepone un prefijo de namespace variable al tag raíz de la
// respuesta (ej. <ns1:getSeedReturn>, confirmado contra la respuesta real de CrSeed.jws) — el
// prefijo exacto no está garantizado, así que se acepta cualquiera.
function extractTag(xml, tagName) {
    const match = xml.match(new RegExp(`<(?:[\\w.-]+:)?${tagName}[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${tagName}>`, 'i'));
    return match ? match[1].trim() : null;
}

function decodeXmlEntities(str) {
    return str
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
}

/**
 * Obtiene una semilla (válida ~2 minutos) del SII, primer paso de la autenticación automática.
 * @param {'certificacion'|'produccion'} ambiente
 * @returns {Promise<string>} la semilla (string numérico)
 */
export async function getSemilla(ambiente = 'certificacion') {
    const host = SII_HOSTS[ambiente];
    const url = `https://${host}/DTEWS/CrSeed.jws`;
    const soapResponse = await soapCall(url, `<getSeed xmlns="${SOAP_NS}"/>`, '');
    const returnXml = decodeXmlEntities(extractTag(soapResponse, 'getSeedReturn') || '');
    const semilla = extractTag(returnXml, 'SEMILLA');
    const estado = extractTag(returnXml, 'ESTADO');
    if (!semilla) {
        throw new Error(`No se pudo obtener semilla del SII (estado=${estado ?? 'desconocido'}): ${returnXml.slice(0, 300)}`);
    }
    return semilla;
}

/**
 * Firma la semilla con el certificado del emisor, según el formato exigido por getToken.
 * @param {string} semilla
 * @param {{ privateKeyPem, certPem, certificate }} pemData
 * @returns {string} XML firmado, listo para enviar a getToken
 */
export function firmarSemilla(semilla, pemData) {
    const xml = `<getToken><item><Semilla>${semilla}</Semilla></item></getToken>`;
    return signWholeDocument(xml, pemData);
}

/**
 * Canjea la semilla firmada por un token de sesión.
 * @param {string} semillaFirmadaXml
 * @param {'certificacion'|'produccion'} ambiente
 * @returns {Promise<string>} el token
 */
export async function getToken(semillaFirmadaXml, ambiente = 'certificacion') {
    const host = SII_HOSTS[ambiente];
    const url = `https://${host}/DTEWS/GetTokenFromSeed.jws`;
    const escaped = semillaFirmadaXml
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const soapResponse = await soapCall(url, `<getToken xmlns="${SOAP_NS}"><pszXml>${escaped}</pszXml></getToken>`, '');
    const returnXml = decodeXmlEntities(extractTag(soapResponse, 'getTokenReturn') || '');
    const token = extractTag(returnXml, 'TOKEN');
    const estado = extractTag(returnXml, 'ESTADO');
    if (!token) {
        throw new Error(`No se pudo obtener token del SII (estado=${estado ?? 'desconocido'}): ${returnXml.slice(0, 300)}`);
    }
    return token;
}

/**
 * Flujo completo de autenticación: semilla -> firma -> token.
 * @param {{ privateKeyPem, certPem, certificate }} pemData
 * @param {'certificacion'|'produccion'} ambiente
 * @returns {Promise<string>} token
 */
export async function obtenerToken(pemData, ambiente = 'certificacion') {
    const semilla = await getSemilla(ambiente);
    const semillaFirmada = firmarSemilla(semilla, pemData);
    return getToken(semillaFirmada, ambiente);
}

/**
 * Interpreta el texto crudo que devuelve DTEUpload. Distingue explícitamente "no se encontró un
 * <STATUS>" (respuesta inesperada — ej. la página HTML de error genérica que el SII devuelve
 * cuando el archivo ni siquiera pasa su chequeo inicial) de "<STATUS>0</STATUS>" (aceptado). Esto
 * importa porque `Number(null)` da `0` en JS — confundir ambos casos haría que un envío que jamás
 * llegó a procesarse quedara marcado como exitoso. Confirmado en la primera prueba real contra el
 * SII (respuesta HTML sin STATUS ni TRACKID, ver docs/INTEGRACION_DTE.md §2.7).
 * @param {string} text
 * @returns {{ status: number|null, trackId: string|null }}
 */
export function parseUploadResponse(text) {
    const statusRaw = extractTag(text, 'STATUS');
    const status = statusRaw !== null ? Number(statusRaw) : null;
    const trackId = extractTag(text, 'TRACKID');
    return { status, trackId };
}

/**
 * Convierte el XML (string JS) a los bytes ISO-8859-1 reales que declara su propio prólogo
 * (`<?xml ... encoding="ISO-8859-1"?>`). `Buffer.from(str, 'latin1')` toma el byte bajo de cada
 * unidad UTF-16 -- válido solo si todos los caracteres están en el rango Latin-1 (0x00-0xFF, que
 * cubre tildes/ñ del español); cualquier carácter fuera de ese rango se truncaría en silencio, así
 * que se valida explícitamente antes de convertir.
 * @param {string} xmlString
 * @returns {Buffer}
 */
export function xmlComoBytesIso88591(xmlString) {
    for (let i = 0; i < xmlString.length; i++) {
        if (xmlString.charCodeAt(i) > 0xff) {
            throw new Error(
                `El XML contiene un carácter fuera del rango ISO-8859-1 (código ${xmlString.charCodeAt(i)}, posición ${i}) — no se puede enviar con el encoding declarado en el prólogo.`
            );
        }
    }
    return Buffer.from(xmlString, 'latin1');
}

/**
 * Envía un XML ya firmado al SII vía upload (multipart/form-data): un sobre <EnvioDTE> o un libro
 * <LibroCompraVenta> (IECV), que usan el mismo DTEUpload.
 * Referencia: Manual Desarrollador Externo — Envío Automático DTE (OI2003_UPDTE_MDE), Cap. 2.
 * @param {Object} params
 * @param {string} params.envioXmlFirmado - el <EnvioDTE> o <LibroCompraVenta> firmado completo
 * @param {string} [params.nombreArchivo='EnvioDTE.xml']
 * @param {string} params.rutEnvia - RUT (sin DV) de quien envía
 * @param {string} params.dvEnvia - dígito verificador de quien envía
 * @param {string} params.rutCompania - RUT (sin DV) de la empresa emisora
 * @param {string} params.dvCompania - dígito verificador de la empresa
 * @param {string} params.token
 * @param {'certificacion'|'produccion'} [params.ambiente]
 * @returns {Promise<{ status: number|null, trackId: string|null, raw: string }>}
 */
export async function enviarSetDte({ envioXmlFirmado, nombreArchivo = 'EnvioDTE.xml', rutEnvia, dvEnvia, rutCompania, dvCompania, token, ambiente = 'certificacion' }) {
    const { status: httpStatus, text } = await postMultipartConexionNueva(`https://${SII_HOSTS[ambiente]}/cgi_dte/UPL/DTEUpload`, {
        campos: { rutSender: rutEnvia, dvSender: dvEnvia, rutCompany: rutCompania, dvCompany: dvCompania },
        // Bytes ISO-8859-1 reales, como declara el prólogo: en UTF-8 las tildes/ñ llegarían
        // corruptas al SII y romperían la firma (bug #9, INTEGRACION_DTE.md).
        archivo: { campo: 'archivo', nombre: nombreArchivo, tipo: 'text/xml', datos: xmlComoBytesIso88591(envioXmlFirmado) },
        headers: {
            Cookie: `TOKEN=${token}`,
            // "PROG 1.0" en el User-Agent hace que el SII responda XML (STATUS/TRACKID) en vez
            // de la página HTML para navegadores (manual OI2003_UPDTE_MDE, figura 2.3).
            'User-Agent': 'Mozilla/4.0 (compatible; PROG 1.0; Windows NT 5.0)',
        },
    });
    const { status, trackId } = parseUploadResponse(text);
    return { status, trackId, httpStatus, raw: text };
}

/**
 * POST multipart/form-data por una conexión TLS NUEVA (agent: false, sin keep-alive).
 *
 * Por qué no `fetch`: reutiliza la conexión abierta al pedir el token (mismo host) y el SII la
 * cierra a mitad de la subida ("SocketError: other side closed", sin respuesta ni Track ID). Pasó
 * dos veces (folio 33 #2 el 2026-12-15 y el Set Básico el 2026-12-16); en ambos casos el SII
 * confirmó con QueryEstDte que no recibió nada ("FAU - DTE No Recibido").
 *
 * @param {string} url
 * @param {{ campos: Object<string,string>, archivo: { campo: string, nombre: string, tipo: string, datos: Buffer }, headers: Object }} params
 * @returns {Promise<{ status: number, text: string }>}
 */
export function postMultipartConexionNueva(url, { campos, archivo, headers }) {
    const boundary = `----NativeCodeDTE${crypto.randomBytes(12).toString('hex')}`;
    const partes = Object.entries(campos).map(([nombre, valor]) =>
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${nombre}"\r\n\r\n${valor}\r\n`, 'latin1'));
    partes.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${archivo.campo}"; filename="${archivo.nombre}"\r\nContent-Type: ${archivo.tipo}\r\n\r\n`, 'latin1'),
        archivo.datos,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'),
    );
    const cuerpo = Buffer.concat(partes);

    return new Promise((resolve, reject) => {
        const req = https.request(url, {
            method: 'POST',
            agent: false,
            headers: {
                ...headers,
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': cuerpo.length,
                Connection: 'close',
            },
            timeout: 120_000,
        }, (res) => {
            const trozos = [];
            res.on('data', (t) => trozos.push(t));
            res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(trozos).toString('latin1') }));
            res.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('El SII no respondió en 120 s')));
        req.on('error', reject);
        req.end(cuerpo);
    });
}

/**
 * Estado de UN documento en el SII (QueryEstDte.jws). Sirve para saber si un documento llegó,
 * por ejemplo tras un envío que falló sin Track ID: "FAU" = no recibido (el folio sigue libre en
 * el SII), "DOK" = recibido y los datos cuadran, "DNK" = recibido con datos distintos.
 * @param {Object} params
 * @param {string} params.rutConsultante - RUT sin DV de quien consulta (titular del certificado)
 * @param {string} params.dvConsultante
 * @param {string} params.rutCompania
 * @param {string} params.dvCompania
 * @param {string} params.rutReceptor
 * @param {string} params.dvReceptor
 * @param {number} params.tipoDte
 * @param {number} params.folio
 * @param {string} params.fechaEmision - AAAA-MM-DD
 * @param {number} params.montoTotal
 * @param {string} params.token
 * @param {'certificacion'|'produccion'} [params.ambiente]
 * @returns {Promise<{ estado: string|null, glosa: string|null, raw: string }>}
 */
export async function consultarEstadoDte({ rutConsultante, dvConsultante, rutCompania, dvCompania, rutReceptor, dvReceptor, tipoDte, folio, fechaEmision, montoTotal, token, ambiente = 'certificacion' }) {
    const [anio, mes, dia] = fechaEmision.split('-');
    const body =
        `<getEstDte xmlns="${SOAP_NS}">` +
        `<RutConsultante>${rutConsultante}</RutConsultante><DvConsultante>${dvConsultante}</DvConsultante>` +
        `<RutCompania>${rutCompania}</RutCompania><DvCompania>${dvCompania}</DvCompania>` +
        `<RutReceptor>${rutReceptor}</RutReceptor><DvReceptor>${dvReceptor}</DvReceptor>` +
        `<TipoDte>${tipoDte}</TipoDte><FolioDte>${folio}</FolioDte>` +
        `<FechaEmisionDte>${dia}${mes}${anio}</FechaEmisionDte><MontoDte>${montoTotal}</MontoDte>` +
        `<Token>${token}</Token></getEstDte>`;
    const soapResponse = await soapCall(`https://${SII_HOSTS[ambiente]}/DTEWS/QueryEstDte.jws`, body, '');
    const raw = decodeXmlEntities(extractTag(soapResponse, 'getEstDteReturn') || '');
    return { estado: extractTag(raw, 'ESTADO'), glosa: extractTag(raw, 'GLOSA_ESTADO') || extractTag(raw, 'GLOSA_ERR'), raw };
}

/**
 * Contadores de documentos de una respuesta de QueryEstUp. Un envío con varios tipos de documento
 * trae un bloque por tipo (<TIPO_DOCTO>33</TIPO_DOCTO><INFORMADOS>…, luego 56, 61…): se suman todos.
 * @param {string} xml
 * @returns {{ informados: number|null, aceptados: number|null, rechazados: number|null, reparos: number|null }}
 */
export function contadoresEstadoEnvio(xml) {
    const sumar = (tag) => {
        const valores = [...xml.matchAll(new RegExp(`<(?:[\\w.-]+:)?${tag}>\\s*(\\d+)\\s*<`, 'g'))].map((m) => Number(m[1]));
        return valores.length ? valores.reduce((total, n) => total + n, 0) : null;
    };
    return { informados: sumar('INFORMADOS'), aceptados: sumar('ACEPTADOS'), rechazados: sumar('RECHAZADOS'), reparos: sumar('REPAROS') };
}

/**
 * Consulta el estado de un envío por su Track ID (QueryEstUp.jws). Devuelve el estado del envío
 * y los contadores por documento; el motivo de cada rechazo solo viene en el correo de resultado
 * (ver `reenviarCorreoResultado`).
 * @param {Object} params
 * @param {string} params.trackId
 * @param {string} params.rutCompania
 * @param {string} params.dvCompania
 * @param {string} params.token
 * @param {'certificacion'|'produccion'} [params.ambiente]
 */
export async function consultarEstadoEnvio({ trackId, rutCompania, dvCompania, token, ambiente = 'certificacion' }) {
    const host = SII_HOSTS[ambiente];
    const url = `https://${host}/DTEWS/QueryEstUp.jws`;
    const body =
        `<getEstUp xmlns="${SOAP_NS}">` +
        `<RutEmpresa>${rutCompania}</RutEmpresa><DvEmpresa>${dvCompania}</DvEmpresa>` +
        `<Token>${token}</Token><TrackId>${trackId}</TrackId>` +
        `</getEstUp>`;
    const soapResponse = await soapCall(url, body, '');
    const returnXml = decodeXmlEntities(extractTag(soapResponse, 'getEstUpReturn') || '');
    return {
        estado: extractTag(returnXml, 'ESTADO'),
        glosa: extractTag(returnXml, 'GLOSA') || extractTag(returnXml, 'ESTADO_MSG'),
        ...contadoresEstadoEnvio(returnXml),
        raw: returnXml,
    };
}

/**
 * Pide al SII que reenvíe el correo "Resultado de Validación de Envío de DTE" de un Track ID al
 * e-mail de contacto SII de la empresa. Ese correo es el ÚNICO lugar con el motivo de rechazo de
 * cada documento (ej. "HED-3-845 Sin Dirección del Receptor"); QueryEstUp solo trae contadores.
 * WSDL: https://maullin.sii.cl/DTEWS/services/wsDTECorreo?wsdl (operación reenvioCorreo).
 * @param {Object} params
 * @param {string} params.trackId
 * @param {string} params.rutCompania - RUT sin DV
 * @param {string} params.dvCompania
 * @param {string} params.token
 * @param {'certificacion'|'produccion'} [params.ambiente]
 * @returns {Promise<{ ok: boolean, estado: string|null, raw: string }>} ESTADO 0 = reenvío aceptado
 */
export async function reenviarCorreoResultado({ trackId, rutCompania, dvCompania, token, ambiente = 'certificacion' }) {
    const url = `https://${SII_HOSTS[ambiente]}/DTEWS/services/wsDTECorreo`;
    const body =
        `<reenvioCorreo xmlns="${SOAP_NS}">` +
        `<Token>${token}</Token><RutEmpresa>${rutCompania}</RutEmpresa>` +
        `<DvEmpresa>${dvCompania}</DvEmpresa><TrackId>${trackId}</TrackId>` +
        `</reenvioCorreo>`;
    const soapResponse = await soapCall(url, body, '');
    const raw = decodeXmlEntities(extractTag(soapResponse, 'reenvioCorreoReturn') || '');
    const estado = extractTag(raw, 'ESTADO');
    return { ok: estado === '0', estado, raw };
}

// Estados intermedios del envío (todavía en revisión): REC recibido, SOK schema OK, CRT
// carátula OK, FOK firma del envío OK, PDR en proceso. Manual OI2003_UPDTE_MDE, tabla de estados.
const ESTADOS_EN_PROCESO = new Set(['REC', 'SOK', 'CRT', 'FOK', 'PDR', 'PRD']);
/** ¿El SII todavía está revisando el envío? (sirve también para libros, cuyos estados finales son otros) */
export const envioEnProceso = (estado) => !estado || ESTADOS_EN_PROCESO.has(estado);

// Rechazo del envío completo: RSC schema, RFR firma, RCT carátula, RCH/RPT otros rechazos.
const ESTADOS_RECHAZO_ENVIO = new Set(['RSC', 'RFR', 'RCT', 'RCH', 'RPT', 'RCS']);

/**
 * Traduce la respuesta de `consultarEstadoEnvio` al estado de `dte_documentos.estado_sii`.
 * OJO: `EPR - Envío Procesado` NO significa aceptado, solo que el SII terminó de revisar; el
 * resultado de cada documento está en los contadores (y su motivo, en el correo de resultado).
 * @param {{ estado: string|null, aceptados?: number|null, rechazados?: number|null, reparos?: number|null }} respuesta
 * @returns {'enviado'|'aceptado'|'rechazado'|'observado'}
 */
export function interpretarEstadoEnvio({ estado, aceptados, rechazados, reparos }) {
    if (!estado || ESTADOS_EN_PROCESO.has(estado)) return 'enviado';
    if (ESTADOS_RECHAZO_ENVIO.has(estado)) return 'rechazado';
    if (estado === 'EPR') {
        if (rechazados > 0) return 'rechazado';
        if (reparos > 0) return 'observado';
        if (aceptados > 0) return 'aceptado';
    }
    // Códigos de error de la consulta (-1..-14, 001-003) o estados no documentados: se deja en
    // "enviado" para que el cron lo vuelva a consultar en vez de darlo por cerrado.
    return 'enviado';
}

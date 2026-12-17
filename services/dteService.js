import fs from 'fs';
import DataBase from '../config/Database.js';
import { parseCaf } from './dte/ted.js';
import { pfxToPem, extraerRutCertificado } from './dte/signXml.js';
import { buildDte, firmarDte, validarDatosDte, DatosDteInvalidosError } from './dte/dteXml.js';
import { buildEnvioDte, firmarSetDteEnSitio } from './dte/envioDte.js';
import { buildLibroCompraVenta, firmarLibro } from './dte/libroCompraVenta.js';
import { validarLibroCompraVenta } from './dte/validarXsd.js';
import * as siiClient from './dte/siiClient.js';
import { armarDocumentosSet } from './dte/setPruebas.js';
import { fechaChile } from './dte/fechas.js';

// Orquestador de emisión de DTE: reserva de folio (atómica), armado+firma (services/dte/*),
// envío al SII (siiClient) y persistencia (dte_documentos). No requiere infraestructura nueva —
// el certificado y los CAF viven como archivos en el VPS, fuera de git (ver .env DTE_*).

// Tipos que hoy se pueden emitir: van en el sobre <EnvioDTE>. Boleta (39/41) necesita su propio
// sobre <EnvioBOLETA> y la API REST de boletas; enviarla por aquí la rechaza el schema y gasta el folio.
export const TIPOS_DTE_HABILITADOS = new Set([33, 56, 61]);

function splitRut(rutConGuion) {
    const [cuerpo, dv] = String(rutConGuion).split('-');
    return { rut: cuerpo, dv: (dv || '').toUpperCase() };
}

let certificadoCache = null;

/** Carga y cachea el certificado del emisor desde DTE_CERT_PATH/DTE_CERT_PASS. */
function cargarCertificado() {
    if (certificadoCache) return certificadoCache;
    const certPath = process.env.DTE_CERT_PATH;
    const certPass = process.env.DTE_CERT_PASS;
    if (!certPath || !certPass) {
        throw new Error('DTE_CERT_PATH / DTE_CERT_PASS no configurados en el .env del backend');
    }
    if (!fs.existsSync(certPath)) {
        throw new Error(`Certificado no encontrado en ${certPath}`);
    }
    certificadoCache = pfxToPem(fs.readFileSync(certPath), certPass);
    return certificadoCache;
}

async function cargarCafPorId(idCaf) {
    const db = DataBase.getInstance();
    const rows = await db.ejecutarQuery('SELECT ruta_archivo FROM dte_caf WHERE id = ? AND activo = 1', [idCaf]);
    if (!rows.length) throw new Error(`CAF id=${idCaf} no encontrado o inactivo`);
    const rutaArchivo = rows[0].ruta_archivo;
    if (!fs.existsSync(rutaArchivo)) throw new Error(`Archivo de CAF no encontrado en ${rutaArchivo}`);
    return parseCaf(fs.readFileSync(rutaArchivo, 'utf8'));
}

// ─── Folios ──────────────────────────────────────────────────────────────────

/**
 * Calcula los próximos `cantidad` folios disponibles de un tipo, recorriendo los CAF activos en
 * orden y pasando al siguiente cuando uno se agota. No reserva nada: `reservarFolios` lo hace, y
 * el modo `dryRun` del set lo usa solo para mostrar qué folios tocarían.
 * Llamar dentro de una transacción: el SELECT ... FOR UPDATE bloquea los CAF hasta el commit.
 * @returns {Promise<Array<{ folio: number, idCaf: number }>>}
 */
async function proximosFolios(conn, tipoDte, ambiente, cantidad) {
    const [cafRows] = await conn.query(
        'SELECT id, folio_desde, folio_hasta FROM dte_caf WHERE tipo_dte = ? AND ambiente = ? AND activo = 1 ORDER BY folio_desde ASC FOR UPDATE',
        [tipoDte, ambiente]
    );
    if (!cafRows.length) {
        throw new Error(`No hay CAF cargado para tipo ${tipoDte} (${ambiente}). Cargar uno en dte_caf antes de emitir.`);
    }
    const [consumidos] = await conn.query(
        'SELECT folio FROM dte_folios_consumidos WHERE tipo_dte = ? AND ambiente = ? ORDER BY folio DESC LIMIT 1',
        [tipoDte, ambiente]
    );

    let ultimo = consumidos[0]?.folio ?? 0;
    const folios = [];
    for (const caf of cafRows) {
        for (let folio = Math.max(ultimo + 1, caf.folio_desde); folio <= caf.folio_hasta && folios.length < cantidad; folio++) {
            folios.push({ folio, idCaf: caf.id });
            ultimo = folio;
        }
        if (folios.length === cantidad) return folios;
    }
    throw new Error(`Faltan folios tipo ${tipoDte} (${ambiente}): se necesitan ${cantidad} y quedan ${folios.length}. Cargar un CAF nuevo.`);
}

/**
 * Reserva `cantidad` folios de forma atómica (dos emisiones concurrentes nunca usan el mismo).
 * Un folio reservado queda gastado aunque el envío falle.
 */
async function reservarFolios(conn, tipoDte, ambiente, cantidad) {
    const folios = await proximosFolios(conn, tipoDte, ambiente, cantidad);
    for (const { folio } of folios) {
        await conn.query('INSERT INTO dte_folios_consumidos (tipo_dte, folio, ambiente) VALUES (?, ?, ?)', [tipoDte, folio, ambiente]);
    }
    return folios;
}

// ─── Sobre, envío y registro ─────────────────────────────────────────────────

/**
 * FchResol/NroResol de una carátula (sobre EnvioDTE o libro). NroResol es 0 fijo en certificación
 * (manual del SII); usar la Resolución real ahí da "RCT - Error en Carátula" (bug #10). En
 * producción va la Resolución de la empresa.
 * @param {'certificacion'|'produccion'} ambiente
 * @param {string} fchResolCertificacion - fecha de autorización del CAF (la que aceptó el SII en el Set Básico)
 */
function resolucionCaratula(ambiente, fchResolCertificacion) {
    const usarResolucionProduccion = ambiente === 'produccion' && process.env.DTE_NRO_RESOLUCION !== undefined;
    return {
        fchResol: usarResolucionProduccion ? process.env.DTE_FCH_RESOLUCION : fchResolCertificacion,
        nroResol: usarResolucionProduccion ? Number(process.env.DTE_NRO_RESOLUCION) : 0,
    };
}

/**
 * Arma el <EnvioDTE> con los DTE ya firmados y firma el SetDTE en sitio.
 * @param {Object} params
 * @param {Array<{ tipoDte: number, dteXmlFirmado: string }>} params.documentos
 * @param {Object} params.emisor
 * @param {Object} params.pemData
 * @param {string} params.fchResolCertificacion - fecha usada como FchResol en certificación (la del CAF)
 * @param {'certificacion'|'produccion'} params.ambiente
 * @param {string} params.envioId
 */
function armarSobreFirmado({ documentos, emisor, pemData, fchResolCertificacion, ambiente, envioId }) {
    // RutEnvia es el titular del certificado (quien firma), no necesariamente la empresa.
    const rutEnvia = extraerRutCertificado(pemData.certificate);
    const { envioXmlSinFirmar } = buildEnvioDte({
        rutEmisor: emisor.rut,
        rutEnvia,
        ...resolucionCaratula(ambiente, fchResolCertificacion),
        documentos,
        envioId,
    });
    return { envioFirmado: firmarSetDteEnSitio(envioXmlSinFirmar, envioId, pemData), rutEnvia };
}

/** Obtiene token y sube el sobre (o libro) al SII. */
async function enviarSobre({ envioFirmado, nombreArchivo, emisor, rutEnvia, pemData, ambiente }) {
    const empresa = splitRut(emisor.rut);
    const envia = splitRut(rutEnvia);
    const token = await siiClient.obtenerToken(pemData, ambiente);
    const resultado = await siiClient.enviarSetDte({
        envioXmlFirmado: envioFirmado,
        nombreArchivo,
        rutEnvia: envia.rut, dvEnvia: envia.dv,
        rutCompania: empresa.rut, dvCompania: empresa.dv,
        token, ambiente,
    });
    return {
        ...resultado,
        estadoSii: resultado.status === 0 ? 'enviado' : 'rechazado',
        errorMensaje: resultado.status !== 0 ? `SII status=${resultado.status}: ${resultado.raw.slice(0, 400)}` : null,
    };
}

/**
 * Registra un documento emitido en dte_documentos y lo enlaza con su folio consumido.
 *
 * dte_documentos tiene una fila por (tipo, folio, ambiente). Si el folio tiene un intento previo
 * que el SII nunca recibió (sin Track ID, ver registrarFallo), esa fila se actualiza en vez de
 * insertar otra; un folio que ya tiene Track ID nunca se pisa (el INSERT falla por la clave única).
 */
async function registrarDocumento(db, { idProyecto, idPago = null, tipoDte, folio, ambiente, envio, montos, receptor, detalle, envioFirmado, emitidoPor }) {
    const valores = {
        id_proyecto: idProyecto, id_pago: idPago, tipo_dte: tipoDte, folio, ambiente,
        track_id: envio.trackId, estado_sii: envio.estadoSii,
        monto_neto: montos.montoNeto, monto_iva: montos.iva, monto_exento: montos.montoExento, monto_total: montos.montoTotal,
        receptor_rut: receptor.rut || null, receptor_nombre: receptor.nombre || null,
        detalle_json: JSON.stringify(detalle), xml_firmado: envioFirmado, error_mensaje: envio.errorMensaje,
        emitido_por: emitidoPor, activo: 1,
    };
    const [intentoPrevio] = await db.ejecutarQuery(
        'SELECT id FROM dte_documentos WHERE tipo_dte = ? AND folio = ? AND ambiente = ? AND track_id IS NULL',
        [tipoDte, folio, ambiente]
    );

    let idDte;
    if (intentoPrevio) {
        await db.ejecutarQuery('UPDATE dte_documentos SET ? WHERE id = ?', [valores, intentoPrevio.id]);
        idDte = intentoPrevio.id;
    } else {
        idDte = (await db.ejecutarQuery('INSERT INTO dte_documentos SET ?', [valores])).insertId;
    }
    await db.ejecutarQuery(
        'UPDATE dte_folios_consumidos SET id_dte_documento = ? WHERE tipo_dte = ? AND folio = ? AND ambiente = ?',
        [idDte, tipoDte, folio, ambiente]
    );
    return idDte;
}

/** Registra un folio reservado cuyo envío falló (el folio no se puede reutilizar). */
async function registrarFallo(db, { idProyecto, idPago = null, tipoDte, folio, ambiente, receptor, detalle, error, emitidoPor }) {
    await db.ejecutarQuery(
        `INSERT INTO dte_documentos
            (id_proyecto, id_pago, tipo_dte, folio, ambiente, estado_sii, monto_total, receptor_rut, receptor_nombre, detalle_json, error_mensaje, emitido_por)
         VALUES (?,?,?,?,?, 'rechazado', 0, ?, ?, ?, ?, ?)`,
        [idProyecto, idPago, tipoDte, folio, ambiente, receptor.rut || null, receptor.nombre || null, JSON.stringify(detalle), error.message, emitidoPor]
    );
}

function asegurarTipoHabilitado(tipoDte) {
    if (!TIPOS_DTE_HABILITADOS.has(tipoDte)) {
        throw new DatosDteInvalidosError([`tipo de documento ${tipoDte} no habilitado para emisión (solo ${[...TIPOS_DTE_HABILITADOS].join(', ')}; Boleta todavía no)`]);
    }
}

// ─── Emisión ─────────────────────────────────────────────────────────────────

/**
 * Emite un DTE: valida, reserva folio, arma y firma el DTE suelto (dteXml.firmarDte), lo mete en
 * un <EnvioDTE> con el SetDTE firmado en sitio, lo envía al SII y lo registra en dte_documentos
 * (`xml_firmado` guarda el sobre completo).
 *
 * @param {Object} params
 * @param {number} params.idProyecto
 * @param {number} [params.idPago]
 * @param {33|56|61} params.tipoDte
 * @param {Object} params.emisor - { rut, razonSocial, giro, direccion, comuna, acteco }
 * @param {Object} params.receptor - { rut, nombre, giro, direccion, comuna }
 * @param {Array}  params.detalle
 * @param {Array}  [params.referencias] - ver dteXml.buildReferencia. Obligatoria en NC/ND.
 * @param {Array}  [params.descuentosGlobales] - ver dteXml.computeMontosFactura
 * @param {string} [params.fechaVencimiento]
 * @param {'certificacion'|'produccion'} [params.ambiente]
 * @param {string} [params.emitidoPor] - id de usuario Clerk
 */
export async function emitirDte({ idProyecto, idPago = null, tipoDte, emisor, receptor, detalle, referencias = [], descuentosGlobales = [], fechaVencimiento, ambiente = 'certificacion', emitidoPor = null }) {
    // Validar antes de reservar: un folio reservado no se puede reutilizar aunque el envío falle.
    asegurarTipoHabilitado(tipoDte);
    validarDatosDte({ tipoDte, emisor, receptor, detalle, referencias });

    const db = DataBase.getInstance();
    const pemData = cargarCertificado();
    const [{ folio, idCaf }] = await db.withTransaction((conn) => reservarFolios(conn, tipoDte, ambiente, 1));
    let envio = null;

    try {
        const caf = await cargarCafPorId(idCaf);
        const { documentoId, montos, documentoXml } = buildDte({
            tipoDte, folio, fechaEmision: fechaChile(), fechaVencimiento, emisor, receptor, detalle, referencias, descuentosGlobales, caf,
        });
        const { envioFirmado, rutEnvia } = armarSobreFirmado({
            documentos: [{ tipoDte, dteXmlFirmado: firmarDte({ documentoId, documentoXml }, pemData) }],
            emisor, pemData, fchResolCertificacion: caf.fechaAutorizacion, ambiente, envioId: `SetDoc${documentoId}`,
        });
        envio = await enviarSobre({ envioFirmado, emisor, rutEnvia, pemData, ambiente });
        console.log(`[dteService.emitirDte] SII status=${envio.status} trackId=${envio.trackId} tipo=${tipoDte} folio=${folio}`);
        const idDte = await registrarDocumento(db, { idProyecto, idPago, tipoDte, folio, ambiente, envio, montos, receptor, detalle, envioFirmado, emitidoPor });

        return { ok: envio.estadoSii === 'enviado', idDte, folio, trackId: envio.trackId, estadoSii: envio.estadoSii, montos, errorMensaje: envio.errorMensaje };
    } catch (error) {
        if (envio?.trackId) {
            // El SII ya tiene el documento: no es un fallo de emisión, solo del registro local.
            error.message = `Enviado al SII con Track ID ${envio.trackId}, pero falló el registro local: ${error.message}`;
        } else {
            await registrarFallo(db, { idProyecto, idPago, tipoDte, folio, ambiente, receptor, detalle, error, emitidoPor });
        }
        console.error('[dteService.emitirDte] Error:', error);
        throw error;
    }
}

/**
 * Emite un Set de Pruebas del SII completo en UN solo <EnvioDTE>, en el orden del set (así lo
 * exige el SII para la revisión). Las referencias SET/CASO y las de NC/ND se resuelven con los
 * folios reales (dte/setPruebas.js).
 *
 * Con `dryRun` no reserva folios, no envía y no escribe en la BD: arma y firma todo con los folios
 * que tocarían y devuelve el sobre, para revisarlo o validarlo contra el XSD antes de gastar folios.
 *
 * @param {Object} params
 * @param {import('./dte/setPruebas.js').CasoSet[]} params.casos
 * @param {Object} params.emisor
 * @param {Object} params.receptor
 * @param {number} params.idProyecto - proyecto al que se asocian los documentos de prueba
 * @param {'certificacion'|'produccion'} [params.ambiente]
 * @param {boolean} [params.dryRun]
 * @returns {Promise<{ dryRun: boolean, envioXml: string, trackId?: string, estadoSii?: string, errorMensaje?: string, documentos: Array }>}
 */
export async function emitirSetPruebas({ casos, emisor, receptor, idProyecto, ambiente = 'certificacion', dryRun = false, emitidoPor = null }) {
    const fechaEmision = fechaChile();

    // 1. Validar todo antes de tocar folios (las referencias necesitan folio; uno provisorio basta).
    for (const caso of casos) asegurarTipoHabilitado(caso.tipoDte);
    const provisorios = new Map(casos.map((c, i) => [c.caso, i + 1]));
    for (const d of armarDocumentosSet(casos, provisorios, fechaEmision)) {
        validarDatosDte({ tipoDte: d.tipoDte, emisor, receptor, detalle: d.detalle, referencias: d.referencias });
    }

    // 2. Folios: los necesarios por tipo, asignados en el orden del set.
    const db = DataBase.getInstance();
    const pemData = cargarCertificado();
    const cantidadPorTipo = new Map();
    for (const c of casos) cantidadPorTipo.set(c.tipoDte, (cantidadPorTipo.get(c.tipoDte) || 0) + 1);

    const foliosPorTipo = await db.withTransaction(async (conn) => {
        const porTipo = new Map();
        for (const [tipoDte, cantidad] of cantidadPorTipo) {
            porTipo.set(tipoDte, dryRun
                ? await proximosFolios(conn, tipoDte, ambiente, cantidad)
                : await reservarFolios(conn, tipoDte, ambiente, cantidad));
        }
        return porTipo;
    });
    const asignacion = new Map(casos.map((c) => [c.caso, foliosPorTipo.get(c.tipoDte).shift()]));
    const documentos = armarDocumentosSet(casos, new Map([...asignacion].map(([caso, f]) => [caso, f.folio])), fechaEmision);
    const registrados = new Set();

    try {
        // 3. Armar y firmar cada DTE suelto, y el sobre.
        const cafs = new Map();
        const firmados = [];
        for (const d of documentos) {
            const { idCaf } = asignacion.get(d.caso);
            if (!cafs.has(idCaf)) cafs.set(idCaf, await cargarCafPorId(idCaf));
            const { documentoId, documentoXml, montos } = buildDte({ ...d, fechaEmision, emisor, receptor, caf: cafs.get(idCaf) });
            firmados.push({ ...d, montos, dteXmlFirmado: firmarDte({ documentoId, documentoXml }, pemData) });
        }
        const fchResolCertificacion = cafs.values().next().value.fechaAutorizacion;
        const { envioFirmado, rutEnvia } = armarSobreFirmado({
            documentos: firmados, emisor, pemData, fchResolCertificacion, ambiente, envioId: `SetPruebas${fechaEmision.replace(/-/g, '')}`,
        });
        const resumen = firmados.map(({ caso, tipoDte, folio, montos }) => ({ caso, tipoDte, folio, montoTotal: montos.montoTotal }));
        if (dryRun) return { dryRun: true, envioXml: envioFirmado, documentos: resumen };

        // 4. Enviar y registrar cada documento con el mismo Track ID. El Track ID va al log apenas
        //    llega: si el registro fallara después, el envío ya existe en el SII y no se debe perder.
        const envio = await enviarSobre({ envioFirmado, emisor, rutEnvia, pemData, ambiente });
        console.log(`[dteService.emitirSetPruebas] SII status=${envio.status} trackId=${envio.trackId} (${firmados.length} documentos)`);
        try {
            for (const d of firmados) {
                await registrarDocumento(db, { idProyecto, tipoDte: d.tipoDte, folio: d.folio, ambiente, envio, montos: d.montos, receptor, detalle: d.detalle, envioFirmado, emitidoPor });
                registrados.add(d.caso);
            }
        } catch (error) {
            // El SII ya tiene el envío: no registrar como fallo (los folios SÍ se usaron).
            documentos.forEach((d) => registrados.add(d.caso));
            error.message = `Enviado al SII con Track ID ${envio.trackId}, pero falló el registro local: ${error.message}`;
            throw error;
        }
        return { dryRun: false, envioXml: envioFirmado, trackId: envio.trackId, estadoSii: envio.estadoSii, errorMensaje: envio.errorMensaje, documentos: resumen };
    } catch (error) {
        if (!dryRun) {
            for (const d of documentos.filter((doc) => !registrados.has(doc.caso))) {
                await registrarFallo(db, { idProyecto, tipoDte: d.tipoDte, folio: d.folio, ambiente, receptor, detalle: d.detalle, error, emitidoPor });
            }
        }
        console.error('[dteService.emitirSetPruebas] Error:', error);
        throw error;
    }
}

/**
 * Fecha de autorización del primer CAF activo de factura (33): la que usó el Set Básico como
 * FchResol y el SII aceptó. Los libros del set van con la misma carátula.
 */
async function fchResolCertificacion(ambiente) {
    const db = DataBase.getInstance();
    const [caf] = await db.ejecutarQuery(
        'SELECT id FROM dte_caf WHERE tipo_dte = 33 AND ambiente = ? AND activo = 1 ORDER BY folio_desde ASC LIMIT 1',
        [ambiente]
    );
    if (!caf) throw new Error(`No hay CAF de factura activo (${ambiente}) del que tomar la FchResol de certificación`);
    return (await cargarCafPorId(caf.id)).fechaAutorizacion;
}

/**
 * Arma, firma, valida contra LibroCV_v10.xsd y (salvo `dryRun`) envía un Libro de Compras o
 * Ventas (IECV) al SII. Un libro inválido no se envía. Sin xmllint (el VPS no lo trae) la
 * validación se informa como no disponible: correr antes el dry-run en una máquina que lo tenga.
 * No reserva folios ni escribe en la BD: el libro solo informa documentos; el Track ID se devuelve
 * para declararlo en la postulación.
 *
 * @param {Object} params
 * @param {Object} params.libro - { tipoOperacion, periodo, tipoLibro, tipoEnvio, folioNotificacion, detalles, factorProporcionalidad }, ver dte/setLibros.js
 * @param {{ rut: string }} params.emisor
 * @param {'certificacion'|'produccion'} [params.ambiente]
 * @param {boolean} [params.dryRun]
 * @returns {Promise<{ dryRun: boolean, libroXml: string, xsd: { disponible: boolean, ok: boolean, errores: string[] }, trackId?: string, estadoSii?: string, errorMensaje?: string }>}
 */
export async function enviarLibroCompraVenta({ libro, emisor, ambiente = 'certificacion', dryRun = false }) {
    const pemData = cargarCertificado();
    const rutEnvia = extraerRutCertificado(pemData.certificate);
    const envioId = `Libro${libro.tipoOperacion}${libro.periodo.replace('-', '')}`;
    const fchResolCert = ambiente === 'certificacion' ? await fchResolCertificacion(ambiente) : null;

    const libroXml = firmarLibro(buildLibroCompraVenta({
        ...libro,
        rutEmisor: emisor.rut,
        rutEnvia,
        ...resolucionCaratula(ambiente, fchResolCert),
        envioId,
    }), envioId, pemData);
    const xsd = validarLibroCompraVenta(libroXml);
    if (xsd.disponible && !xsd.ok) throw new Error(`El libro no cumple LibroCV_v10.xsd:\n${xsd.errores.join('\n')}`);
    if (dryRun) return { dryRun: true, libroXml, xsd };

    const envio = await enviarSobre({ envioFirmado: libroXml, nombreArchivo: `${envioId}.xml`, emisor, rutEnvia, pemData, ambiente });
    console.log(`[dteService.enviarLibroCompraVenta] ${libro.tipoOperacion} ${libro.periodo}: SII status=${envio.status} trackId=${envio.trackId}`);
    return { dryRun: false, libroXml, xsd, trackId: envio.trackId, estadoSii: envio.estadoSii, errorMensaje: envio.errorMensaje };
}

/** Devuelve el último documento emitido para un proyecto (para "similar al último"). */
export async function obtenerUltimoDocumento(idProyecto) {
    const db = DataBase.getInstance();
    const rows = await db.ejecutarQuery(
        `SELECT id, tipo_dte, folio, estado_sii, monto_total, receptor_rut, receptor_nombre, detalle_json, emitido_en
         FROM dte_documentos WHERE id_proyecto = ? AND activo = 1 ORDER BY emitido_en DESC LIMIT 1`,
        [idProyecto]
    );
    if (!rows.length) return null;
    const doc = rows[0];
    return { ...doc, detalle: typeof doc.detalle_json === 'string' ? JSON.parse(doc.detalle_json) : doc.detalle_json };
}

/** Listado global de documentos emitidos (todos los proyectos) — para la vista de control "Documentos Tributarios". */
export async function obtenerDocumentosGlobal({ tipoDte, estado, ambiente, limit = 200 } = {}) {
    const db = DataBase.getInstance();
    const where = ['activo = 1'];
    const params = [];
    if (tipoDte) { where.push('tipo_dte = ?'); params.push(tipoDte); }
    if (estado) { where.push('estado_sii = ?'); params.push(estado); }
    if (ambiente) { where.push('ambiente = ?'); params.push(ambiente); }
    params.push(Math.min(Number(limit) || 200, 500));

    return db.ejecutarQuery(
        `SELECT id, id_proyecto, id_pago, tipo_dte, folio, ambiente, track_id, estado_sii,
                monto_neto, monto_iva, monto_exento, monto_total, receptor_rut, receptor_nombre,
                error_mensaje, emitido_por, emitido_en
         FROM dte_documentos WHERE ${where.join(' AND ')} ORDER BY emitido_en DESC LIMIT ?`,
        params
    );
}

/** Historial de documentos de un proyecto. */
export async function obtenerHistorialProyecto(idProyecto) {
    const db = DataBase.getInstance();
    return db.ejecutarQuery(
        `SELECT id, tipo_dte, folio, ambiente, estado_sii, track_id, monto_total, receptor_nombre, emitido_en
         FROM dte_documentos WHERE id_proyecto = ? AND activo = 1 ORDER BY emitido_en DESC`,
        [idProyecto]
    );
}

/** Indica si hay al menos un CAF activo cargado por tipo de documento (para habilitar el botón "Emitir" en el frontend). */
export async function obtenerEstadoCaf(ambiente = 'certificacion') {
    const db = DataBase.getInstance();
    const rows = await db.ejecutarQuery(
        `SELECT tipo_dte, MIN(folio_desde) AS folio_desde, MAX(folio_hasta) AS folio_hasta
         FROM dte_caf WHERE ambiente = ? AND activo = 1 GROUP BY tipo_dte`,
        [ambiente]
    );
    return {
        boleta39: rows.some((r) => r.tipo_dte === 39),
        factura33: rows.some((r) => r.tipo_dte === 33),
        detalle: rows,
    };
}

/**
 * Pide al SII reenviar el correo con el resultado (y motivo de rechazo) de un documento emitido.
 * @param {number} idDte - id en dte_documentos
 */
export async function reenviarCorreoResultado(idDte, ambiente = 'certificacion') {
    const db = DataBase.getInstance();
    const [doc] = await db.ejecutarQuery('SELECT track_id FROM dte_documentos WHERE id = ? AND activo = 1', [idDte]);
    if (!doc?.track_id) throw new Error(`El documento ${idDte} no existe o no tiene Track ID (nunca llegó al SII)`);

    const pemData = cargarCertificado();
    const token = await siiClient.obtenerToken(pemData, ambiente);
    const { rut, dv } = splitRut(process.env.DTE_RUT_EMISOR);
    return siiClient.reenviarCorreoResultado({ trackId: doc.track_id, rutCompania: rut, dvCompania: dv, token, ambiente });
}

/** Actualiza el estado SII de los documentos que quedaron "enviado" (cron). */
export async function actualizarEstadosPendientes(ambiente = 'certificacion') {
    const db = DataBase.getInstance();
    const pendientes = await db.ejecutarQuery(
        `SELECT id, track_id, tipo_dte FROM dte_documentos WHERE estado_sii = 'enviado' AND track_id IS NOT NULL AND activo = 1`
    );
    if (!pendientes.length) return { revisados: 0, actualizados: 0 };

    const pemData = cargarCertificado();
    const token = await siiClient.obtenerToken(pemData, ambiente);
    const emisorRut = process.env.DTE_RUT_EMISOR;
    if (!emisorRut) throw new Error('DTE_RUT_EMISOR no configurado en el .env del backend');
    const { rut, dv } = splitRut(emisorRut);

    // Una consulta por envío (un Set de Pruebas son 8 documentos con el mismo Track ID). El estado
    // del envío se aplica a todos sus documentos: con un rechazo, el detalle de cuál fue está en el
    // correo de resultado.
    let actualizados = 0;
    for (const trackId of new Set(pendientes.map((doc) => doc.track_id))) {
        try {
            const respuesta = await siiClient.consultarEstadoEnvio({ trackId, rutCompania: rut, dvCompania: dv, token, ambiente });
            const nuevoEstado = siiClient.interpretarEstadoEnvio(respuesta);
            if (nuevoEstado === 'enviado') continue;
            const resultado = await db.ejecutarQuery(
                "UPDATE dte_documentos SET estado_sii = ? WHERE track_id = ? AND estado_sii = 'enviado' AND activo = 1",
                [nuevoEstado, trackId]
            );
            actualizados += resultado.affectedRows;
        } catch (error) {
            console.error(`[dteService.actualizarEstadosPendientes] Error consultando track ${trackId}:`, error.message);
        }
    }
    return { revisados: pendientes.length, actualizados };
}

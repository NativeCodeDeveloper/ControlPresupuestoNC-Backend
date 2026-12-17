// Envía los Libros de Ventas (5239167) y Compras (5239168) del Set de Pruebas de certificación
// (docs/INTEGRACION_DTE.md §5.0b). Cada libro es un envío aparte, con su propio Track ID.
//
//   node scripts/emitir-libros.js ventas            → dry-run: arma, firma y valida contra el XSD,
//   node scripts/emitir-libros.js compras             sin enviar. Guarda el XML en /tmp.
//
// El VPS no tiene xmllint: correr el dry-run primero en el Mac (valida el XSD de verdad).
//   node scripts/emitir-libros.js ventas --enviar   → envía al SII y espera el resultado.
//
// El Libro de Ventas se cruza antes con dte_documentos: cada documento debe existir con el Track
// ID del Set Básico y el mismo total. Si algo no calza, no se envía.
import 'dotenv/config';
import fs from 'fs';
import DataBase from '../config/Database.js';
import { enviarLibroCompraVenta } from '../services/dteService.js';
import * as siiClient from '../services/dte/siiClient.js';
import { pfxToPem } from '../services/dte/signXml.js';
import { libroVentasSet, libroComprasSet, SET_BASICO_ENVIADO } from '../services/dte/setLibros.js';

const LIBROS = { ventas: libroVentasSet, compras: libroComprasSet };
const NOMBRE = process.argv[2];
const ENVIAR = process.argv.includes('--enviar');
const AMBIENTE = 'certificacion';

async function cargarEmisor() {
    const [config] = await DataBase.getInstance().ejecutarQuery('SELECT emisor_rut FROM configuracion_financiera LIMIT 1');
    return { rut: config.emisor_rut };
}

/** Compara el libro de ventas con lo registrado del Set Básico. Devuelve las diferencias. */
async function diferenciasConSetEnviado(detalles) {
    const filas = await DataBase.getInstance().ejecutarQuery(
        'SELECT tipo_dte, folio, monto_total FROM dte_documentos WHERE track_id = ? AND ambiente = ? AND activo = 1',
        [SET_BASICO_ENVIADO.trackId, AMBIENTE]
    );
    const totalRegistrado = new Map(filas.map((f) => [`${f.tipo_dte}#${f.folio}`, Number(f.monto_total)]));
    const diferencias = [];
    for (const d of detalles) {
        const clave = `${d.tipoDoc}#${d.folio}`;
        if (!totalRegistrado.has(clave)) diferencias.push(`${clave}: no está registrado con el Track ID ${SET_BASICO_ENVIADO.trackId}`);
        else if (totalRegistrado.get(clave) !== d.montoTotal) diferencias.push(`${clave}: total del libro ${d.montoTotal} ≠ registrado ${totalRegistrado.get(clave)}`);
    }
    if (filas.length !== detalles.length) diferencias.push(`el envío tiene ${filas.length} documentos registrados y el libro ${detalles.length}`);
    return diferencias;
}

async function esperarResultado(trackId, emisor) {
    const pemData = pfxToPem(fs.readFileSync(process.env.DTE_CERT_PATH), process.env.DTE_CERT_PASS);
    const [rutCompania, dvCompania] = emisor.rut.split('-');
    const token = await siiClient.obtenerToken(pemData, AMBIENTE);
    for (let intento = 0; intento < 20; intento++) {
        await new Promise((r) => setTimeout(r, 30_000));
        const respuesta = await siiClient.consultarEstadoEnvio({ trackId, rutCompania, dvCompania, token, ambiente: AMBIENTE });
        console.log(`[${new Date().toISOString()}] ${respuesta.estado} ${respuesta.glosa || ''}`);
        if (!siiClient.envioEnProceso(respuesta.estado)) return respuesta;
    }
    return null;
}

try {
    if (!LIBROS[NOMBRE]) throw new Error('Indicar el libro: node scripts/emitir-libros.js ventas|compras [--enviar]');
    const libro = LIBROS[NOMBRE]();
    const emisor = await cargarEmisor();

    console.table(libro.detalles.map((d) => ({ tipo: d.tipoDoc, folio: d.folio, fecha: d.fecha, exento: d.montoExento, neto: d.montoNeto, total: d.montoTotal })));
    if (libro.tipoOperacion === 'VENTA') {
        const diferencias = await diferenciasConSetEnviado(libro.detalles);
        if (diferencias.length) throw new Error(`El libro no calza con el Set Básico registrado:\n  ${diferencias.join('\n  ')}`);
        console.log(`Cuadra con los ${libro.detalles.length} documentos del Track ID ${SET_BASICO_ENVIADO.trackId}.`);
    }

    // El servicio valida contra el XSD y no envía un libro inválido.
    const resultado = await enviarLibroCompraVenta({ libro, emisor, ambiente: AMBIENTE, dryRun: !ENVIAR });
    const caratula = (campo) => resultado.libroXml.match(new RegExp(`<${campo}>([^<]*)<`))?.[1];
    console.log(`Carátula: RutEmisorLibro ${caratula('RutEmisorLibro')}, RutEnvia ${caratula('RutEnvia')}, FchResol ${caratula('FchResol')}, NroResol ${caratula('NroResol')}, período ${caratula('PeriodoTributario')}, FolioNotificacion ${caratula('FolioNotificacion')}`);
    console.log(resultado.xsd.disponible ? 'XSD: válido (LibroCV_v10.xsd)' : 'XSD: xmllint no disponible aquí, validar el archivo en otra máquina');
    const archivo = `/tmp/Libro_${NOMBRE}_${resultado.dryRun ? 'dryrun' : resultado.trackId}.xml`;
    fs.writeFileSync(archivo, siiClient.xmlComoBytesIso88591(resultado.libroXml));
    console.log(`Libro guardado en ${archivo} (ISO-8859-1)`);

    if (resultado.dryRun) {
        console.log('\nDry-run: no se envió nada. Para enviar: --enviar');
    } else {
        console.log(`\nEnviado. Track ID ${resultado.trackId} (${resultado.estadoSii}) ${resultado.errorMensaje || ''}`);
        if (resultado.trackId) {
            const final = await esperarResultado(resultado.trackId, emisor);
            console.log(final ? `Resultado: ${final.estado} ${final.glosa || ''}` : 'Sigue en proceso; consultar más tarde con el Track ID.');
        }
    }
    process.exit(0);
} catch (error) {
    console.error('FALLÓ:', error.message);
    process.exit(1);
}

// Emite el Set Básico de certificación del SII (docs/INTEGRACION_DTE.md §5.0b) en un solo envío.
//
//   node scripts/emitir-set-pruebas.js              → dry-run: arma y firma todo con los folios que
//                                                     tocarían, sin reservar, enviar ni escribir en la BD.
//                                                     Guarda el sobre en /tmp para revisarlo.
//   node scripts/emitir-set-pruebas.js --enviar     → reserva folios, envía al SII y consulta el estado.
//
// Siempre correr el dry-run primero y validar el sobre contra el XSD (xmllint, ver dte/validarXsd.js).
// Los documentos se asocian al proyecto placeholder de certificación (DTE_ID_PROYECTO_PRUEBAS, 55).
import 'dotenv/config';
import fs from 'fs';
import DataBase from '../config/Database.js';
import { emitirSetPruebas } from '../services/dteService.js';
import * as siiClient from '../services/dte/siiClient.js';
import { pfxToPem } from '../services/dte/signXml.js';
import { SET_BASICO_5239166, RECEPTOR_SET } from '../services/dte/setPruebas.js';
import { validarEnvioDte } from '../services/dte/validarXsd.js';

const ENVIAR = process.argv.includes('--enviar');
const AMBIENTE = 'certificacion';
const ID_PROYECTO_PRUEBAS = Number(process.env.DTE_ID_PROYECTO_PRUEBAS || 55);

async function cargarEmisor() {
    const [config] = await DataBase.getInstance().ejecutarQuery(
        'SELECT emisor_rut, emisor_razon_social, emisor_giro, emisor_direccion, emisor_comuna, emisor_actividad_economica FROM configuracion_financiera LIMIT 1'
    );
    return {
        rut: config.emisor_rut,
        razonSocial: config.emisor_razon_social,
        giro: config.emisor_giro,
        direccion: config.emisor_direccion,
        comuna: config.emisor_comuna,
        acteco: config.emisor_actividad_economica,
    };
}

async function esperarResultado(trackId, emisor) {
    const pemData = pfxToPem(fs.readFileSync(process.env.DTE_CERT_PATH), process.env.DTE_CERT_PASS);
    const [rutCompania, dvCompania] = emisor.rut.split('-');
    const token = await siiClient.obtenerToken(pemData, AMBIENTE);
    for (let intento = 0; intento < 20; intento++) {
        await new Promise((r) => setTimeout(r, 30_000));
        const respuesta = await siiClient.consultarEstadoEnvio({ trackId, rutCompania, dvCompania, token, ambiente: AMBIENTE });
        const estado = siiClient.interpretarEstadoEnvio(respuesta);
        console.log(`[${new Date().toISOString()}] ${respuesta.estado} ${respuesta.glosa || ''} — aceptados ${respuesta.aceptados ?? '-'}, rechazados ${respuesta.rechazados ?? '-'}, reparos ${respuesta.reparos ?? '-'}`);
        if (estado !== 'enviado') return estado;
    }
    return 'enviado';
}

try {
    const emisor = await cargarEmisor();
    const resultado = await emitirSetPruebas({
        casos: SET_BASICO_5239166,
        emisor,
        receptor: RECEPTOR_SET,
        idProyecto: ID_PROYECTO_PRUEBAS,
        ambiente: AMBIENTE,
        dryRun: !ENVIAR,
    });

    console.table(resultado.documentos);
    const archivo = `/tmp/EnvioDTE_set_${resultado.dryRun ? 'dryrun' : resultado.trackId}.xml`;
    fs.writeFileSync(archivo, siiClient.xmlComoBytesIso88591(resultado.envioXml));
    console.log(`Sobre guardado en ${archivo} (ISO-8859-1)`);

    const xsd = validarEnvioDte(resultado.envioXml);
    console.log(xsd.disponible ? `XSD: ${xsd.ok ? 'válido' : `INVÁLIDO\n${xsd.errores.join('\n')}`}` : 'XSD: xmllint no disponible aquí, validar el archivo en otra máquina');

    if (resultado.dryRun) {
        console.log('\nDry-run: no se reservaron folios ni se envió nada. Para enviar: --enviar');
    } else {
        console.log(`\nEnviado. Track ID ${resultado.trackId} (${resultado.estadoSii}) ${resultado.errorMensaje || ''}`);
        if (resultado.trackId) console.log(`Resultado final: ${await esperarResultado(resultado.trackId, emisor)}. El detalle por documento llega por correo (o POST /api/dte/documentos/:id/reenviar-correo).`);
    }
    process.exit(0);
} catch (error) {
    console.error('FALLÓ:', error.message);
    process.exit(1);
}

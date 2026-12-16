// Script desechable de un solo uso (Tipo B, ver INTEGRACION_DTE.md §2.7) -- repite la misma
// Factura (CASO-1 del SET BASICO, Cajón/Relleno) que dio "DTE-3-505 Firma DTE Incorrecta" el
// 2026-07-19 (folio 1, Track ID 0253169338), ahora con el DTE firmado suelto (dteXml.firmarDte).
// Gasta 1 folio real del CAF id=7. Se elimina del repo apenas se confirme el resultado.
//
// 1) Prevuelo sin red: arma el sobre con el certificado y el CAF reales, extrae el DTE solo
//    (como lo valida el SII) y verifica su firma. Si falla, aborta sin gastar folio.
// 2) Emite con dteService.emitirDte (reserva folio, envía, persiste en dte_documentos).
// 3) Consulta el estado del envío cada 30 s hasta que deje de estar en proceso (máx. 10 min).
import 'dotenv/config';
import fs from 'fs';
import { SignedXml } from 'xml-crypto';
import DataBase from './config/Database.js';
import * as dteService from './services/dteService.js';
import * as siiClient from './services/dte/siiClient.js';
import { pfxToPem } from './services/dte/signXml.js';
import { parseCaf } from './services/dte/ted.js';
import { buildDte, firmarDte } from './services/dte/dteXml.js';
import { buildEnvioDte, firmarSetDteEnSitio } from './services/dte/envioDte.js';

const ambiente = 'certificacion';
const db = DataBase.getInstance();
const [config] = await db.ejecutarQuery('SELECT emisor_rut, emisor_razon_social, emisor_giro, emisor_direccion, emisor_comuna, emisor_actividad_economica FROM configuracion_financiera LIMIT 1');
const emisor = { rut: config.emisor_rut, razonSocial: config.emisor_razon_social, giro: config.emisor_giro, direccion: config.emisor_direccion, comuna: config.emisor_comuna, acteco: config.emisor_actividad_economica };
const receptor = { rut: '11111111-1', nombre: 'Cliente de Prueba SII' };
const detalle = [
    { nombre: 'Cajón', cantidad: 146, precioUnitario: 2237 },
    { nombre: 'Relleno', cantidad: 62, precioUnitario: 3695 },
];

// ── 1. Prevuelo ──
const pemData = pfxToPem(fs.readFileSync(process.env.DTE_CERT_PATH), process.env.DTE_CERT_PASS);
const [cafRow] = await db.ejecutarQuery('SELECT ruta_archivo FROM dte_caf WHERE id = 7');
const caf = parseCaf(fs.readFileSync(cafRow.ruta_archivo, 'utf8'));
const { documentoId, documentoXml } = buildDte({ tipoDte: 33, folio: caf.folioHasta, fechaEmision: new Date().toISOString().slice(0, 10), emisor, receptor, detalle, caf });
const { envioXmlSinFirmar } = buildEnvioDte({ rutEmisor: emisor.rut, rutEnvia: '19169587-9', fchResol: caf.fechaAutorizacion, nroResol: 0, documentos: [{ dteXmlFirmado: firmarDte({ documentoId, documentoXml }, pemData), tipoDte: 33 }], envioId: 'SetDocPrevuelo' });
const envio = firmarSetDteEnSitio(envioXmlSinFirmar, 'SetDocPrevuelo', pemData);
siiClient.xmlComoBytesIso88591(envio);

// Sin xmldom/xpath (son devDependencies, no están en el VPS): el <DTE> declara su propio xmlns, así
// que el substring es idéntico a extraerlo suelto del sobre.
const firmaValida = (xml, firma) => {
    const v = new SignedXml({ publicCert: pemData.certPem });
    v.loadSignature(firma);
    return v.checkSignature(xml);
};
const firmas = (xml) => xml.match(/<Signature xmlns="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#">[\s\S]*?<\/Signature>/g) || [];
const dteSuelto = envio.match(/<DTE xmlns="http:\/\/www\.sii\.cl\/SiiDte" version="1\.0">[\s\S]*?<\/DTE>/)[0];
const okDte = firmaValida(dteSuelto, firmas(dteSuelto)[0]);
const okSet = firmaValida(envio, firmas(envio).at(-1));
console.log(`Prevuelo -- firma DTE suelto: ${okDte}, firma SetDTE en sobre: ${okSet}, xmlns:xsi en DTE suelto: ${dteSuelto.includes('xmlns:xsi')}`);
if (!okDte || !okSet) {
    console.error('Prevuelo falló, no se envía nada.');
    process.exit(1);
}

// ── 2. Emisión real ──
const resultado = await dteService.emitirDte({ idProyecto: 55, tipoDte: 33, emisor, receptor, detalle, ambiente });
console.log(JSON.stringify(resultado, null, 2));
if (!resultado.trackId) process.exit(1);

// ── 3. Estado ──
const [rutCompania, dvCompania] = emisor.rut.split('-');
const token = await siiClient.obtenerToken(pemData, ambiente);
for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 30000));
    const estado = await siiClient.consultarEstadoEnvio({ trackId: resultado.trackId, rutCompania, dvCompania, token, ambiente });
    console.log(`[${new Date().toISOString()}] ESTADO=${estado.estado} ${estado.glosa || ''}`);
    if (!['REC', 'SOK', 'CRT', 'FOK', 'PRD', '-11'].includes(estado.estado)) {
        console.log(estado.raw);
        break;
    }
}
process.exit(0);

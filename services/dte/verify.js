/**
 * Verificación del motor DTE nativo, sin CAF ni certificado real, sin tocar el SII.
 * Corre con: node services/dte/verify.js
 *
 * 1. Canonicalización del TED contra el ejemplo textual exacto del Instructivo Técnico del SII
 *    (28/10/2021, Anexo 2.4) — input con saltos de línea/tabs → output canónico esperado.
 * 2. Construcción de <DD> del TED — verifica orden y presencia de campos (RE,TD,F,FE,RR,RSR,MNT,IT1,CAF,TSTED).
 * 3. Firma/verificación del TED (SHA1withRSA) con un par de llaves de prueba — round-trip.
 * 4. Firma/verificación XMLDSig del DTE completo con un certificado autofirmado de prueba — round-trip.
 * 5. Pipeline completo (CASO-1 del Set de Pruebas real) — build + firma + PDF417, sin errores.
 * 6. Regresión: truncar-antes-de-escapar (no cortar entidades XML a la mitad) y validaciones de
 *    entrada de buildYFirmarDte (detalle vacío, emisor incompleto).
 * 7. Regresión: parseUploadResponse() no debe confundir "sin <STATUS> en la respuesta" (ej. la
 *    página HTML de error genérica que el SII devuelve cuando el archivo no pasa su chequeo
 *    inicial) con "<STATUS>0</STATUS>" (aceptado) — Number(null) da 0 en JS, así que esto se
 *    verifica explícitamente contra la respuesta real capturada en la primera prueba en vivo.
 * 8. Regresión + nuevo alcance: descuento/recargo global (<DscRcgGlobal>) y Nota de Crédito con
 *    Referencia (<Referencia>), agregados para el nuevo Set de Pruebas SII (SET BASICO, casos
 *    4959502-1 a 8) — confirma que una Factura simple no cambia su XML, que el descuento global
 *    calcula bien el neto/IVA, y que una NC sin líneas de detalle (solo referencia) arma y firma
 *    correctamente.
 * 9. Regresión — 3 bugs reales encontrados en la primera prueba real de envío (Boleta caso 1,
 *    CAF real, 2026-07-19), ninguno detectable por las secciones anteriores porque `verify.js`
 *    nunca había probado `envioDte.js` contra el validador de schema del SII:
 *    a) `<FchResol>` es obligatorio en la Carátula (incluso con NroResol=0/autorización por
 *       folios) — `buildCaratula` ahora lanza si no se pasa.
 *    b) dentro de `<SubTotDTE>` el tag correcto es `<TpoDTE>`, no `<TipoDTE>` (ese nombre solo es
 *       correcto dentro de `<IdDoc>` del propio DTE).
 *    c) cada DTE trae su propio prólogo `<?xml ...?>`, que no puede quedar anidado dentro del
 *       sobre `<EnvioDTE>` — `buildEnvioDte` lo quita antes de insertarlo.
 *    d) DTE-3-505 "Firma DTE Incorrecta": el SII verifica la firma de cada DTE con el DTE
 *       extraído solo (sin el `xmlns:xsi` de <EnvioDTE>). Se verifica cada DTE sacado del sobre y
 *       re-serializado aparte, y que la firma "en sitio" del Documento (el bug) falla así.
 * 10. Regresión — bytes ISO-8859-1 reales al enviar (tildes/ñ).
 * 15. Libros de Ventas (5239167) y Compras (5239168) del Set de Pruebas: montos por tratamiento de
 *     IVA, resumen por tipo, firma del EnvioLibro y validación contra LibroCV_v10.xsd.
 */
import crypto from 'crypto';
import forge from 'node-forge';
import { SignedXml } from 'xml-crypto';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import xpath from 'xpath';
import { canonicalizeSiiTed, buildTedDatos, signTed, verifyTed, escapeTedText } from './ted.js';
import { pfxToPem, signDocumento } from './signXml.js';
import { buildDte, buildYFirmarDte, firmarDte, validarDatosDte, DatosDteInvalidosError, rutValido, computeMontosBoleta, computeMontosFactura } from './dteXml.js';
import { buildCaratula, buildEnvioDte, firmarSetDteEnSitio } from './envioDte.js';
import { generarTimbrePdf417 } from './pdf417.js';
import { parseUploadResponse, xmlComoBytesIso88591, interpretarEstadoEnvio, contadoresEstadoEnvio } from './siiClient.js';
import { timestampChile, fechaChile } from './fechas.js';
import { SET_BASICO_5239166, RECEPTOR_SET, armarDocumentosSet } from './setPruebas.js';
import { validarEnvioDte, validarLibroCompraVenta } from './validarXsd.js';
import { buildLibroCompraVenta, firmarLibro, resumirPeriodo, detalleCompra } from './libroCompraVenta.js';
import { libroVentasSet, libroComprasSet, SET_BASICO_ENVIADO } from './setLibros.js';

// Genera un certificado autofirmado + llave, empaquetado como .pfx en memoria, para probar los
// flujos de firma sin depender del certificado real del usuario.
function generarPfxDePrueba() {
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01';
    cert.validity.notBefore = new Date();
    cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    const attrs = [{ name: 'commonName', value: 'NativeCode Test' }, { name: 'countryName', value: 'CL' }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.sign(keys.privateKey, forge.md.sha1.create());
    const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], 'testpass', { algorithm: '3des' });
    const pfxBuffer = Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), 'binary');
    return pfxToPem(pfxBuffer, 'testpass');
}

// Arma un CAF sintético pero criptográficamente real (llaves RSA generadas en el momento), para
// poder firmar y verificar el TED sin depender de un CAF real del SII.
function generarCafDePrueba({ rutEmisor = '78184828-K', tipoDte = 39, folioDesde = 1, folioHasta = 5 } = {}) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    const cafXmlOriginal =
        `<CAF version="1.0"><DA><RE>${rutEmisor}</RE><RS>NATIVECODE SPA</RS><TD>${tipoDte}</TD>` +
        `<RNG><D>${folioDesde}</D><H>${folioHasta}</H></RNG><FA>2026-07-18</FA>` +
        `<RSAPK><M>TEST</M><E>TEST</E></RSAPK><IDK>100</IDK></DA>` +
        `<FRMA algoritmo="SHA1withRSA">TESTFIRMASII</FRMA></CAF>`;
    return { rutEmisor, tipoDte, folioDesde, folioHasta, cafXmlOriginal, rsaPrivateKeyPem: privateKey, rsaPublicKeyPem: publicKey };
}

// Emisor y receptor completos (todos los campos que exige el Formato DTE para factura y notas).
const EMISOR_PRUEBA = {
    rut: '78184828-K', razonSocial: 'NATIVECODE SPA', giro: 'Desarrollo de software',
    acteco: '620100', direccion: 'Las Canarias PC 2', comuna: 'ÑIQUÉN',
};
const RECEPTOR_PRUEBA = {
    rut: '11111111-1', nombre: 'Cliente de Prueba', giro: 'Comercio', direccion: 'Calle Falsa 123', comuna: 'Santiago',
};

let failed = 0;
function check(name, condition, detail = '') {
    if (condition) {
        console.log(`  ✓ ${name}`);
    } else {
        failed++;
        console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
    }
}

// ── 1. Canonicalización contra el ejemplo del instructivo (Anexo 2.4, pág. 20-21) ──
console.log('\n[1] Canonicalización del TED (ejemplo oficial del instructivo)');
{
    const TAB = '\t';
    const NL = '\n';
    const input =
        `<TED version="1.0">${NL}` +
        `${TAB}<DD>${NL}` +
        `${TAB}${TAB}<RE>11111111-1</RE>${NL}` +
        `${TAB}${TAB}<TD>33</TD>${NL}` +
        `${TAB}${TAB}<F>122</F>${NL}` +
        `${TAB}${TAB}<FE>2002-06-11</FE>${NL}` +
        `${TAB}${TAB}<RR>12345678-5</RR>${NL}` +
        `${TAB}${TAB}<RSR>Empresas A&amp;B Limitada</RSR>${NL}` +
        `${TAB}${TAB}<MNT>24365</MNT>${NL}` +
        `${TAB}${TAB}<IT1>Cajón de Manzanas</IT1>${NL}` +
        `${TAB}${TAB}<CAF version="1.0">${NL}` +
        `${TAB}${TAB}<DA>${NL}` +
        `${TAB}${TAB}${TAB}<RE>11111111-1</RE>${NL}` +
        `${TAB}${TAB}${TAB}<RS>Ejemplo S.A.</RS>${NL}` +
        `${TAB}${TAB}${TAB}<TD>33</TD>${NL}` +
        `${TAB}${TAB}${TAB}<RNG>${NL}` +
        `${TAB}${TAB}${TAB}${TAB}<D>125</D>${NL}` +
        `${TAB}${TAB}${TAB}${TAB}<H>160</H>${NL}` +
        `${TAB}${TAB}${TAB}</RNG>${NL}` +
        `${TAB}${TAB}${TAB}<FA>2002-05-14</FA>${NL}` +
        `${TAB}${TAB}${TAB}<RSAPK>${NL}` +
        `${TAB}${TAB}${TAB}${TAB}<M>zf/B...cwx</M>${NL}` +
        `${TAB}${TAB}${TAB}${TAB}<E>QBcs</E>${NL}` +
        `${TAB}${TAB}${TAB}</RSAPK>${NL}` +
        `${TAB}${TAB}${TAB}<IDK>3</IDK>${NL}` +
        `${TAB}${TAB}</DA>${NL}` +
        `${TAB}${TAB}<FRMA>yTfHE...ydmh9fgsj3rv86=</FRMA>${NL}` +
        `${TAB}</CAF>${NL}` +
        `${TAB}<TSTED>2002-06-11T07:34:15</TSTED>${NL}` +
        `${TAB}</DD>${NL}` +
        `${TAB}<FRMT algoritmo="SHA1withRSA">GkdhiwT5a4...09UjhGfsR7l/=</FRMT>${NL}` +
        `</TED>${NL}`;

    const expectedDD =
        `<DD><RE>11111111-1</RE><TD>33</TD><F>122</F><FE>2002-06-11</FE><RR>12345678-5</RR>` +
        `<RSR>Empresas A&amp;B Limitada</RSR><MNT>24365</MNT><IT1>Cajón de Manzanas</IT1>` +
        `<CAF version="1.0"><DA><RE>11111111-1</RE><RS>Ejemplo S.A.</RS><TD>33</TD>` +
        `<RNG><D>125</D><H>160</H></RNG><FA>2002-05-14</FA><RSAPK><M>zf/B...cwx</M><E>QBcs</E>` +
        `</RSAPK><IDK>3</IDK></DA><FRMA>yTfHE...ydmh9fgsj3rv86=</FRMA></CAF>` +
        `<TSTED>2002-06-11T07:34:15</TSTED></DD>`;

    const canonical = canonicalizeSiiTed(input);
    const canonicalDD = canonical.match(/<DD>[\s\S]*<\/DD>/)[0];
    check('canonicalizeSiiTed() reproduce exactamente el <DD> canónico del instructivo', canonicalDD === expectedDD,
        canonicalDD !== expectedDD ? `\n    obtenido: ${canonicalDD}\n    esperado: ${expectedDD}` : '');
}

// ── 2. Construcción de <DD> — orden y presencia de campos ──
console.log('\n[2] Construcción de <DD> del TED (buildTedDatos)');
{
    const cafSintetico = {
        rutEmisor: '78184828-K',
        tipoDte: 39,
        folioDesde: 1,
        folioHasta: 5,
        cafXmlOriginal: '<CAF version="1.0"><DA><RE>78184828-K</RE><RS>NATIVECODE SPA</RS><TD>39</TD><RNG><D>1</D><H>5</H></RNG><FA>2026-07-18</FA><RSAPK><M>TEST</M><E>TEST</E></RSAPK><IDK>100</IDK></DA><FRMA algoritmo="SHA1withRSA">TESTFIRMA</FRMA></CAF>',
    };
    const dd = buildTedDatos({
        caf: cafSintetico,
        folio: 1,
        fechaEmision: '2026-07-18',
        rutReceptor: '66666666-6',
        razonSocialReceptor: 'Cliente de Prueba',
        montoTotal: 19900,
        primerItem: 'Cambio de aceite',
        timestamp: '2026-07-18T10:00:00',
    });
    const order = ['RE', 'TD', 'F', 'FE', 'RR', 'RSR', 'MNT', 'IT1', 'CAF', 'TSTED'];
    const indices = order.map((t) => dd.indexOf(`<${t}`));
    const ordered = indices.every((idx, i) => i === 0 || idx > indices[i - 1]);
    check('todos los campos están presentes', indices.every((i) => i !== -1));
    check('el orden de los campos es RE,TD,F,FE,RR,RSR,MNT,IT1,CAF,TSTED', ordered);
    check('rechaza folio fuera de rango del CAF', (() => {
        try {
            buildTedDatos({ caf: cafSintetico, folio: 999, fechaEmision: '2026-07-18', rutReceptor: '1-9', razonSocialReceptor: 'x', montoTotal: 1, primerItem: 'x', timestamp: 't' });
            return false;
        } catch {
            return true;
        }
    })());
}

// ── 3. Firma/verificación del TED (SHA1withRSA, llave del CAF) ──
console.log('\n[3] Firma y verificación del TED (round-trip, llaves de prueba)');
{
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    const datos = '<DD><RE>78184828-K</RE><TD>39</TD><F>1</F></DD>';
    const firma = signTed(datos, privateKey);
    check('signTed() produce una firma base64 no vacía', typeof firma === 'string' && firma.length > 0);
    check('verifyTed() valida la firma con la llave pública correspondiente', verifyTed(datos, firma, publicKey));
    check('verifyTed() rechaza una firma sobre datos alterados', !verifyTed(datos + 'x', firma, publicKey));
}

// ── 4. Firma XMLDSig del DTE completo con certificado autofirmado de prueba ──
console.log('\n[4] Firma XMLDSig del DTE completo (round-trip, certificado autofirmado)');
{
    const pemData = generarPfxDePrueba();
    check('pfxToPem() extrae llave privada y certificado', Boolean(pemData.privateKeyPem && pemData.certPem));

    // El namespace va declarado directamente en <Documento> (el elemento referenciado por la
    // firma), no solo en el <DTE> ancestro -- ver el bug real explicado abajo.
    const xml = '<DTE xmlns="http://www.sii.cl/SiiDte" version="1.0"><Documento xmlns="http://www.sii.cl/SiiDte" ID="TESTDOC1"><Encabezado><IdDoc><TipoDTE>39</TipoDTE></IdDoc></Encabezado></Documento></DTE>';
    const signedXml = signDocumento(xml, pemData, 'TESTDOC1');
    check('signDocumento() inserta un elemento <Signature>', signedXml.includes('<Signature'));

    const transformCount = (signedXml.match(/<Transform /g) || []).length;
    check('signDocumento() usa un único <Transform> por Reference',
        transformCount === 1, `se encontraron ${transformCount} — el schema del SII rechaza más de uno (confirmado 2026-07-19)`);
    // El transform debe ser C14N, NO enveloped-signature -- confirmado contra el "DTE de ejemplo"
    // oficial del SII (manual_certificacion.pdf Anexo 5.1): ahí <Signature> va como hermano de
    // <Documento> (no anidado), así que nunca hace falta "envelope-strip" -- solo canonicalizar
    // de verdad. Usar enveloped-signature aquí no canonicaliza (xml-crypto solo canonicaliza si
    // el transform declarado es un algoritmo de C14N/EXC-C14N), causando digests que nunca
    // coinciden con la verificación real del SII ("Rechazado por Error en Firma", 2026-07-19).
    check('el Transform declarado es C14N (no enveloped-signature)',
        signedXml.includes('<Transform Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"') &&
        !signedXml.includes('enveloped-signature'));

    const verifier = new SignedXml({ publicCert: pemData.certPem });
    let isValid = false;
    try {
        const doc = new DOMParser().parseFromString(signedXml, 'text/xml');
        const signatureNode = xpath.select(
            "//*[local-name(.)='Signature' and namespace-uri(.)='http://www.w3.org/2000/09/xmldsig#']",
            doc
        )[0];
        verifier.loadSignature(signatureNode);
        isValid = verifier.checkSignature(signedXml);
    } catch (e) {
        console.log(`    (error verificando: ${e.message})`);
    }
    check('la firma XMLDSig es válida contra el certificado (xml-crypto.checkSignature)', isValid);

    // NOTA — bug real de firma encontrado contra el SII real (2026-07-19, Factura caso 1, 3
    // folios reales consumidos antes de encontrar la causa completa): "Rechazado por Error en
    // Firma". Causas encontradas, en orden:
    // 1) el Transform declarado era enveloped-signature en vez de C14N -- xml-crypto solo
    //    canonicaliza de verdad cuando el Transform es un algoritmo de canonicalización, así que
    //    el digest se calculaba sobre una serialización cruda del DOM. Arreglado (ver arriba).
    // 2) incluso con el Transform correcto, REINSERTAR un documento ya firmado dentro de un
    //    <EnvioDTE> que agrega un namespace nuevo (`xmlns:xsi`/`xsi:schemaLocation`, que el SII
    //    exige -- STATUS 7 "Invalid Schema Name" sin él) invalida tanto el digest de la
    //    Referencia como el propio <SignedInfo>, con C14N normal o exclusivo: no hay forma de
    //    firmar aislado y reinsertar después de forma segura si el contexto final agrega
    //    namespaces -- eso es cierto para el SetDTE, que el SII verifica con el sobre completo,
    //    y por eso se firma en sitio (`firmarSetDteEnSitio`).
    // 3) CORRECCIÓN (2026-12-15): para el Documento es al revés. El SII verifica cada DTE extraído
    //    solo, sin el `xmlns:xsi` de <EnvioDTE>; firmarlo en sitio daba "DTE-3-505 Firma DTE
    //    Incorrecta" con el sobre en EPR. El Documento se firma suelto (`firmarDte`) y se inserta
    //    tal cual. La conclusión original de 2) para el Documento salió de pruebas contaminadas
    //    por el bug de encoding ISO-8859-1 (§10). Ver §9 para la verificación de este flujo.
}

// ── 5. Pipeline completo con el CASO-1 real del Set de Pruebas del SII ──
console.log('\n[5] Pipeline completo — CASO-1 del Set de Pruebas (Cambio de aceite + Alineación y balanceo)');
{
    const pemData = generarPfxDePrueba();
    const caf = generarCafDePrueba({ tipoDte: 39, folioDesde: 1, folioHasta: 5 });

    let resultado;
    let errorPipeline = null;
    try {
        resultado = buildYFirmarDte({
            tipoDte: 39,
            folio: 1,
            fechaEmision: '2026-07-18',
            emisor: {
                rut: caf.rutEmisor,
                razonSocial: 'NATIVECODE SPA',
                giro: 'Desarrollo de software',
                direccion: 'Las Canarias PC 2',
                comuna: 'Ñuble',
            },
            receptor: { rut: '66666666-6', nombre: 'Cliente de Prueba' },
            detalle: [
                { nombre: 'Cambio de aceite', cantidad: 1, precioUnitario: 19900 },
                { nombre: 'Alineación y balanceo', cantidad: 1, precioUnitario: 9900 },
            ],
            caf,
            pemData,
        });
    } catch (e) {
        errorPipeline = e;
    }

    check('buildYFirmarDte() no lanza error con datos reales del CASO-1', !errorPipeline, errorPipeline?.stack);
    if (resultado) {
        const montosEsperados = computeMontosBoleta([
            { cantidad: 1, precioUnitario: 19900 },
            { cantidad: 1, precioUnitario: 9900 },
        ]);
        check('el monto total calculado es 19900 + 9900 = 29800 (bruto, boleta)', resultado.montos.montoTotal === 29800,
            `obtenido ${resultado.montos.montoTotal}`);
        check('montoNeto + IVA + exento reconstruyen el total',
            montosEsperados.montoNeto + montosEsperados.iva + montosEsperados.montoExento === montosEsperados.montoTotal);
        check('el XML firmado contiene el <TED>', resultado.dteXmlFirmado.includes('<TED version="1.0">'));
        check('el XML firmado contiene la <Signature> del documento', resultado.dteXmlFirmado.includes('<Signature'));

        try {
            const tedMatch = resultado.dteXmlFirmado.match(/<TED version="1.0">[\s\S]*?<\/TED>/)[0];
            const png = await generarTimbrePdf417(tedMatch);
            check('generarTimbrePdf417() produce un PNG no vacío', Buffer.isBuffer(png) && png.length > 0);
        } catch (e) {
            check('generarTimbrePdf417() produce un PNG no vacío', false, e.message);
        }
    } else {
        check('montoTotal / TED / Signature / PDF417 (omitidos por error previo)', false);
    }
}

// ── 6. Regresión: truncado seguro de entidades XML + validaciones de entrada ──
console.log('\n[6] Regresión — truncado seguro y validaciones de entrada');
{
    // "Empresa&B" (9 chars) truncado a 8 no debe cortar la entidad "&amp;" a la mitad.
    const resultado = escapeTedText('Empresa&Bcia', 8);
    check('escapeTedText trunca antes de escapar (no corta entidades XML)', !/&[a-z]*$/i.test(resultado) || resultado.endsWith(';') || !resultado.includes('&'),
        `obtenido: "${resultado}"`);
    check('escapeTedText no produce una entidad incompleta como salida', resultado === 'Empresa' || /^[^&]*(&(amp|lt|gt|quot|apos);)*$/.test(resultado),
        `obtenido: "${resultado}"`);

    const cafSintetico = generarCafDePrueba();
    const pemData = generarPfxDePrueba();

    check('buildYFirmarDte rechaza detalle vacío', (() => {
        try {
            buildYFirmarDte({ tipoDte: 39, folio: 1, fechaEmision: '2026-07-18', emisor: { rut: cafSintetico.rutEmisor, razonSocial: 'X' }, receptor: {}, detalle: [], caf: cafSintetico, pemData });
            return false;
        } catch { return true; }
    })());

    check('buildYFirmarDte rechaza emisor sin razón social', (() => {
        try {
            buildYFirmarDte({ tipoDte: 39, folio: 1, fechaEmision: '2026-07-18', emisor: { rut: cafSintetico.rutEmisor }, receptor: {}, detalle: [{ nombre: 'x', cantidad: 1, precioUnitario: 100 }], caf: cafSintetico, pemData });
            return false;
        } catch { return true; }
    })());

    const cafFactura = generarCafDePrueba({ tipoDte: 33 });
    check('buildYFirmarDte normaliza un RUT de receptor con puntos', (() => {
        const { dteXmlFirmado } = buildYFirmarDte({
            tipoDte: 33, folio: 1, fechaEmision: '2026-07-18',
            emisor: EMISOR_PRUEBA,
            receptor: { ...RECEPTOR_PRUEBA, rut: '12.345.678-5', nombre: 'Cliente Con Puntos' },
            detalle: [{ nombre: 'Servicio', cantidad: 1, precioUnitario: 1000 }],
            caf: cafFactura, pemData,
        });
        return dteXmlFirmado.includes('<RUTRecep>12345678-5</RUTRecep>') && !dteXmlFirmado.includes('12.345.678-5');
    })());

    check('buildYFirmarDte rechaza un CAF de tipo distinto al solicitado', (() => {
        try {
            buildYFirmarDte({
                tipoDte: 33, folio: 1, fechaEmision: '2026-07-18',
                emisor: EMISOR_PRUEBA,
                receptor: RECEPTOR_PRUEBA,
                detalle: [{ nombre: 'x', cantidad: 1, precioUnitario: 100 }],
                caf: cafSintetico, // es de tipo 39, se pide emitir 33
                pemData,
            });
            return false;
        } catch { return true; }
    })());
}

// ── 7. Regresión: parseUploadResponse no debe confundir "sin STATUS" con "STATUS=0" ──
console.log('\n[7] Regresión — parseo de la respuesta de enviarSetDte (bug real encontrado en la primera prueba en vivo)');
{
    // Respuesta HTML real capturada de maullin.sii.cl al enviar un sobre con CAF sintético
    // (no autorizado) — el SII rechaza antes de asignar STATUS/TRACKID, sin devolver el XML
    // <RECEPCIONDTE> documentado. Number(extractTag(...) ?? null) daba 0 antes del fix, lo que
    // habría marcado como "enviado" un envío que en realidad nunca fue procesado.
    const htmlErrorReal = `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">
<html><body><p>HA OCURRIDO UN ERROR EN EL UPLOAD DEL ARCHIVO DE DOCUMENTOS TRIBUTARIOS ELECTRONICOS.</p></body></html>`;
    const { status, trackId } = parseUploadResponse(htmlErrorReal);
    check('parseUploadResponse: respuesta sin <STATUS> da status=null (no 0)', status === null, `obtenido: ${status}`);
    check('parseUploadResponse: respuesta sin <TRACKID> da trackId=null', trackId === null);

    const xmlExitoso = '<RECEPCIONDTE><STATUS>0</STATUS><TRACKID>123456789</TRACKID></RECEPCIONDTE>';
    const exitoso = parseUploadResponse(xmlExitoso);
    check('parseUploadResponse: STATUS=0 real se distingue de "sin STATUS"', exitoso.status === 0, `obtenido: ${exitoso.status}`);
    check('parseUploadResponse: extrae el TRACKID cuando sí viene', exitoso.trackId === '123456789', `obtenido: ${exitoso.trackId}`);
}

// ── 8. Nuevo alcance — descuento/recargo global + Referencia (Nota de Crédito), Set SII 4959502 ──
console.log('\n[8] Descuento/recargo global (<DscRcgGlobal>) + Referencia (<Referencia>) — SET BASICO 4959502');
{
    const pemData = generarPfxDePrueba();
    const cafFactura = generarCafDePrueba({ tipoDte: 33, folioDesde: 1, folioHasta: 10 });
    const cafNc = generarCafDePrueba({ tipoDte: 61, folioDesde: 1, folioHasta: 10 });
    const emisorTest = EMISOR_PRUEBA;
    const receptorTest = RECEPTOR_PRUEBA;

    // 8.1 — Regresión: Factura simple (sin descuentosGlobales/referencias) no debe cambiar.
    const facturaSimple = buildYFirmarDte({
        tipoDte: 33, folio: 1, fechaEmision: '2026-07-18', emisor: emisorTest, receptor: receptorTest,
        detalle: [
            { nombre: 'Cajón', cantidad: 146, precioUnitario: 2237 },
            { nombre: 'Relleno', cantidad: 62, precioUnitario: 3695 },
        ],
        caf: cafFactura, pemData,
    });
    check('Factura simple sin descuento global no genera <DscRcgGlobal>', !facturaSimple.dteXmlFirmado.includes('<DscRcgGlobal>'));
    check('Factura simple sin referencias no genera <Referencia>', !facturaSimple.dteXmlFirmado.includes('<Referencia>'));

    // 8.2 — Caso 4959502-4: descuento global 15% solo sobre ítems afectos.
    const detalleCaso4 = [
        { nombre: 'Ítem 1 afecto', cantidad: 252, precioUnitario: 3846 },
        { nombre: 'Ítem 2 afecto', cantidad: 107, precioUnitario: 4373 },
        { nombre: 'Ítem 3 servicio exento', cantidad: 2, precioUnitario: 6801, indExe: 1 },
    ];
    const descuentoGlobalCaso4 = [{ tpoMov: 'D', tpoValor: '%', valorDR: 15, glosaDR: 'Descuento global ítems afectos' }];
    const montosCaso4 = computeMontosFactura(detalleCaso4, 0.19, descuentoGlobalCaso4);
    const netoAfectoSinDescuento = 252 * 3846 + 107 * 4373;
    const netoEsperado = netoAfectoSinDescuento - Math.round(netoAfectoSinDescuento * 0.15);
    const ivaEsperado = Math.round(netoEsperado * 0.19);
    check('descuento global 15% reduce el neto afecto antes del IVA', montosCaso4.montoNeto === netoEsperado,
        `obtenido ${montosCaso4.montoNeto}, esperado ${netoEsperado}`);
    check('el IVA se calcula sobre el neto ya descontado', montosCaso4.iva === ivaEsperado,
        `obtenido ${montosCaso4.iva}, esperado ${ivaEsperado}`);
    check('montoNeto + IVA + exento reconstruyen el total (con descuento global)',
        montosCaso4.montoNeto + montosCaso4.iva + montosCaso4.montoExento === montosCaso4.montoTotal);

    const facturaConDescuentoGlobal = buildYFirmarDte({
        tipoDte: 33, folio: 2, fechaEmision: '2026-07-18', emisor: emisorTest, receptor: receptorTest,
        detalle: detalleCaso4, descuentosGlobales: descuentoGlobalCaso4, caf: cafFactura, pemData,
    });
    check('el XML incluye <DscRcgGlobal> con el descuento aplicado',
        facturaConDescuentoGlobal.dteXmlFirmado.includes('<DscRcgGlobal>') && facturaConDescuentoGlobal.dteXmlFirmado.includes('<TpoValor>%</TpoValor>'));

    // 8.3 — Caso 5239166-5: NC que solo corrige texto. El XSD exige al menos un <Detalle>, así
    //       que lleva una línea de solo texto (sin QtyItem ni PrcItem) y MntTotal 0.
    const ncCorrigeTexto = buildYFirmarDte({
        tipoDte: 61, folio: 1, fechaEmision: '2026-07-18', emisor: emisorTest, receptor: receptorTest,
        detalle: [{ nombre: 'Cajón AFECTO' }],
        referencias: [
            { tpoDocRef: 'SET', folioRef: 1, fchRef: '2026-07-18', razonRef: 'CASO 5239166-5' },
            { tpoDocRef: 33, folioRef: 1, fchRef: '2026-07-18', codRef: 2, razonRef: 'CORRIGE GIRO DEL RECEPTOR' },
        ],
        caf: cafNc, pemData,
    }).dteXmlFirmado;
    const lineaNc = ncCorrigeTexto.match(/<Detalle>[\s\S]*?<\/Detalle>/)[0];
    check('NC que corrige texto: línea sin QtyItem ni PrcItem y MontoItem 0',
        !lineaNc.includes('<QtyItem>') && !lineaNc.includes('<PrcItem>') && lineaNc.includes('<MontoItem>0</MontoItem>'));
    check('NC que corrige texto: Totales solo con MntTotal 0',
        /<Totales>\s*<MntTotal>0<\/MntTotal>\s*<\/Totales>/.test(ncCorrigeTexto));
    check('referencia SET en la línea 1 y la real en la 2',
        /<NroLinRef>1<\/NroLinRef>\s*<TpoDocRef>SET<\/TpoDocRef>/.test(ncCorrigeTexto) &&
        /<NroLinRef>2<\/NroLinRef>\s*<TpoDocRef>33<\/TpoDocRef>/.test(ncCorrigeTexto));
    check('una NC sin ninguna línea de detalle se rechaza (el XSD exige al menos un <Detalle>)', (() => {
        try {
            buildYFirmarDte({ tipoDte: 61, folio: 2, fechaEmision: '2026-07-18', emisor: emisorTest, receptor: receptorTest, detalle: [],
                referencias: [{ tpoDocRef: 33, folioRef: 1, fchRef: '2026-07-18', codRef: 2, razonRef: 'x' }], caf: cafNc, pemData });
            return false;
        } catch (e) { return e instanceof DatosDteInvalidosError; }
    })());

    // 8.5 — Caso 5239166-2: descuento por línea en porcentaje (DescuentoPct + DescuentoMonto).
    const detalleCaso2 = [
        { nombre: 'Pañuelo AFECTO', cantidad: 829, precioUnitario: 6406, descuentoPct: 10 },
        { nombre: 'ITEM 2 AFECTO', cantidad: 776, precioUnitario: 5456, descuentoPct: 25 },
    ];
    const brutoPanuelo = 829 * 6406;
    const descPanuelo = Math.round(brutoPanuelo * 0.10);
    const xmlCaso2 = buildYFirmarDte({ tipoDte: 33, folio: 4, fechaEmision: '2026-07-18', emisor: emisorTest, receptor: receptorTest,
        detalle: detalleCaso2, caf: cafFactura, pemData }).dteXmlFirmado;
    check('descuento por % genera DescuentoPct y DescuentoMonto redondeado',
        xmlCaso2.includes('<DescuentoPct>10</DescuentoPct>') && xmlCaso2.includes(`<DescuentoMonto>${descPanuelo}</DescuentoMonto>`));
    check('MontoItem = bruto - descuento', xmlCaso2.includes(`<MontoItem>${brutoPanuelo - descPanuelo}</MontoItem>`));
    const montosCaso2 = computeMontosFactura(detalleCaso2);
    const netoCaso2 = (brutoPanuelo - descPanuelo) + (776 * 5456 - Math.round(776 * 5456 * 0.25));
    check('el neto de la factura suma los MontoItem ya descontados', montosCaso2.montoNeto === netoCaso2,
        `obtenido ${montosCaso2.montoNeto}, esperado ${netoCaso2}`);

    // 8.4 — Una Factura normal (sin referencias) sigue rechazando detalle vacío — no se relajó de más.
    check('una Factura sin referencias sigue rechazando detalle vacío', (() => {
        try {
            buildYFirmarDte({
                tipoDte: 33, folio: 3, fechaEmision: '2026-07-18',
                emisor: emisorTest, receptor: { nombre: 'x' }, detalle: [], caf: cafFactura, pemData,
            });
            return false;
        } catch { return true; }
    })());
}

// ── 9. Regresión — bugs reales del sobre EnvioDTE (FchResol, TpoDTE, XML anidado) ──
console.log('\n[9] Regresión — sobre EnvioDTE: FchResol obligatorio, TpoDTE, sin <?xml?> anidado (bugs reales 2026-07-19)');
{
    check('buildCaratula rechaza si falta fchResol (incluso con nroResol=0)', (() => {
        try {
            buildCaratula({ rutEmisor: '78184828-K', rutEnvia: '19169587-9', subtotales: [{ tipoDte: 39, cantidad: 1 }] });
            return false;
        } catch { return true; }
    })());

    const caratula = buildCaratula({
        rutEmisor: '78184828-K',
        rutEnvia: '19169587-9',
        fchResol: '2026-07-18',
        subtotales: [{ tipoDte: 39, cantidad: 1 }],
    });
    check('la Carátula incluye <FchResol> con el valor pasado', caratula.includes('<FchResol>2026-07-18</FchResol>'));
    check('<SubTotDTE> usa <TpoDTE>, no <TipoDTE>', caratula.includes('<TpoDTE>39</TpoDTE>') && !caratula.includes('<TipoDTE>39</TipoDTE>'));
    check('la Carátula usa <TmstFirmaEnv>, no <TmsFirmaEnv>', /<TmstFirmaEnv>/.test(caratula) && !/<TmsFirmaEnv>/.test(caratula));
    const ordenCorrecto = caratula.indexOf('<RutReceptor>') < caratula.indexOf('<FchResol>') && caratula.indexOf('<FchResol>') < caratula.indexOf('<NroResol>');
    check('orden de la Carátula: RutReceptor, FchResol, NroResol', ordenCorrecto);

    const pemData = generarPfxDePrueba();
    const cafSintetico = generarCafDePrueba({ tipoDte: 39 });

    // buildYFirmarDte (standalone) sigue funcionando igual que antes -- envuelve buildDte() en su
    // propio <DTE> y firma de inmediato, para uso aislado/pruebas (no para meter en un EnvioDTE).
    const { dteXmlFirmado } = buildYFirmarDte({
        tipoDte: 39, folio: 1, fechaEmision: '2026-07-18',
        emisor: EMISOR_PRUEBA,
        receptor: { rut: '66666666-6', nombre: 'Cliente de Prueba' },
        detalle: [{ nombre: 'Cambio de aceite', cantidad: 1, precioUnitario: 19900 }],
        caf: cafSintetico, pemData,
    });
    check('cada DTE standalone sigue trayendo su propio <?xml?>', /^<\?xml/.test(dteXmlFirmado));

    // Flujo real usado por dteService.js: buildDte + firmarDte (DTE suelto) + buildEnvioDte +
    // firmarSetDteEnSitio (SetDTE ya en su posición final, con xsi:schemaLocation puesto).
    const cafFactura = generarCafDePrueba({ tipoDte: 33 });
    const paramsFactura = {
        tipoDte: 33, folio: 1, fechaEmision: '2026-07-18',
        emisor: EMISOR_PRUEBA,
        receptor: RECEPTOR_PRUEBA,
        detalle: [{ nombre: 'Cajón', cantidad: 1, precioUnitario: 1000 }],
        caf: cafFactura,
    };
    const { documentoId, documentoXml } = buildDte(paramsFactura);
    const documentos = [{ dteXmlFirmado: firmarDte({ documentoId, documentoXml }, pemData), tipoDte: 33 }];
    const envioId = 'SetDocTest9';
    const { envioXmlSinFirmar } = buildEnvioDte({
        rutEmisor: '78184828-K', rutEnvia: '19169587-9', fchResol: '2026-07-18', documentos, envioId,
    });
    check('el sobre sin firmar incluye xsi:schemaLocation', envioXmlSinFirmar.includes('xsi:schemaLocation'));

    const envioFirmado = firmarSetDteEnSitio(envioXmlSinFirmar, envioId, pemData);
    const declaracionesXml = (envioFirmado.match(/<\?xml/g) || []).length;
    check('el sobre EnvioDTE tiene un único <?xml?>', declaracionesXml === 1, `se encontraron ${declaracionesXml}`);

    const signatureCount = (envioFirmado.match(/<Signature xmlns/g) || []).length;
    check('el sobre tiene 2 firmas (Documento y SetDTE)', signatureCount === 2, `se encontraron ${signatureCount}`);

    const selectSignatures = (d) => xpath.select("//*[local-name(.)='Signature' and namespace-uri(.)='http://www.w3.org/2000/09/xmldsig#']", d);
    const firmaValida = (signatureNode, xml) => {
        try {
            const verifier = new SignedXml({ publicCert: pemData.certPem });
            verifier.loadSignature(signatureNode);
            return verifier.checkSignature(xml);
        } catch {
            return false;
        }
    };
    // Cada <DTE> sacado del sobre y serializado aparte, como lo valida el SII (DTE-3-505).
    const extraerDtesSueltos = (xml) => xpath
        .select("//*[local-name(.)='DTE']", new DOMParser().parseFromString(xml, 'text/xml'))
        .map((n) => new XMLSerializer().serializeToString(n));

    const doc = new DOMParser().parseFromString(envioFirmado, 'text/xml');
    const firmaSetDte = selectSignatures(doc).find((n) => n.parentNode.localName === 'EnvioDTE');
    check('la firma del SetDTE es válida con el sobre completo (xsi:schemaLocation presente)',
        Boolean(firmaSetDte) && firmaValida(firmaSetDte, envioFirmado));

    const dtesSueltos = extraerDtesSueltos(envioFirmado);
    check('el DTE extraído del sobre no arrastra xmlns:xsi', dtesSueltos.length === 1 && !dtesSueltos[0].includes('xmlns:xsi'));
    check('la firma de cada DTE es válida con el DTE extraído solo (lo que valida el SII, DTE-3-505)',
        dtesSueltos.length === 1 && dtesSueltos.every((dte) => {
            const firma = selectSignatures(new DOMParser().parseFromString(dte, 'text/xml'))[0];
            return Boolean(firma) && firmaValida(firma, dte);
        }));

    // El bug: firmar el Documento "en sitio" dentro del sobre (como se hacía hasta 2026-12-15) da
    // una firma válida en el sobre pero inválida para el DTE extraído -- debe fallar aquí.
    const sobreConDocSinFirmar = envioXmlSinFirmar.replace(documentos[0].dteXmlFirmado,
        `<DTE xmlns="http://www.sii.cl/SiiDte" version="1.0">\n${documentoXml}\n</DTE>`);
    const firmadoEnSitio = signDocumento(sobreConDocSinFirmar, pemData, documentoId, {
        location: { reference: `//*[@ID='${documentoId}']`, action: 'after' },
    });
    const dteEnSitio = extraerDtesSueltos(firmadoEnSitio)[0];
    const firmaEnSitio = selectSignatures(new DOMParser().parseFromString(dteEnSitio, 'text/xml'))[0];
    check('regresión DTE-3-505: el Documento firmado en sitio NO valida al extraerlo (confirma el bug)',
        sobreConDocSinFirmar !== envioXmlSinFirmar && !firmaValida(firmaEnSitio, dteEnSitio));
}

// ── 10. Regresión — bug real: encoding ISO-8859-1 declarado vs bytes UTF-8 enviados
//         (2026-07-19). El prólogo del sobre declara ISO-8859-1, pero `new Blob([string])`
//         codifica cualquier string JS como UTF-8 sin importar el prólogo -- con tildes/ñ
//         (inevitables en datos reales chilenos: comunas, giros, nombres) el SII decodificaba
//         esos bytes como si fueran ISO-8859-1 y obtenía texto corrupto, lo que invalidaba la
//         firma en su lado aunque la firma fuera perfecta sobre el contenido real. Confirmado con
//         el emisor real de NATIVECODE SPA (`emisor_comuna = "ÑIQUÉN"`, tilde + ñ) y con el
//         detalle de prueba del SET BASICO ("Cajón").
console.log('\n[10] Regresión — bytes ISO-8859-1 reales al enviar (bug real: tildes/ñ corrompidas por Blob=UTF-8, 2026-07-19)');
{
    const textoConTildes = 'Cajón, Peñalolén, Diseño, ÑIQUÉN';
    const bytes = xmlComoBytesIso88591(textoConTildes);

    check(
        'los bytes producidos son ISO-8859-1 real (1 byte por carácter), no UTF-8',
        bytes.length === textoConTildes.length,
        `esperado ${textoConTildes.length} bytes, se obtuvieron ${bytes.length}`
    );
    check(
        'decodificar esos bytes como latin1 recupera el texto original exacto',
        bytes.toString('latin1') === textoConTildes
    );

    const bytesUtf8DeReferencia = Buffer.from(textoConTildes, 'utf8');
    check(
        'la codificación UTF-8 (el bug) habría producido más bytes que caracteres -- confirma que el bug era real',
        bytesUtf8DeReferencia.length > textoConTildes.length
    );

    let lanzaConCaracterFueraDeRango = false;
    try {
        xmlComoBytesIso88591('emoji fuera de rango: \u{1F600}');
    } catch {
        lanzaConCaracterFueraDeRango = true;
    }
    check('lanza error explícito si el XML tiene un carácter fuera del rango ISO-8859-1 (en vez de truncarlo en silencio)', lanzaConCaracterFueraDeRango);
}

// ── 11. Validación de datos obligatorios antes de reservar folio ──
console.log('\n[11] Validación previa de datos obligatorios (rechazos HED-3-845/846 y HED-1-844, 2026-12-15)');
{
    const faltantesDe = (params) => {
        try { validarDatosDte(params); return []; } catch (e) { return e instanceof DatosDteInvalidosError ? e.faltantes : ['ERROR INESPERADO']; }
    };
    const detalle = [{ nombre: 'Cajón', cantidad: 1, precioUnitario: 1000 }];

    check('factura con emisor y receptor completos pasa', faltantesDe({ tipoDte: 33, emisor: EMISOR_PRUEBA, receptor: RECEPTOR_PRUEBA, detalle }).length === 0);
    const sinDireccion = faltantesDe({ tipoDte: 33, emisor: EMISOR_PRUEBA, receptor: { rut: '11111111-1', nombre: 'X' }, detalle });
    check('factura sin dirección, comuna ni giro del receptor se rechaza listando los tres',
        ['receptor: dirección', 'receptor: comuna', 'receptor: giro'].every((f) => sinDireccion.includes(f)), sinDireccion.join(', '));
    check('factura sin actividad económica del emisor se rechaza',
        faltantesDe({ tipoDte: 33, emisor: { ...EMISOR_PRUEBA, acteco: '' }, receptor: RECEPTOR_PRUEBA, detalle }).includes('emisor: actividad económica'));
    check('boleta sin datos del receptor pasa (receptor genérico 66666666-6)',
        faltantesDe({ tipoDte: 39, emisor: { ...EMISOR_PRUEBA, acteco: undefined }, receptor: {}, detalle }).length === 0);
    check('nota de crédito sin referencia se rechaza',
        faltantesDe({ tipoDte: 61, emisor: EMISOR_PRUEBA, receptor: RECEPTOR_PRUEBA, detalle }).includes('referencia al documento que se corrige o anula'));
    check('rutValido acepta RUT reales (con y sin puntos, DV K)',
        ['78184828-K', '19.169.587-9', '11111111-1', '60803000-K', '76.123.456-0'].every(rutValido));
    check('rutValido rechaza DV incorrecto y basura', !['78184828-1', '12345678-9', 'abc', '', '1-'].some(rutValido));
    check('factura con RUT de receptor mal tipeado se rechaza antes de reservar folio',
        faltantesDe({ tipoDte: 33, emisor: EMISOR_PRUEBA, receptor: { ...RECEPTOR_PRUEBA, rut: '12345678-9' }, detalle }).includes('receptor: RUT con dígito verificador inválido'));
    check('campos con solo espacios cuentan como faltantes',
        faltantesDe({ tipoDte: 33, emisor: EMISOR_PRUEBA, receptor: { ...RECEPTOR_PRUEBA, comuna: '   ' }, detalle }).includes('receptor: comuna'));
}

// ── 12. Fechas en hora de Chile (TmstFirma, TSTED, TmstFirmaEnv, FchEmis) ──
console.log('\n[12] Fechas en hora de Chile, no UTC');
{
    check('timestamp de verano (UTC-3): 02:30Z del 16-12 es 23:30 del 15-12',
        timestampChile(new Date('2026-12-16T02:30:00Z')) === '2026-12-15T23:30:00');
    check('timestamp de invierno (UTC-4): 12:00Z del 01-07 es 08:00',
        timestampChile(new Date('2026-07-01T12:00:00Z')) === '2026-07-01T08:00:00');
    check('FchEmis usa la fecha chilena, no la UTC', fechaChile(new Date('2026-12-16T02:30:00Z')) === '2026-12-15');
    check('formato de 19 caracteres sin zona ni milisegundos', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(timestampChile()));
}

// ── 13. Interpretación del estado del envío (QueryEstUp) ──
console.log('\n[13] Estado del envío: EPR no significa aceptado');
{
    check('EPR con 1 rechazado (Track 0266201278, 2026-12-15) queda rechazado',
        interpretarEstadoEnvio({ estado: 'EPR', aceptados: 0, rechazados: 1, reparos: 0 }) === 'rechazado');
    check('EPR con reparos queda observado', interpretarEstadoEnvio({ estado: 'EPR', aceptados: 1, rechazados: 0, reparos: 1 }) === 'observado');
    check('EPR con todo aceptado queda aceptado', interpretarEstadoEnvio({ estado: 'EPR', aceptados: 1, rechazados: 0, reparos: 0 }) === 'aceptado');
    check('estados intermedios (REC, SOK, FOK) siguen como enviado', ['REC', 'SOK', 'FOK'].every((e) => interpretarEstadoEnvio({ estado: e }) === 'enviado'));
    check('RFR (error de firma del envío) queda rechazado', interpretarEstadoEnvio({ estado: 'RFR' }) === 'rechazado');
    check('un error de consulta (-11) no cierra el documento', interpretarEstadoEnvio({ estado: '-11' }) === 'enviado');
    // Respuesta real del Set Básico (Track 0266209814): un bloque de contadores por tipo de documento.
    const respuestaSet = '<SII:RESP_BODY><TIPO_DOCTO>33</TIPO_DOCTO><INFORMADOS>4</INFORMADOS><ACEPTADOS>4</ACEPTADOS><RECHAZADOS>0</RECHAZADOS><REPAROS>0</REPAROS>' +
        '<TIPO_DOCTO>56</TIPO_DOCTO><INFORMADOS>1</INFORMADOS><ACEPTADOS>1</ACEPTADOS><RECHAZADOS>0</RECHAZADOS><REPAROS>0</REPAROS>' +
        '<TIPO_DOCTO>61</TIPO_DOCTO><INFORMADOS>3</INFORMADOS><ACEPTADOS>2</ACEPTADOS><RECHAZADOS>1</RECHAZADOS><REPAROS>0</REPAROS></SII:RESP_BODY>';
    const c = contadoresEstadoEnvio(respuestaSet);
    check('los contadores suman todos los tipos del envío (no solo el primero)', c.informados === 8 && c.aceptados === 7 && c.rechazados === 1, JSON.stringify(c));
    check('un rechazo en un tipo que no es el primero deja el envío rechazado', interpretarEstadoEnvio({ estado: 'EPR', ...c }) === 'rechazado');
}

// ── 14. Set Básico 5239166 completo: 8 documentos en un sobre, validado contra el XSD oficial ──
console.log('\n[14] Set Básico 5239166 completo, validado contra EnvioDTE_v10.xsd');
{
    const pemData = generarPfxDePrueba();
    const cafs = new Map([33, 56, 61].map((t) => [t, generarCafDePrueba({ tipoDte: t, folioDesde: 1, folioHasta: 10 })]));
    const siguiente = new Map([[33, 1], [56, 1], [61, 1]]);
    const folioPorCaso = new Map(SET_BASICO_5239166.map((c) => {
        const folio = siguiente.get(c.tipoDte);
        siguiente.set(c.tipoDte, folio + 1);
        return [c.caso, folio];
    }));
    const docs = armarDocumentosSet(SET_BASICO_5239166, folioPorCaso, '2026-12-16');

    check('referencia de la NC caso 6 apunta a la factura del caso 2 con CodRef 3',
        docs[5].referencias[1].tpoDocRef === 33 && docs[5].referencias[1].folioRef === folioPorCaso.get('5239166-2') && docs[5].referencias[1].codRef === 3);
    check('la ND caso 8 apunta a la NC del caso 5 (tipo 61)', docs[7].referencias[1].tpoDocRef === 61 && docs[7].referencias[1].folioRef === folioPorCaso.get('5239166-5'));

    const firmados = docs.map((d) => {
        validarDatosDte({ tipoDte: d.tipoDte, emisor: EMISOR_PRUEBA, receptor: RECEPTOR_SET, detalle: d.detalle, referencias: d.referencias });
        const { documentoId, documentoXml, montos } = buildDte({ ...d, fechaEmision: '2026-12-16', emisor: EMISOR_PRUEBA, receptor: RECEPTOR_SET, caf: cafs.get(d.tipoDte) });
        return { tipoDte: d.tipoDte, montos, dteXmlFirmado: firmarDte({ documentoId, documentoXml }, pemData) };
    });
    check('los 8 casos pasan validarDatosDte y se arman', firmados.length === 8);
    check('NC caso 5 y ND caso 8 quedan con total 0', firmados[4].montos.montoTotal === 0 && firmados[7].montos.montoTotal === 0);
    check('NC caso 7 (anula) tiene el mismo total que la factura del caso 3', firmados[6].montos.montoTotal === firmados[2].montos.montoTotal);

    const { envioXmlSinFirmar } = buildEnvioDte({ rutEmisor: EMISOR_PRUEBA.rut, rutEnvia: '19169587-9', fchResol: '2026-07-18', documentos: firmados, envioId: 'SetDocPruebas' });
    const envio = firmarSetDteEnSitio(envioXmlSinFirmar, 'SetDocPruebas', pemData);
    check('la carátula cuenta 4 facturas, 3 NC y 1 ND',
        /<TpoDTE>33<\/TpoDTE>\s*<NroDTE>4<\/NroDTE>/.test(envio) && /<TpoDTE>61<\/TpoDTE>\s*<NroDTE>3<\/NroDTE>/.test(envio) && /<TpoDTE>56<\/TpoDTE>\s*<NroDTE>1<\/NroDTE>/.test(envio));

    const xsd = validarEnvioDte(envio);
    if (!xsd.disponible) console.log('  - validación XSD omitida: xmllint no está instalado en esta máquina');
    else check('el sobre completo es válido contra EnvioDTE_v10.xsd (DTE_v10 2026-02-06)', xsd.ok, xsd.errores.slice(0, 5).join(' | '));
}

// ── 15. Libros de Ventas y Compras del Set de Pruebas (IECV), validados contra LibroCV_v10.xsd ──
console.log('\n[15] Libros de Ventas 5239167 y Compras 5239168');
{
    const pemData = generarPfxDePrueba();
    const ventas = libroVentasSet();
    const compras = libroComprasSet();

    check('ventas: los 8 documentos del Set Básico con los folios enviados',
        ventas.detalles.length === 8 && ventas.detalles.map((d) => `${d.tipoDoc}#${d.folio}`).join(',') === '33#4,33#5,33#6,33#7,61#2,61#3,61#4,56#1');
    check('ventas: todos con la fecha del envío', ventas.detalles.every((d) => d.fecha === SET_BASICO_ENVIADO.fechaEmision));
    check('ventas: la NC que anula (caso 7) informa el mismo total que la factura del caso 3', ventas.detalles[6].montoTotal === ventas.detalles[2].montoTotal);
    check('ventas: factura caso 4 con descuento global 24% sobre afectos (neto 3.441.629)', ventas.detalles[3].montoNeto === 3441629 && ventas.detalles[3].montoExento === 13684);

    const [f234, f32, f781, nc451, f67, fc9, nc211] = compras.detalles;
    check('compras: factura del giro 234 → IVA 8.230, total 51.545', f234.iva === 8230 && f234.montoTotal === 51545);
    check('compras: factura 32 con exento → total 21.900', f32.montoExento === 10077 && f32.iva === 1888 && f32.montoTotal === 21900);
    check('compras: IVA uso común va en IVAUsoComun, no en MntIVA', f781.ivaUsoComun === 5710 && f781.iva === undefined && f781.montoTotal === 35761);
    check('compras: entrega gratuita → IVA no recuperable código 4', f67.ivaNoRecuperable?.codigo === 4 && f67.ivaNoRecuperable.monto === 2181 && f67.iva === undefined && f67.montoTotal === 13660);
    check('compras: retención total → OtrosImp 15 = IVA y el total no lo incluye',
        fc9.otrosImpuestos?.[0]?.codigo === 15 && fc9.otrosImpuestos[0].monto === 1958 && fc9.ivaRetenidoTotal === 1958 && fc9.montoTotal === 10303);
    check('compras: notas de crédito 451 y 211 como tipo 60', nc451.tipoDoc === 60 && nc211.tipoDoc === 60 && nc451.montoTotal === 3407 && nc211.montoTotal === 9075);

    const resumen = resumirPeriodo(compras.detalles, { factorProporcionalidad: compras.factorProporcionalidad });
    const tipo30 = resumen.find((t) => t.tipoDoc === 30);
    check('resumen compras: tipos 30, 33, 46, 60 en orden', resumen.map((t) => t.tipoDoc).join(',') === '30,33,46,60');
    check('resumen compras tipo 30: crédito IVA uso común = 5.710 × 0,6 = 3.426', tipo30.ivaUsoComun === 5710 && tipo30.creditoIvaUsoComun === 3426 && tipo30.montoTotal === 87306);
    let sinFactor = false;
    try { resumirPeriodo([detalleCompra({ tipoDoc: 30, folio: 1, fecha: '2026-12-01', rutProveedor: '78885550-8', montoNeto: 100, ivaUsoComun: true })]); } catch { sinFactor = true; }
    check('IVA uso común sin factor de proporcionalidad lanza error', sinFactor);

    let fueraDePeriodo = false;
    try {
        buildLibroCompraVenta({ ...compras, periodo: '2026-11', rutEmisor: EMISOR_PRUEBA.rut, rutEnvia: '19169587-9', fchResol: '2026-07-18', nroResol: 0, envioId: 'LibroX' });
    } catch { fueraDePeriodo = true; }
    check('un documento fuera del período tributario lanza error', fueraDePeriodo);

    for (const libro of [ventas, compras]) {
        const envioId = `Libro${libro.tipoOperacion}Test`;
        const xml = firmarLibro(buildLibroCompraVenta({ ...libro, rutEmisor: EMISOR_PRUEBA.rut, rutEnvia: '19169587-9', fchResol: '2026-07-18', nroResol: 0, envioId }), envioId, pemData);
        const filasSinMonto = (xml.match(/<Detalle>[\s\S]*?<\/Detalle>/g) || []).filter((fila) => !/<(MntNeto|MntExe|MntIVA)>/.test(fila));
        check(`${libro.tipoOperacion}: toda fila del detalle trae MntNeto, MntExe o MntIVA (LBR-3, Track 0266289390)`, filasSinMonto.length === 0, `${filasSinMonto.length} filas sin monto`);
        check(`${libro.tipoOperacion}: carátula ESPECIAL/TOTAL con FolioNotificacion ${libro.folioNotificacion}`,
            xml.includes('<TipoLibro>ESPECIAL</TipoLibro>') && xml.includes(`<FolioNotificacion>${libro.folioNotificacion}</FolioNotificacion>`) && xml.includes('<NroResol>0</NroResol>'));

        const doc = new DOMParser().parseFromString(xml, 'text/xml');
        const [firma] = xpath.select("//*[local-name(.)='Signature']", doc);
        let firmaOk = false;
        try {
            const verifier = new SignedXml({ publicCert: pemData.certPem });
            verifier.loadSignature(firma);
            firmaOk = verifier.checkSignature(xml);
        } catch { /* firmaOk queda en false */ }
        check(`${libro.tipoOperacion}: la firma del EnvioLibro es válida y es hermana del EnvioLibro`, firmaOk && firma.parentNode.localName === 'LibroCompraVenta');

        const xsd = validarLibroCompraVenta(xml);
        if (!xsd.disponible) console.log('  - validación XSD omitida: xmllint no está instalado en esta máquina');
        else check(`${libro.tipoOperacion}: válido contra LibroCV_v10.xsd`, xsd.ok, xsd.errores.slice(0, 5).join(' | '));
    }
}

console.log(`\n${failed === 0 ? '✅ Todas las verificaciones pasaron.' : `❌ ${failed} verificación(es) fallaron.`}\n`);
process.exit(failed === 0 ? 0 : 1);

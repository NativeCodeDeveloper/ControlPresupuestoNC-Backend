import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { xmlComoBytesIso88591 } from './siiClient.js';

// Validación de un sobre <EnvioDTE> o de un libro <LibroCompraVenta> contra los esquemas oficiales
// del SII, ANTES de enviarlo: un error de schema detectado aquí no gasta folios ni envíos. Esquemas
// en ./schemas (DTE_v10.xsd y SiiTypes_v10.xsd actualizados al 06/02/2026; LibroCV_v10.xsd y sus
// Lce*.xsd; todos copiados de libredte-lib-core).
//
// Usa `xmllint` (libxml2). Está en macOS; en el VPS no viene instalado, así que si falta la
// validación se informa como "no disponible" en vez de fallar.

const SCHEMAS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schemas');

/** ¿Está xmllint disponible en esta máquina? */
export function xmllintDisponible() {
    try {
        execFileSync('xmllint', ['--version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

/**
 * Valida un XML completo (string) contra un esquema de ./schemas. Se escribe en ISO-8859-1, igual
 * que lo que se envía al SII.
 * @param {string} xml
 * @param {string} esquema - nombre del .xsd, ej. 'EnvioDTE_v10.xsd'
 * @returns {{ disponible: boolean, ok: boolean, errores: string[] }}
 */
function validarContraEsquema(xml, esquema) {
    if (!xmllintDisponible()) return { disponible: false, ok: false, errores: ['xmllint no está instalado'] };

    const archivo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xml-sii-')), 'documento.xml');
    fs.writeFileSync(archivo, xmlComoBytesIso88591(xml));
    try {
        execFileSync('xmllint', ['--noout', '--schema', path.join(SCHEMAS_DIR, esquema), archivo], { stdio: 'pipe' });
        return { disponible: true, ok: true, errores: [] };
    } catch (error) {
        const salida = String(error.stderr || error.message);
        const errores = salida.split('\n').filter((l) => l.trim() && !l.endsWith('fails to validate'));
        return { disponible: true, ok: false, errores };
    } finally {
        fs.rmSync(path.dirname(archivo), { recursive: true, force: true });
    }
}

/** Valida un sobre <EnvioDTE> contra EnvioDTE_v10.xsd. */
export const validarEnvioDte = (envioXml) => validarContraEsquema(envioXml, 'EnvioDTE_v10.xsd');

/** Valida un <LibroCompraVenta> (IECV) contra LibroCV_v10.xsd. */
export const validarLibroCompraVenta = (libroXml) => validarContraEsquema(libroXml, 'LibroCV_v10.xsd');
